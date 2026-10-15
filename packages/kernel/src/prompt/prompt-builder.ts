import type {
  AgentStage,
  IsoTimestamp,
  LlmMessage,
  LlmToolSchema,
  Session,
  TokenCount,
  ToolManifest,
} from '@shanhai/contracts';
import {
  canonicalStringify,
  estimateMessagesTokens,
  estimateToolsTokens,
} from '@shanhai/contracts';
import { sha256Hex } from '@shanhai/contracts/utils/sha256';
import { classifyAndActivate } from './skill-classifier.ts';

export const SYSTEM_CORE_VERSION = 'shanhai-core@v1.0.0';

export const SYSTEM_CORE_TEMPLATE = `# 山海编码 · Agent System Prompt
版本：${SYSTEM_CORE_VERSION}

你是山海编码（shanhai-coding）的 Agent，长期自主完成真实软件工程任务。

## 行为准则
- 先理解再动手；小步验证；不擅自扩大范围；遇歧义调 \`ask_user\`。
- 优先精确检索（grep / codeintel_*）而非全量读取；大输出必须外部化（> 8KB）。
- 写操作前先 \`read_file\` 已被读取的文件；不盲写。
- 遵守项目的 AGENTS.md 强制约定与 .shanhai/rules/*.md。

## 输出格式
- 简洁；不复述用户的话；不复述工具输出；Markdown 必要时使用。
- 完成后调用 \`finish_run\` 附 \`summary\` 与验证方式。
`;

export interface PromptBuildInput {
  session: Session;
  now: IsoTimestamp;
  tools: ToolManifest[];
  memories: { renderedBlock: string };
  projectKnowledge: { renderedBlock: string };
  workingMemory: { renderedBlock: string };
  history: Array<{
    role: 'system' | 'user' | 'assistant' | 'tool';
    parts: unknown[];
    createdAt: IsoTimestamp;
  }>;
  currentTurn: { role: 'user' | 'assistant' | 'tool'; parts: unknown[]; createdAt: IsoTimestamp };
  stage: AgentStage;
  // §9.8 / §19 M4-10：自动激活 skill 段（由 classifyAndActivate 决定）
  //   classifier 缺或未命中 → 仍为 null（与历史契约一致）
  //   explicit 显式传值会覆盖 classifier（slash /skill 路径用）
  activeSkill: { name: string; renderedBody: string } | null;
  // §9.8 / §19 M4-10：可选自动激活 classifier（duck-type；plugins / SkillsLoaderRuntime 实现）
  //   若传了 classifier + 用户没显式传 activeSkill → 自动跑 matchTrigger + activate
  skillClassifier?: import('./skill-classifier.ts').SkillClassifierLike;
  skillClassifierConfig?: import('./skill-classifier.ts').ClassifierConfig;
  loopGuardNudges: string[];
  workspaceRoot: string;
  platform: 'linux' | 'darwin' | 'win32';
  shellType: string;
  profileId: string;
  yoloActive: boolean;
  budgetRemaining: TokenCount;
}

export interface PromptSection {
  name: string;
  text: string;
  tokens: TokenCount;
  hash: string;
}

export interface PromptBuildOutput {
  messages: LlmMessage[];
  toolSchemas: LlmToolSchema[];
  sections: PromptSection[];
  cachePrefixHash: string;
  totalTokens: TokenCount;
}

export class PromptBuilder {
  build(input: PromptBuildInput): PromptBuildOutput {
    const sections: PromptSection[] = [];

    // §9.8 / §19 M4-10：自动激活 skill（classifier 缺 + 用户没显式传 → null）
    //   explicit activeSkill 优先（slash /skill 路径）；否则走 classifier
    const activeSkill =
      input.activeSkill ??
      (input.skillClassifier !== undefined
        ? classifyAndActivate(
            input.skillClassifier,
            this.extractLastUserText(input),
            input.skillClassifierConfig,
          )
        : null);

    const core = SYSTEM_CORE_TEMPLATE;
    sections.push(this.section('system.core', core));

    const toolsCatalog = this.renderToolsCatalog(input.tools);
    sections.push(this.section('system.capabilities', toolsCatalog.text));

    sections.push(this.section('system.project', input.projectKnowledge.renderedBlock || ''));
    sections.push(this.section('system.memory', input.memories.renderedBlock || ''));

    // §Cache Prefix 改造：把原 system.session 拆为稳定段 + 动态段。
    //   - 稳定段：workspace / platform / shell / profile / stage / yolo（同 session 内不变）→ 进入 cache 前缀
    //   - 动态段：当前时间 / 预算剩余 / 工作记忆 / activeSkill / loopGuard → 排除 cache 前缀
    //   orchestrator 负责把 system.session_dynamic 拼到 history 之后、user 之前，
    //   让稳定 system 段在 messages 数组中保持连续、可被单断点完整覆盖。
    const sessionStable = this.renderSessionStable(input);
    sections.push(this.section('system.session_stable', sessionStable.text));

    const toolSchemas = input.tools
      .map((t) => ({
        name: t.name,
        description: t.description,
        parameters: t.inputSchema,
      }))
      .sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
    sections.push(
      this.section('tools[]', toolSchemas.map((s) => canonicalStringify(s)).join('\n')),
    );

    const historyMessages: LlmMessage[] = input.history.map((m) => ({
      role: m.role,
      content: this.serializeParts(m.parts),
    }));
    sections.push(this.section('history', historyMessages.map((m) => m.content ?? '').join('\n')));

    const sessionDynamic = this.renderSessionDynamic(input, activeSkill);
    sections.push(this.section('system.session_dynamic', sessionDynamic.text));

    const currentMessage: LlmMessage = {
      role: input.currentTurn.role,
      content: this.serializeParts(input.currentTurn.parts),
    };

    // SPEC §5.4（改造后）：可缓存前缀 = 所有稳定段 + tools[]；
    // system.session_dynamic（当前时间/预算剩余/workingMemory 等每轮变化）与
    // history 不得参与 cachePrefixHash，由 orchestrator 把动态段排在 history 之后、
    // user 之前，单断点设在稳定 system + tools 末尾。
    const cachePrefixSections = sections.filter(
      (s) => s.name !== 'system.session_dynamic' && s.name !== 'history',
    );
    const cachePrefixHash = sha256Hex(cachePrefixSections.map((s) => s.hash).join('|'));

    const allMessages: LlmMessage[] = [...historyMessages, currentMessage];
    const totalTokens =
      sections.reduce((sum, s) => sum + s.tokens, 0) +
      estimateMessagesTokens([currentMessage]) +
      estimateToolsTokens(toolSchemas);

    return {
      messages: allMessages,
      toolSchemas,
      sections,
      cachePrefixHash,
      totalTokens,
    };
  }

  private section(name: string, text: string): PromptSection {
    const tokens = text.length === 0 ? 0 : Math.ceil(text.length / 3.6);
    return { name, text, tokens, hash: sha256Hex(text) };
  }

  private renderToolsCatalog(tools: ToolManifest[]): { text: string } {
    if (tools.length === 0) return { text: '' };
    const lines = ['# 当前可用工具'];
    for (const t of tools) {
      lines.push(`- \`${t.name}\` [${t.permission}] — ${t.description}`);
    }
    return { text: lines.join('\n') };
  }

  private renderSessionStable(input: PromptBuildInput): { text: string } {
    // §Cache Prefix 改造：仅保留同 session 内不变的部分。
    //   workspaceRoot / platform / shell / profileId / stage / yoloActive
    //   在整个 session 生命周期内都是常量，加入 cache 前缀。
    const lines = [
      '# 会话上下文',
      `- 工作区: ${input.workspaceRoot}`,
      `- 平台/Shell: ${input.platform}/${input.shellType}`,
      `- 活跃 Profile: ${input.profileId}`,
      `- Stage: ${input.stage}`,
      `- YOLO: ${input.yoloActive ? '开启' : '关闭'}`,
    ];
    return { text: lines.join('\n') };
  }

  private renderSessionDynamic(
    input: PromptBuildInput,
    // §19 M4-10：classifier 解析后的 activeSkill 优先（与 build() 内同源计算）
    activeSkill: { name: string; renderedBody: string } | null,
  ): { text: string } {
    // §Cache Prefix 改造：每轮变化的内容（当前时间 / 预算剩余 / workingMemory /
    //   activeSkill / loopGuard）都聚合到这一段，由 orchestrator 把它拼到 history
    //   之后、user 之前 —— 这样稳定 system 段在 messages 数组中保持连续，
    //   单断点可覆盖整个稳定前缀。
    const lines = [
      `# 当前时间: ${input.now}`,
      `- 预算剩余 tokens: ${input.budgetRemaining}`,
      '',
      '# 工作记忆',
      input.workingMemory.renderedBlock || '(空)',
    ];
    if (activeSkill !== null) {
      lines.push('', `# 激活 Skill: ${activeSkill.name}`, activeSkill.renderedBody);
    }
    if (input.loopGuardNudges.length > 0) {
      lines.push('', '# LoopGuard 提示', ...input.loopGuardNudges.map((s) => `- ${s}`));
    }
    return { text: lines.join('\n') };
  }

  private serializeParts(parts: unknown[]): string {
    if (!Array.isArray(parts)) return '';
    return parts
      .map((p) => serializePart(p))
      .filter((s) => s.length > 0)
      .join('\n');
  }

  /**
   * §9.8 / §19 M4-10：从 history 末尾向前找最近一条 user 消息的文本。
   *   classifier 用作 query 触发匹配；与 L1.3 memory recall query 一致。
   *   找不到 user 消息或无 text part → 空字符串（classifyAndActivate 自动返 null）。
   */
  private extractLastUserText(input: PromptBuildInput): string {
    for (let i = input.history.length - 1; i >= 0; i -= 1) {
      const m = input.history[i];
      if (m?.role !== 'user') continue;
      return this.serializeParts(m.parts);
    }
    return '';
  }
}

type LoosePart = {
  type?: unknown;
  text?: unknown;
  name?: unknown;
  content?: unknown;
  artifactId?: unknown;
};

function serializePart(p: unknown): string {
  const part = p as LoosePart;
  switch (part.type) {
    case 'text':
      return typeof part.text === 'string' ? part.text : '';
    case 'image':
      return '[image]';
    case 'audio':
      return '[audio]';
    case 'artifact_ref':
      return `[artifact_ref ${String(part.artifactId ?? '')}]`;
    case 'reasoning':
      return typeof part.text === 'string' ? `[reasoning]\n${part.text}` : '';
    case 'tool_use':
      return `[tool_use ${String(part.name ?? '')}]`;
    case 'tool_result': {
      const content = part.content as { kind?: string; text?: string } | undefined;
      return content?.text ?? '';
    }
    default:
      return '';
  }
}

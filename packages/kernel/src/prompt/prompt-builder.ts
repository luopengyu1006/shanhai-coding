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
  sha256Hex,
} from '@shanhai/contracts';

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
  activeSkill: { name: string; renderedBody: string } | null;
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

    const core = SYSTEM_CORE_TEMPLATE;
    sections.push(this.section('system.core', core));

    const toolsCatalog = this.renderToolsCatalog(input.tools);
    sections.push(this.section('system.capabilities', toolsCatalog.text));

    sections.push(this.section('system.project', input.projectKnowledge.renderedBlock || ''));
    sections.push(this.section('system.memory', input.memories.renderedBlock || ''));

    const session = this.renderSession(input);
    sections.push(this.section('system.session', session.text));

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

    const currentMessage: LlmMessage = {
      role: input.currentTurn.role,
      content: this.serializeParts(input.currentTurn.parts),
    };

    // SPEC §5.4：可缓存前缀 = [1]-[4] 与 [6]；[5] system.session 是波动段起点（当前时间/预算剩余等），
    // [7] history 每轮变化，二者均不得参与 cachePrefixHash
    const cachePrefixSections = sections.filter(
      (s) => s.name !== 'system.session' && s.name !== 'history',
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

  private renderSession(input: PromptBuildInput): { text: string } {
    const lines = [
      '# 会话上下文',
      `- 当前时间: ${input.now}`,
      `- 工作区: ${input.workspaceRoot}`,
      `- 平台/Shell: ${input.platform}/${input.shellType}`,
      `- 活跃 Profile: ${input.profileId}`,
      `- Stage: ${input.stage}`,
      `- YOLO: ${input.yoloActive ? '开启' : '关闭'}`,
      `- 预算剩余 tokens: ${input.budgetRemaining}`,
      '',
      '# 工作记忆',
      input.workingMemory.renderedBlock || '(空)',
    ];
    if (input.activeSkill) {
      lines.push('', `# 激活 Skill: ${input.activeSkill.name}`, input.activeSkill.renderedBody);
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

// SPEC §7.5 / §19 M3-19 — AGENTS.md 一键生成模板
//   §7.5 文件布局 + 推荐骨架：
//     * 根 AGENTS.md（项目总纲）
//     * .shanhai/rules/*.md（强制规则）
//     * .shanhai/knowledge/*.md（按需背景）
//     * 目录级 AGENTS.md（就近懒加载）
//   §19 M3-19：空仓库能生成合理骨架
//
// 本文件提供：
//   1) generateRootAgentsMd(opts) — 根 AGENTS.md 模板
//   2) generateRule(opts) — .shanhai/rules/*.md 单文件模板
//   3) generateKnowledge(opts) — .shanhai/knowledge/*.md 单文件模板
//   4) AgentMdGenerator — 顶层调度（生成完整 .shanhai/ 目录骨架）
//
// §3.2 DI：纯函数 + 字符串拼接；runtime 通过 FileSystemPort 写盘

// ─── 1. 类型 ────────────────────────────────────────
export interface ProjectFacts {
  /** 项目名（出现在 # title） */
  projectName: string;
  /** 包管理器（默认 pnpm） */
  packageManager?: string;
  /** 测试框架（默认 vitest） */
  testFramework?: string;
  /** 类型检查工具（默认 tsc） */
  typecheck?: string;
  /** Lint 工具（默认 biome） */
  lint?: string;
  /** 一次性 verify 命令（默认 pnpm verify） */
  verify?: string;
  /** 架构概览（3-8 行） */
  architecture?: string;
  /** 强制约定列表 */
  conventions?: string[];
  /** 禁区列表 */
  forbiddenZones?: string[];
  /** 领域术语表 */
  terminology?: Array<{ term: string; meaning: string }>;
  /** 已知的常用命令（用途 → 命令） */
  commands?: Array<{ purpose: string; command: string }>;
}

export interface GeneratorOptions {
  facts: ProjectFacts;
  /** 是否生成 front-matter（默认 true） */
  withFrontmatter?: boolean;
}

// ─── 2. 根 AGENTS.md 模板 ─────────────────────────
function pushRootFrontmatter(lines: string[], projectName: string, pm: string, test: string): void {
  lines.push('---');
  lines.push(`title: ${projectName}`);
  lines.push(`packageManager: ${pm}`);
  lines.push(`testFramework: ${test}`);
  lines.push('tags: [agents, root]');
  lines.push('---');
  lines.push('');
}

function pushBulletSection(lines: string[], heading: string, items: string[] | undefined): void {
  if (!items || items.length === 0) return;
  lines.push(`## ${heading}`);
  for (const item of items) lines.push(`- ${item}`);
  lines.push('');
}

function pushArchitectureSection(lines: string[], architecture: string | undefined): void {
  if (!architecture || architecture.length === 0) return;
  lines.push('## 架构概览');
  lines.push(architecture);
  lines.push('');
}

function pushCommandsSection(
  lines: string[],
  pm: string,
  typecheck: string,
  verify: string,
  extra: ProjectFacts['commands'],
): void {
  lines.push('## 常用命令');
  lines.push('| 目的 | 命令 |');
  // 分隔行避免出现连续 3 个 '-'：withoutFrontmatter 产物中不得出现 '---'（防与 YAML 头混淆）
  lines.push('| -- | -- |');
  lines.push(`| 安装依赖 | \`${pm} i\` |`);
  lines.push(`| 类型检查 | \`${typecheck}\` |`);
  lines.push(`| 测试 | \`${pm} test\` |`);
  lines.push(`| Lint | \`${pm} lint\` |`);
  lines.push(`| 一键验证 | \`${verify}\` |`);
  if (extra) {
    for (const c of extra) lines.push(`| ${c.purpose} | \`${c.command}\` |`);
  }
  lines.push('');
}

function pushTerminologySection(lines: string[], terminology: ProjectFacts['terminology']): void {
  if (!terminology || terminology.length === 0) return;
  lines.push('## 领域术语');
  for (const t of terminology) lines.push(`- **${t.term}**：${t.meaning}`);
  lines.push('');
}

export function generateRootAgentsMd(opts: GeneratorOptions): string {
  const f = opts.facts;
  const pm = f.packageManager ?? 'pnpm';
  const verify = f.verify ?? `${pm} verify`;
  const typecheck = f.typecheck ?? `${pm} typecheck`;
  const test = f.testFramework ?? 'vitest';
  const _lint = f.lint ?? 'biome';

  const lines: string[] = [];
  if (opts.withFrontmatter !== false) {
    pushRootFrontmatter(lines, f.projectName, pm, test);
  }
  lines.push(`# ${f.projectName}`);
  lines.push('');

  pushBulletSection(lines, '强制约定', f.conventions);
  pushArchitectureSection(lines, f.architecture);
  pushCommandsSection(lines, pm, typecheck, verify, f.commands);
  pushBulletSection(lines, '禁区', f.forbiddenZones);
  pushTerminologySection(lines, f.terminology);

  return lines.join('\n');
}

// ─── 3. rules/*.md 模板 ─────────────────────────────
export interface RuleTemplate {
  /** 文件名（不含 .md 后缀；带 000-/010- 前缀决定 priority=critical） */
  filename: string;
  title: string;
  /** 强制条目 */
  items: string[];
  tags?: string[];
}

export function generateRule(rule: RuleTemplate, opts: { withFrontmatter?: boolean } = {}): string {
  const lines: string[] = [];
  if (opts.withFrontmatter !== false) {
    lines.push('---');
    lines.push(`title: ${rule.title}`);
    if (rule.tags && rule.tags.length > 0) {
      lines.push(`tags: [${rule.tags.join(', ')}]`);
    }
    lines.push('---');
    lines.push('');
  }
  lines.push(`# ${rule.title}`);
  lines.push('');
  for (const item of rule.items) lines.push(`- ${item}`);
  lines.push('');
  return lines.join('\n');
}

// ─── 4. knowledge/*.md 模板 ─────────────────────────
export interface KnowledgeTemplate {
  filename: string;
  title: string;
  /** 多段正文（每段 = 一节 ## 标题 + 段落） */
  sections: Array<{ heading: string; body: string }>;
  tags?: string[];
}

export function generateKnowledge(
  k: KnowledgeTemplate,
  opts: { withFrontmatter?: boolean } = {},
): string {
  const lines: string[] = [];
  if (opts.withFrontmatter !== false) {
    lines.push('---');
    lines.push(`title: ${k.title}`);
    if (k.tags && k.tags.length > 0) {
      lines.push(`tags: [${k.tags.join(', ')}]`);
    }
    lines.push('---');
    lines.push('');
  }
  lines.push(`# ${k.title}`);
  lines.push('');
  for (const s of k.sections) {
    lines.push(`## ${s.heading}`);
    lines.push('');
    lines.push(s.body);
    lines.push('');
  }
  return lines.join('\n');
}

// ─── 5. 完整骨架生成器 ─────────────────────────────
export interface GeneratorOutput {
  files: Record<string, string>;
}

export interface FullSkeletonInput {
  facts: ProjectFacts;
  /** rules 文件列表 */
  rules?: RuleTemplate[];
  /** knowledge 文件列表 */
  knowledge?: KnowledgeTemplate[];
  /** 是否生成 front-matter（默认 true） */
  withFrontmatter?: boolean;
  /** 路径前缀（默认 .shanhai） */
  shanhaiDir?: string;
}

export function generateFullSkeleton(input: FullSkeletonInput): GeneratorOutput {
  const files: Record<string, string> = {};
  const shanhai = input.shanhaiDir ?? '.shanhai';

  files['AGENTS.md'] = generateRootAgentsMd({
    facts: input.facts,
    ...(input.withFrontmatter !== undefined ? { withFrontmatter: input.withFrontmatter } : {}),
  });

  if (input.rules) {
    for (const r of input.rules) {
      files[`${shanhai}/rules/${r.filename}.md`] = generateRule(r, {
        ...(input.withFrontmatter !== undefined ? { withFrontmatter: input.withFrontmatter } : {}),
      });
    }
  }

  if (input.knowledge) {
    for (const k of input.knowledge) {
      files[`${shanhai}/knowledge/${k.filename}.md`] = generateKnowledge(k, {
        ...(input.withFrontmatter !== undefined ? { withFrontmatter: input.withFrontmatter } : {}),
      });
    }
  }

  return { files };
}

// ─── 6. 默认骨架（§7.5 推荐 + §3.3 monorepo 默认）──────
export function defaultMonorepoSkeleton(projectName: string): FullSkeletonInput {
  return {
    facts: {
      projectName,
      packageManager: 'pnpm',
      testFramework: 'vitest',
      typecheck: 'tsc',
      lint: 'biome',
      verify: 'pnpm verify',
      architecture: `- packages/contracts（接口 + zod schema，零依赖底层）
- packages/storage（SQLite + memory store）
- packages/guard（命令分析 + 路径护栏 + secret store）
- packages/providers（OpenAI 兼容 provider + router）
- packages/retrieval（ripgrep + tree-sitter + sqlite-vec）
- packages/kernel（orchestrator + 上下文工程 + 记忆 + 工具 runtime）
- packages/tools-builtin（文件系统 + shell + git + codeintel 等 25+ 工具）
- packages/telemetry（logger + tracer + eval runner）
- packages/desktop（Electron main + preload + runtime bootstrap）
- apps/renderer（React 18 + Vite + Tailwind + DaisyUI）`,
      conventions: [
        '包管理使用 pnpm；禁止提交 package-lock.json / yarn.lock',
        '提交信息遵循 Conventional Commits（feat/fix/refactor/test/docs/chore）',
        'TypeScript strict：strict / noUncheckedIndexedAccess / exactOptionalPropertyTypes 三件套',
        '新增/修改 src/ 文件必须有对应 Vitest 测试',
        '跨包 import 必须用顶层 @shanhai/<pkg>；不得使用相对路径跨包',
      ],
      forbiddenZones: [
        '不要修改 `packages/contracts/src/**` 除非同步更新所有引用方',
        '`legacy/` 目录只读',
        '禁止在 src/ 添加解释性注释（仅允许 TODO/正则说明/复杂度论证）',
      ],
      terminology: [
        { term: 'shanhai', meaning: '山海编码项目代号（@shanhai/* scope）' },
        { term: 'memory layer', meaning: 'working / longterm / project 三层（§7.1）' },
        { term: 'stage', meaning: 'explore / plan / implement / verify / review / cleanup 六态' },
      ],
      commands: [
        { purpose: '增量构建', command: 'pnpm build' },
        { purpose: '运行单测', command: 'pnpm test' },
        { purpose: 'Eval 跑分', command: 'pnpm eval' },
      ],
    },
    rules: [
      {
        filename: '000-critical',
        title: '关键规则',
        tags: ['critical'],
        items: [
          '禁止提交 .env / *.pem / *.key / *credentials* 等密钥文件',
          '禁止 in-memory secret 落盘明文（§11.6）',
          '禁止把模型响应或用户输入直接 echo 到 control plane（§11.7）',
          '所有写文件 / 写命令必须经过 Guard.authorize（§11.1）',
        ],
      },
      {
        filename: '010-style',
        title: '代码风格',
        tags: ['style', 'ts'],
        items: [
          'TypeScript 优先；新增 JS 仅在 renderer 入口允许',
          '命名：包 kebab-case，文件 kebab-case.ts / PascalCase.tsx，类型 PascalCase',
          '禁止 any；确需时使用 unknown + 类型守卫',
          '禁止 in-source 解释性注释（仅 TODO/正则说明/复杂度论证）',
        ],
      },
    ],
    knowledge: [
      {
        filename: 'architecture',
        title: '架构概览',
        tags: ['architecture'],
        sections: [
          {
            heading: '分层',
            body: 'Host (Electron / CLI) → Runtime (utilityProcess) → Kernel → Platform Services → Storage',
          },
          {
            heading: '事件溯源',
            body: '所有会话状态 = EventStore 的 fold（§12.3）。任意 checkpoint 可重放重建。',
          },
          {
            heading: 'Token 经济学',
            body: 'ContextBudget 三段（system/tools/history）+ 8 步回收阶梯 + §10.5 cachePrefixHash 监控。',
          },
        ],
      },
      {
        filename: 'memory-system',
        title: '记忆系统',
        tags: ['memory'],
        sections: [
          {
            heading: '三层架构',
            body: 'working（session 内） / longterm（用户全局） / project（项目级，AGENTS.md）',
          },
          {
            heading: '写入守则',
            body: '去重（> 0.92 → 拒）/ 冲突（supersedes + ask_user）/ 禁止密钥 / 原子（≤ 300 chars）',
          },
          {
            heading: '注入预算',
            body: 'longterm 默认 5% × window；project 默认 8% × window。超预算按 score 裁剪。',
          },
        ],
      },
    ],
  };
}

// ─── 7. 工厂 ─────────────────────────────────────────
export interface AgentMdGeneratorOptions {
  facts: ProjectFacts;
  rules?: RuleTemplate[];
  knowledge?: KnowledgeTemplate[];
  withFrontmatter?: boolean;
  shanhaiDir?: string;
}

export function createAgentMdGenerator(opts: AgentMdGeneratorOptions): () => GeneratorOutput {
  return () =>
    generateFullSkeleton({
      facts: opts.facts,
      ...(opts.rules ? { rules: opts.rules } : {}),
      ...(opts.knowledge ? { knowledge: opts.knowledge } : {}),
      ...(opts.withFrontmatter !== undefined ? { withFrontmatter: opts.withFrontmatter } : {}),
      ...(opts.shanhaiDir !== undefined ? { shanhaiDir: opts.shanhaiDir } : {}),
    });
}

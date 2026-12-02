// 皮肤系统工具 —— generate_skin / save_skin / list_skins / delete_skin
//
//   generate_skin：生成配色 prompt（模型据此输出 token JSON）
//   save_skin：保存皮肤到数据库
//   list_skins：列出已保存皮肤
//   delete_skin：删除皮肤

import {
  err,
  ok,
  type Result,
  type SkinServiceHandle,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { emptyMeta, makeManifest, mkToolError, withToolError } from './manifest.ts';

// ─── generate_skin ──────────────────────────────────────────────────────────

export interface GenerateSkinInput {
  description: string;
  base?: string;
  mood?: string;
  currentTokens?: Record<string, string>;
  feedback?: string;
}

export interface GenerateSkinOutput {
  prompt: string;
  meta: ReturnType<typeof emptyMeta>;
}

const TOKEN_NAMES = [
  '--zh-bg',
  '--zh-bg-canvas',
  '--zh-bg-elevated',
  '--zh-bg-raised',
  '--zh-bg-overlay',
  '--zh-bg-inset',
  '--zh-bg-sunken',
  '--zh-vermilion',
  '--zh-vermilion-strong',
  '--zh-vermilion-deep',
  '--zh-vermilion-soft',
  '--zh-vermilion-glow',
  '--zh-vermilion-tint',
  '--zh-jade',
  '--zh-jade-strong',
  '--zh-jade-soft',
  '--zh-bronze',
  '--zh-bronze-strong',
  '--zh-bronze-soft',
  '--zh-bronze-deep',
  '--zh-bronze-glow',
  '--zh-ink',
  '--zh-ink-strong',
  '--zh-ink-soft',
  '--zh-ink-mute',
  '--zh-ink-dim',
  '--zh-ink-faint',
  '--zh-ok',
  '--zh-warn',
  '--zh-err',
];

function buildPrompt(input: GenerateSkinInput): string {
  const lines: string[] = [];
  lines.push('# 皮肤配色生成任务');
  lines.push('');
  lines.push('你是山海烛龙皮肤的配色设计师。请根据以下要求，生成一套完整的 CSS 变量配色方案。');
  lines.push('');

  if (input.feedback) {
    lines.push('## 迭代调整');
    lines.push(`用户反馈：${input.feedback}`);
    if (input.currentTokens) {
      lines.push('当前预览皮肤的变量值：');
      lines.push('```json');
      lines.push(JSON.stringify(input.currentTokens, null, 2));
      lines.push('```');
    }
    lines.push('');
  } else {
    lines.push('## 生成要求');
    if (input.base) lines.push(`基于主题：${input.base}`);
    if (input.mood) lines.push(`情绪关键词：${input.mood}`);
    lines.push(`用户描述：${input.description}`);
    lines.push('');
  }

  lines.push('## 可用 CSS 变量');
  lines.push('请为以下变量生成颜色值（只输出 hex 或 rgb/rgba 格式）：');
  lines.push('```');
  lines.push(TOKEN_NAMES.join('\n'));
  lines.push('```');
  lines.push('');
  lines.push('## 设计约束');
  lines.push('- --zh-vermilion 是唯一品牌强调色，不要用其他颜色做强调');
  lines.push(
    '- 文字色 --zh-ink / --zh-ink-strong / --zh-ink-soft / --zh-ink-mute 必须与 --zh-bg 背景有足够的对比度（≥ 4.5:1），确保文字在背景上清晰可读',
  );
  lines.push(
    '- 如果背景是深色（亮度 < 0.5），文字色应该偏亮（米黄/白）；如果背景是浅色，文字色应该偏暗（深墨/灰）',
  );
  lines.push('- 文字色不要用纯白 #fff，用米黄调 #ece4d2 或更暗');
  lines.push('- 背景层 --zh-bg 到 --zh-sunken 应保持从亮到暗的层次');
  lines.push('- rgba 派生色（soft/glow/tint）可由基础色自动推导，你只需输出基础色值');
  lines.push('- 成功色 --zh-ok 用青玉调不要用绿色');
  lines.push('- 圆角/间距/动效/阴影/字体等变量不需要修改，保持默认值');
  lines.push('- 工具会自动校验文字色对比度，不够时会自动修正——但你仍应尽量输出对比度足够的颜色');
  lines.push('');
  lines.push('## 输出格式');
  lines.push('只输出 JSON，不要其他文字。JSON 格式如下：');
  lines.push('```json');
  lines.push('{');
  lines.push('  "--zh-bg": "#0b0c10",');
  lines.push('  "--zh-vermilion": "#e23b2b",');
  lines.push('  "--zh-ink": "#ece4d2",');
  lines.push('  ...');
  lines.push('}');
  lines.push('```');
  lines.push('');
  lines.push('生成后，调用 save_skin 工具保存皮肤。');

  return lines.join('\n');
}

export const generateSkinTool: Tool<GenerateSkinInput, GenerateSkinOutput> = {
  manifest: makeManifest({
    name: 'generate_skin',
    title: 'Generate Skin',
    description:
      '根据用户描述生成皮肤配色 prompt。模型据此输出 CSS 变量 token JSON，再用 save_skin 保存。迭代调整时传 currentTokens + feedback。',
    whenToUse: [
      '用户要求"设计一个皮肤"、"换个配色风格"',
      '用户对当前预览皮肤不满意，要求调整',
    ].join('；'),
    whenNotToUse: '不需要生成新皮肤时不要调用；直接操作已有皮肤用 save_skin / list_skins',
    permission: 'read',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['plan', 'implement'],
    tags: ['skin'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['description'],
      additionalProperties: false,
      properties: {
        description: {
          type: 'string',
          minLength: 1,
          description: '皮肤风格描述（如"赛博朋克风格，深色底，霓虹强调"）',
        },
        base: {
          type: 'string',
          description: '基于哪套内置主题（dark / light），可选',
        },
        mood: {
          type: 'string',
          description: '情绪关键词（warm / cold / retro / nature / minimal 等），可选',
        },
        currentTokens: {
          type: 'object',
          description: '迭代调整时传入当前预览的 token 值（key=变量名, value=颜色值）',
        },
        feedback: {
          type: 'string',
          description: '迭代调整时传入用户反馈（如"太暗了，强调色太冷"）',
        },
      },
    },
    examples: [
      {
        description: '首次生成',
        input: { description: '赛博朋克风格，深色底，霓虹青强调' },
      },
      {
        description: '迭代调整',
        input: {
          description: '调整朱砂色',
          currentTokens: { '--zh-vermilion': '#00f5ff', '--zh-bg': '#0a0a0f' },
          feedback: '朱砂色太冷了，想要更暖的橙红',
        },
      },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const description = raw['description'];
    if (typeof description !== 'string' || description.trim().length === 0) {
      return err(new ToolValidationError({ message: 'description is required' }));
    }
    return ok({
      description: description.trim(),
      ...(raw['base'] ? { base: raw['base'] as string } : {}),
      ...(raw['mood'] ? { mood: raw['mood'] as string } : {}),
      ...(raw['currentTokens']
        ? { currentTokens: raw['currentTokens'] as Record<string, string> }
        : {}),
      ...(raw['feedback'] ? { feedback: raw['feedback'] as string } : {}),
    });
  },

  async execute(input): Promise<Result<GenerateSkinOutput>> {
    const prompt = buildPrompt(input);
    return ok({
      prompt,
      meta: emptyMeta(),
    });
  },
};

// ─── save_skin ─────────────────────────────────────────────────────────────

export interface SaveSkinInput {
  name: string;
  description?: string;
  tokens: Record<string, string>;
  source?: string;
}

export interface SaveSkinOutput {
  skinId: string;
  name: string;
  meta: ReturnType<typeof emptyMeta>;
}

const COLOR_RE = /^(#([0-9a-fA-F]{3,8}|[0-9a-fA-F]{8})|rgba?\(|hsla?\(|var\()/;

// ─── 颜色解析 + 对比度校验 ──────────────────────────────────────────────────

/** 解析 hex 颜色为 [r, g, b]（0-255）；不支持 rgba/hsl（对比度校验只处理纯色） */
function parseHexColor(hex: string): [number, number, number] | null {
  const m = hex.trim().match(/^#([0-9a-fA-F]{3,8})$/);
  if (!m) return null;
  let h = m[1]!;
  if (h.length === 3)
    h = h
      .split('')
      .map((c) => c + c)
      .join('');
  if (h.length === 4)
    h = h
      .slice(0, 3)
      .split('')
      .map((c) => c + c)
      .join(''); // #rgba → #rrgggaa → 忽略 alpha
  if (h.length === 8) h = h.slice(0, 6); // 忽略 alpha 通道
  if (h.length !== 6) return null;
  return [parseInt(h.slice(0, 2), 16), parseInt(h.slice(2, 4), 16), parseInt(h.slice(4, 6), 16)];
}

/** 相对亮度（WCAG 2.0） */
function relativeLuminance(r: number, g: number, b: number): number {
  const toLinear = (v: number) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  };
  return 0.2126 * toLinear(r) + 0.7152 * toLinear(g) + 0.0722 * toLinear(b);
}

/** 对比度比值（1:1 ~ 21:1） */
function contrastRatio(rgb1: [number, number, number], rgb2: [number, number, number]): number {
  const l1 = relativeLuminance(rgb1[0], rgb1[1], rgb1[2]);
  const l2 = relativeLuminance(rgb2[0], rgb2[1], rgb2[2]);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

/** 将颜色与黑白混合，逐步提高对比度直到满足阈值 */
function blendTowardContrast(
  textRgb: [number, number, number],
  bgRgb: [number, number, number],
  minRatio: number,
): [number, number, number] {
  const bgLum = relativeLuminance(bgRgb[0], bgRgb[1], bgRgb[2]);
  const isDarkBg = bgLum < 0.5;
  const target: [number, number, number] = isDarkBg ? [255, 255, 255] : [0, 0, 0];

  let adjusted = [...textRgb] as [number, number, number];
  for (let step = 0; step <= 10; step++) {
    if (contrastRatio(adjusted, bgRgb) >= minRatio) return adjusted;
    // 向目标色混合 10%
    adjusted = [
      Math.round(adjusted[0] * 0.9 + target[0] * 0.1),
      Math.round(adjusted[1] * 0.9 + target[1] * 0.1),
      Math.round(adjusted[2] * 0.9 + target[2] * 0.1),
    ];
  }
  return adjusted;
}

/** hex 转字符串 */
function rgbToHex(rgb: [number, number, number]): string {
  const h = (v: number) => v.toString(16).padStart(2, '0');
  return `#${h(rgb[0])}${h(rgb[1])}${h(rgb[2])}`;
}

// 文字色变量（需要与背景色对比）
const TEXT_TOKENS = new Set(['--zh-ink', '--zh-ink-strong', '--zh-ink-soft', '--zh-ink-mute']);

/**
 * 校验 + 自动修正文字色对比度。
 * 如果文字色与背景色的对比度低于 3:1（大文本最低），自动向黑/白混合修正。
 * 返回修正后的 tokens（新对象，不修改原对象）。
 */
function ensureTextContrast(tokens: Record<string, string>): {
  tokens: Record<string, string>;
  fixes: string[];
} {
  const result = { ...tokens };
  const fixes: string[] = [];

  // 找主背景色（--zh-bg 为基准）
  const bgHex = tokens['--zh-bg'];
  if (!bgHex) return { tokens: result, fixes };

  const bgRgb = parseHexColor(bgHex);
  if (!bgRgb) return { tokens: result, fixes };

  for (const token of TEXT_TOKENS) {
    const textHex = result[token];
    if (!textHex) continue;
    const textRgb = parseHexColor(textHex);
    if (!textRgb) continue;

    const ratio = contrastRatio(textRgb, bgRgb);
    if (ratio < 3) {
      const fixed = blendTowardContrast(textRgb, bgRgb, 4.5);
      result[token] = rgbToHex(fixed);
      fixes.push(`${token}: ${textHex}→${result[token]} (对比度 ${ratio.toFixed(1)}→4.5+)`);
    }
  }

  // --zh-ink-strong 需要更高对比度（标题用）
  const strongHex = result['--zh-ink-strong'];
  if (strongHex) {
    const strongRgb = parseHexColor(strongHex);
    if (strongRgb) {
      const ratio = contrastRatio(strongRgb, bgRgb);
      if (ratio < 4.5) {
        const fixed = blendTowardContrast(strongRgb, bgRgb, 7);
        result['--zh-ink-strong'] = rgbToHex(fixed);
        fixes.push(
          `--zh-ink-strong: ${strongHex}→${result['--zh-ink-strong']} (对比度 ${ratio.toFixed(1)}→7+)`,
        );
      }
    }
  }

  return { tokens: result, fixes };
}

function validateTokens(tokens: Record<string, string>): string | null {
  for (const [key, value] of Object.entries(tokens)) {
    if (!key.startsWith('--zh-')) {
      return `unknown token: ${key}`;
    }
    if (!COLOR_RE.test(value.trim())) {
      return `invalid color value for ${key}: ${value}`;
    }
  }
  return null;
}

export const saveSkinTool: Tool<SaveSkinInput, SaveSkinOutput> = {
  manifest: makeManifest({
    name: 'save_skin',
    title: 'Save Skin',
    description:
      '保存一套皮肤配色到数据库。tokens 是 CSS 变量名→颜色值的映射。保存后用户可在设置→皮肤中查看和应用。',
    whenToUse: 'generate_skin 生成 token JSON 后保存；用户要求保存当前配色时',
    whenNotToUse: '不保存时不要调用；删除用 delete_skin',
    permission: 'write',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['implement'],
    tags: ['skin'],
    concurrencySafe: false,
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['name', 'tokens'],
      additionalProperties: false,
      properties: {
        name: {
          type: 'string',
          minLength: 1,
          maxLength: 64,
          description: '皮肤名称（如"赛博朋克"）',
        },
        description: {
          type: 'string',
          maxLength: 256,
          description: '皮肤描述（可选）',
        },
        tokens: {
          type: 'object',
          description:
            'CSS 变量名→颜色值映射（如 {"--zh-bg":"#0a0a0f","--zh-vermilion":"#00f5ff"}）',
        },
        source: {
          type: 'string',
          description: '来源（ai-generated / user-imported / user），可选',
        },
      },
    },
    examples: [
      {
        description: '保存赛博朋克皮肤',
        input: {
          name: '赛博朋克',
          tokens: { '--zh-bg': '#0a0a0f', '--zh-vermilion': '#00f5ff', '--zh-ink': '#e0e0e0' },
        },
      },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const name = raw['name'];
    if (typeof name !== 'string' || name.trim().length === 0) {
      return err(new ToolValidationError({ message: 'name is required' }));
    }
    const tokens = raw['tokens'];
    if (!tokens || typeof tokens !== 'object' || Array.isArray(tokens)) {
      return err(new ToolValidationError({ message: 'tokens must be an object' }));
    }
    const tokenObj = tokens as Record<string, string>;
    if (Object.keys(tokenObj).length === 0) {
      return err(new ToolValidationError({ message: 'tokens must not be empty' }));
    }
    const error = validateTokens(tokenObj);
    if (error) {
      return err(new ToolValidationError({ message: error }));
    }
    return ok({
      name: name.trim(),
      ...(raw['description'] ? { description: raw['description'] as string } : {}),
      tokens: tokenObj,
      ...(raw['source'] ? { source: raw['source'] as string } : {}),
    });
  },

  async execute(input, ctx): Promise<Result<SaveSkinOutput>> {
    const svc = ctx.services.skin as SkinServiceHandle | undefined;
    if (!svc) {
      return err(
        withToolError(
          new ToolExecutionError({ message: 'skin service not available' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'Skin service is not configured in this runtime',
            retryable: false,
            nextAction: 'Proceed without saving skin',
          }),
        ),
      );
    }

    const error = validateTokens(input.tokens);
    if (error) {
      return err(
        withToolError(
          new ToolExecutionError({ message: error }),
          mkToolError({
            toolErrorCode: 'invalid_input',
            message: error,
            retryable: false,
            nextAction: 'Fix token names (must start with --zh-) and color values (hex/rgb/hsl)',
          }),
        ),
      );
    }

    // 自动校验 + 修正文字色对比度（确保文字在背景上清晰可读）
    const { tokens: fixedTokens } = ensureTextContrast(input.tokens);

    const skin = svc.save({
      name: input.name,
      ...(input.description ? { description: input.description } : {}),
      source: input.source ?? 'ai-generated',
      tokens: fixedTokens,
    });

    return ok({
      skinId: skin.id,
      name: skin.name,
      meta: emptyMeta(),
    });
  },
};

// ─── list_skins ────────────────────────────────────────────────────────────

export interface ListSkinsInput {
  source?: string;
}

export interface ListSkinsOutput {
  skins: Array<{ id: string; name: string; description: string; tokens: Record<string, string> }>;
  meta: ReturnType<typeof emptyMeta>;
}

export const listSkinsTool: Tool<ListSkinsInput, ListSkinsOutput> = {
  manifest: makeManifest({
    name: 'list_skins',
    title: 'List Skins',
    description: '列出已保存的皮肤配色方案。',
    whenToUse: '用户要求查看已有皮肤时',
    whenNotToUse: '不需要查看时不要调用',
    permission: 'read',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['explore'],
    tags: ['skin'],
    concurrencySafe: true,
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      additionalProperties: false,
      properties: {
        source: {
          type: 'string',
          description: '按来源过滤（ai-generated / user-imported / user），可选',
        },
      },
    },
    examples: [
      { description: '列出所有皮肤', input: {} },
      { description: '只列 AI 生成的', input: { source: 'ai-generated' } },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    if (raw['source'] !== undefined && typeof raw['source'] !== 'string') {
      return err(new ToolValidationError({ message: 'source must be a string' }));
    }
    return ok({
      ...(raw['source'] ? { source: raw['source'] as string } : {}),
    });
  },

  async execute(input, ctx): Promise<Result<ListSkinsOutput>> {
    const svc = ctx.services.skin as SkinServiceHandle | undefined;
    if (!svc) {
      return err(
        withToolError(
          new ToolExecutionError({ message: 'skin service not available' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'Skin service is not configured in this runtime',
            retryable: false,
          }),
        ),
      );
    }

    let skins = svc.list();
    if (input.source) {
      skins = skins.filter((s) => s.source === input.source);
    }

    return ok({
      skins,
      meta: emptyMeta(),
    });
  },
};

// ─── delete_skin ───────────────────────────────────────────────────────────

export interface DeleteSkinInput {
  skinId: string;
}

export interface DeleteSkinOutput {
  deleted: boolean;
  meta: ReturnType<typeof emptyMeta>;
}

export const deleteSkinTool: Tool<DeleteSkinInput, DeleteSkinOutput> = {
  manifest: makeManifest({
    name: 'delete_skin',
    title: 'Delete Skin',
    description: '删除一套已保存的皮肤配色方案。',
    whenToUse: '用户要求删除某个皮肤时',
    whenNotToUse: '不删除时不要调用',
    permission: 'destructive',
    effects: [{ kind: 'in_process', scope: 'workspace' }],
    stages: ['cleanup'],
    tags: ['skin'],
    concurrencySafe: false,
    cost: { tier: 'low' },
    origin: 'builtin',
    schema: {
      type: 'object',
      required: ['skinId'],
      additionalProperties: false,
      properties: {
        skinId: {
          type: 'string',
          minLength: 1,
          description: '要删除的皮肤 ID',
        },
      },
    },
    examples: [{ description: '删除皮肤', input: { skinId: 'skin-001' } }],
    failureRecovery: [
      {
        errorCode: 'E_TOOL_EXECUTION',
        nextAction: '若皮肤不存在：调用 list_skins 确认可用 ID',
      },
    ],
  }),

  validate(input) {
    if (!input || typeof input !== 'object') {
      return err(new ToolValidationError({ message: 'invalid input' }));
    }
    const raw = unpackRawArgs(input) as Record<string, unknown>;
    const skinId = raw['skinId'];
    if (typeof skinId !== 'string' || skinId.trim().length === 0) {
      return err(new ToolValidationError({ message: 'skinId is required' }));
    }
    return ok({ skinId: skinId.trim() });
  },

  async execute(input, ctx): Promise<Result<DeleteSkinOutput>> {
    const svc = ctx.services.skin as SkinServiceHandle | undefined;
    if (!svc) {
      return err(
        withToolError(
          new ToolExecutionError({ message: 'skin service not available' }),
          mkToolError({
            toolErrorCode: 'service_unavailable',
            message: 'Skin service is not configured in this runtime',
            retryable: false,
          }),
        ),
      );
    }

    const deleted = svc.delete(input.skinId);
    return ok({
      deleted,
      meta: emptyMeta(),
    });
  },
};

export const ALL_SKIN_TOOLS: readonly Tool[] = [
  generateSkinTool,
  saveSkinTool,
  listSkinsTool,
  deleteSkinTool,
];

// ============================================================================
// ADR-0088 · 声明式 UI（ViewSpec）
//
//   ViewSpec 是**纯数据**：可 JSON 序列化、可落库、可回放、可跨端映射。
//   它不是模板字符串，也不允许出现函数 / JSX / Date / undefined。
//
//   本文件只放契约与轻量校验（normalizeViewEnvelope）：
//     - kernel 在工具结果里识别它并装进 ToolResultContent{kind:'view'}
//     - renderer 按 kind 走注册表，未知 kind / 校验失败一律走纯文本兜底
//     - CLI / 飞书只做映射，不执行 React
//
//   与 ADR-0088 的差异（刻意收敛）：
//     * 没有 actions kind —— 按钮需要回调通道（IPC action），在没有该通道前
//       渲染假按钮属于静默占位；等回调契约落地再加。
//     * 新增 file/image/video/audio/html/chart —— 均指向本地资源或纯数据，
//       不引入任意 HTML/JS 执行。
// ============================================================================

import type { ResourceKind, ResourceRef } from '../utils/resource.ts';

export const VIEW_SPEC_VERSION = 1 as const;

export type ViewTableAlign = 'left' | 'right' | 'center';

export interface ViewTableColumn {
  key: string;
  label: string;
  align?: ViewTableAlign;
}

export interface ViewKeyValueItem {
  label: string;
  value: string;
}

export interface ViewChartItem {
  label: string;
  value: number;
}

/**
 * 工具结果的展示投影。
 *
 * 约束（写进类型注释，renderer / CLI / 飞书共同遵守）：
 *   - 所有字符串必须可被目标平台转义；
 *   - 表格行数 / 列表项数由产出方裁剪（建议 ≤ 200 行），大结果走 externalize；
 *   - custom.component 只能取自宿主注册表白名单，未注册 → 降级 markdown → 纯文本。
 */
export type ViewSpec =
  | { kind: 'markdown'; source: string }
  | { kind: 'code'; language?: string; source: string }
  | {
      kind: 'table';
      columns: ViewTableColumn[];
      rows: Array<Record<string, string | number>>;
      caption?: string;
    }
  | { kind: 'keyvalue'; items: ViewKeyValueItem[]; caption?: string }
  | { kind: 'list'; ordered?: boolean; items: string[]; caption?: string }
  | { kind: 'diff'; path: string; hunks: string[] }
  | { kind: 'chart'; chartType: 'bar'; items: ViewChartItem[]; caption?: string }
  | {
      kind: ResourceKind;
      path: string;
      title?: string;
      mime?: string;
      caption?: string;
    }
  | { kind: 'custom'; component: string; props: Record<string, unknown> };

export interface ViewEnvelope {
  /** 视图协议版本；当前恒为 1。渲染器遇到更高版本走兜底。 */
  version: number;
  /** 产出该视图的工具名（审计 / 工具级特化用）。 */
  tool?: string;
  view: ViewSpec;
}

const RESOURCE_VIEW_KINDS: ReadonlySet<string> = new Set([
  'file',
  'image',
  'video',
  'audio',
  'html',
  'pdf',
]);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const MAX_TABLE_ROWS = 200;
const MAX_TABLE_COLUMNS = 50;
const MAX_LIST_ITEMS = 500;
const MAX_KV_ITEMS = 200;
const MAX_CHART_ITEMS = 100;
const MAX_DIFF_LINES = 500;

function normalizeTable(raw: Record<string, unknown>): ViewSpec | null {
  const columnsRaw = raw['columns'];
  const rowsRaw = raw['rows'];
  if (!Array.isArray(columnsRaw) || !Array.isArray(rowsRaw)) return null;
  const columns: ViewTableColumn[] = [];
  for (const c of columnsRaw.slice(0, MAX_TABLE_COLUMNS)) {
    if (!isPlainRecord(c) || !nonEmptyString(c['key']) || !nonEmptyString(c['label'])) return null;
    const align = c['align'];
    columns.push({
      key: c['key'],
      label: c['label'],
      ...(align === 'left' || align === 'right' || align === 'center' ? { align } : {}),
    });
  }
  const rows: Array<Record<string, string | number>> = [];
  for (const r of rowsRaw.slice(0, MAX_TABLE_ROWS)) {
    if (!isPlainRecord(r)) return null;
    const row: Record<string, string | number> = {};
    for (const [k, v] of Object.entries(r)) {
      if (typeof v === 'string' || typeof v === 'number') row[k] = v;
    }
    rows.push(row);
  }
  if (columns.length === 0) return null;
  const caption = raw['caption'];
  return {
    kind: 'table',
    columns,
    rows,
    ...(nonEmptyString(caption) ? { caption } : {}),
  };
}

function normalizeKeyValue(raw: Record<string, unknown>): ViewSpec | null {
  const itemsRaw = raw['items'];
  if (!Array.isArray(itemsRaw)) return null;
  const items: ViewKeyValueItem[] = [];
  for (const it of itemsRaw.slice(0, MAX_KV_ITEMS)) {
    if (!isPlainRecord(it) || !nonEmptyString(it['label'])) return null;
    const value = it['value'];
    items.push({
      label: it['label'],
      value: typeof value === 'string' ? value : String(value ?? ''),
    });
  }
  const caption = raw['caption'];
  return {
    kind: 'keyvalue',
    items,
    ...(nonEmptyString(caption) ? { caption } : {}),
  };
}

function normalizeList(raw: Record<string, unknown>): ViewSpec | null {
  const itemsRaw = raw['items'];
  if (!Array.isArray(itemsRaw)) return null;
  const items: string[] = [];
  for (const it of itemsRaw.slice(0, MAX_LIST_ITEMS)) {
    if (typeof it === 'string') items.push(it);
    else if (typeof it === 'number') items.push(String(it));
    else return null;
  }
  const caption = raw['caption'];
  return {
    kind: 'list',
    ...(raw['ordered'] === true ? { ordered: true } : {}),
    items,
    ...(nonEmptyString(caption) ? { caption } : {}),
  };
}

function normalizeChart(raw: Record<string, unknown>): ViewSpec | null {
  if (raw['chartType'] !== undefined && raw['chartType'] !== 'bar') return null;
  const itemsRaw = raw['items'];
  if (!Array.isArray(itemsRaw)) return null;
  const items: ViewChartItem[] = [];
  for (const it of itemsRaw.slice(0, MAX_CHART_ITEMS)) {
    if (!isPlainRecord(it) || !nonEmptyString(it['label'])) return null;
    const value = it['value'];
    if (typeof value !== 'number' || !Number.isFinite(value)) return null;
    items.push({ label: it['label'], value });
  }
  const caption = raw['caption'];
  return {
    kind: 'chart',
    chartType: 'bar',
    items,
    ...(nonEmptyString(caption) ? { caption } : {}),
  };
}

function normalizeResourceView(raw: Record<string, unknown>, kind: string): ViewSpec | null {
  const path = raw['path'];
  if (!nonEmptyString(path)) return null;
  const title = raw['title'];
  const mime = raw['mime'];
  const caption = raw['caption'];
  return {
    kind: kind as ResourceKind,
    path,
    ...(nonEmptyString(title) ? { title } : {}),
    ...(nonEmptyString(mime) ? { mime } : {}),
    ...(nonEmptyString(caption) ? { caption } : {}),
  };
}

/** 把未知输入规范化成 ViewEnvelope；任何不合规输入返回 null（调用方走纯文本兜底）。 */
export function normalizeViewEnvelope(raw: unknown, tool?: string): ViewEnvelope | null {
  if (!isPlainRecord(raw)) return null;
  // 兼容两种写法：完整 envelope { version, view } 或直接给 view spec。
  const specRaw = isPlainRecord(raw['view']) ? raw['view'] : raw;
  const kind = specRaw['kind'];
  if (!nonEmptyString(kind)) return null;
  const version =
    typeof raw['version'] === 'number' && Number.isFinite(raw['version'])
      ? raw['version']
      : VIEW_SPEC_VERSION;
  const envelopeTool = nonEmptyString(raw['tool']) ? raw['tool'] : tool;

  let view: ViewSpec | null = null;
  switch (kind) {
    case 'markdown': {
      if (typeof specRaw['source'] === 'string') {
        view = { kind: 'markdown', source: specRaw['source'] };
      }
      break;
    }
    case 'code': {
      if (typeof specRaw['source'] === 'string') {
        const language = specRaw['language'];
        view = {
          kind: 'code',
          ...(nonEmptyString(language) ? { language } : {}),
          source: specRaw['source'],
        };
      }
      break;
    }
    case 'diff': {
      const hunks = specRaw['hunks'];
      if (nonEmptyString(specRaw['path']) && Array.isArray(hunks)) {
        const lines = hunks
          .slice(0, MAX_DIFF_LINES)
          .filter((h): h is string => typeof h === 'string');
        view = { kind: 'diff', path: specRaw['path'], hunks: lines };
      }
      break;
    }
    case 'table':
      view = normalizeTable(specRaw);
      break;
    case 'keyvalue':
      view = normalizeKeyValue(specRaw);
      break;
    case 'list':
      view = normalizeList(specRaw);
      break;
    case 'chart':
      view = normalizeChart(specRaw);
      break;
    case 'custom': {
      if (nonEmptyString(specRaw['component']) && isPlainRecord(specRaw['props'])) {
        view = {
          kind: 'custom',
          component: specRaw['component'],
          props: specRaw['props'],
        };
      }
      break;
    }
    default:
      if (RESOURCE_VIEW_KINDS.has(kind)) view = normalizeResourceView(specRaw, kind);
      break;
  }
  if (view === null) return null;
  return {
    version,
    ...(envelopeTool !== undefined ? { tool: envelopeTool } : {}),
    view,
  };
}

/** view → 一行可读文本（CLI / 飞书 / renderer 兜底共用）。 */
export function viewToFallbackText(envelope: ViewEnvelope | undefined): string {
  if (!envelope) return '';
  const v = envelope.view;
  switch (v.kind) {
    case 'markdown':
    case 'code':
      return v.source;
    case 'table': {
      const head = v.columns.map((c) => c.label).join(' | ');
      const rows = v.rows
        .slice(0, 40)
        .map((r) => v.columns.map((c) => String(r[c.key] ?? '')).join(' | '));
      return [head, ...rows].join('\n');
    }
    case 'keyvalue':
      return v.items.map((i) => `${i.label}: ${i.value}`).join('\n');
    case 'list':
      return v.items.map((item, i) => (v.ordered ? `${i + 1}. ${item}` : `- ${item}`)).join('\n');
    case 'diff':
      return [`diff -- ${v.path}`, ...v.hunks].join('\n');
    case 'chart':
      return v.items.map((i) => `${i.label}: ${i.value}`).join('\n');
    case 'custom':
      return typeof v.props['source'] === 'string' ? v.props['source'] : '';
    default:
      return v.title ?? v.path;
  }
}

/** ResourceRef → ViewSpec（工具直接产出文件卡时复用）。 */
export function resourceRefToView(ref: ResourceRef): ViewSpec {
  return {
    kind: ref.kind,
    path: ref.path,
    ...(ref.title !== undefined ? { title: ref.title } : {}),
    ...(ref.mime !== undefined ? { mime: ref.mime } : {}),
  };
}

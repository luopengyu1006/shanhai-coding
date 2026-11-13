/**
 * §C+.4 — Permission domain store + reducer
 *
 *  数据源：shanhai.permission.rules.list / add / remove 3 channel（§19 M5-16 / ADR-0045）
 *  reducer 行为（caller invoke 后回填）：
 *    - 'list/set': 替换整个 rules 列表
 *    - 'upsert': 单条更新 / 新增（按 id）
 *    - 'remove': 按 id 删除
 *    - 'setScope': 切 scope 过滤（'all' / 'once' / 'session' / 'project' / 'global'）
 *    - 'setBusy' / 'setError': 规则列表的 busy / error
 *    - 'mode/set' / 'setModeBusy' / 'setModeError': 审批模式（strict / balanced / open）
 *    - 'reset'
 *
 *  审批模式放在 store 而不是 AppPropsBootstrap 的 useState：
 *    - 面板数据只来自 store（Option C），失败回滚 / 错误提示有统一落点
 *    - 未来多窗口 / 远程改模式时，只差一个「主进程 push → dispatch」的接线
 *
 *  与 task / mcp store 同型：基于 createDomainStore 范式。
 */
import type {
  PermissionHistoryEntry,
  PermissionRule,
  PermissionRulePreviewResult,
} from '@shanhai/contracts';
import type {
  PermissionMode,
  PermissionRuleView,
  PermissionScope,
} from '../app/permission-rules.tsx';
import { createDomainStore, type DomainStore } from './create-domain-store.ts';

export interface PermissionState {
  rules: readonly PermissionRuleView[];
  scope: PermissionScope;
  busy: boolean;
  error: string | null;
  /** 审批模式（store 是唯一事实源；默认 balanced 与主进程缺省一致） */
  mode: PermissionMode;
  /** 模式切换进行中（禁用三档按钮，防连点） */
  modeBusy: boolean;
  /** 模式切换失败信息（失败时 mode 已回滚到切换前） */
  modeError: string | null;
  /** 最近审批历史（来自 session events，不是规则表） */
  history: readonly PermissionHistoryEntry[];
  historyBusy: boolean;
  historyError: string | null;
  /** 规则试算结果（只读预览，不落盘） */
  preview: PermissionRulePreviewResult | null;
  previewBusy: boolean;
  previewError: string | null;
  lastAction: string | null;
}

export const initialPermissionState: PermissionState = {
  rules: [],
  scope: 'all',
  busy: false,
  error: null,
  mode: 'balanced',
  modeBusy: false,
  modeError: null,
  history: [],
  historyBusy: false,
  historyError: null,
  preview: null,
  previewBusy: false,
  previewError: null,
  lastAction: null,
};

export type PermissionAction =
  | { type: 'list/set'; rules: readonly PermissionRuleView[] }
  | { type: 'upsert'; rule: PermissionRuleView }
  | { type: 'remove'; id: string }
  | { type: 'setScope'; scope: PermissionScope }
  | { type: 'setBusy'; busy: boolean }
  | { type: 'setError'; error: string | null }
  | { type: 'mode/set'; mode: PermissionMode }
  | { type: 'setModeBusy'; busy: boolean }
  | { type: 'setModeError'; error: string | null }
  | { type: 'history/set'; entries: readonly PermissionHistoryEntry[] }
  | { type: 'setHistoryBusy'; busy: boolean }
  | { type: 'setHistoryError'; error: string | null }
  | { type: 'setEnabled'; id: string; enabled: boolean }
  | { type: 'preview/set'; preview: PermissionRulePreviewResult }
  | { type: 'setPreviewBusy'; busy: boolean }
  | { type: 'setPreviewError'; error: string | null }
  | { type: 'reset' };

export function permissionReducer(
  state: PermissionState,
  action: PermissionAction,
): PermissionState {
  switch (action.type) {
    case 'reset':
      return { ...initialPermissionState, lastAction: 'reset' };
    case 'list/set':
      return { ...state, rules: action.rules, lastAction: 'list/set' };
    case 'upsert': {
      const idx = state.rules.findIndex((r) => r.id === action.rule.id);
      const next =
        idx >= 0
          ? state.rules.map((r, i) => (i === idx ? action.rule : r))
          : [...state.rules, action.rule];
      return { ...state, rules: next, lastAction: 'upsert' };
    }
    case 'remove':
      return {
        ...state,
        rules: state.rules.filter((r) => r.id !== action.id),
        lastAction: 'remove',
      };
    case 'setScope':
      return { ...state, scope: action.scope, lastAction: 'setScope' };
    case 'setBusy':
      return { ...state, busy: action.busy, lastAction: 'setBusy' };
    case 'setError':
      return { ...state, error: action.error, lastAction: 'setError' };
    case 'mode/set':
      return { ...state, mode: action.mode, lastAction: 'mode/set' };
    case 'setModeBusy':
      return { ...state, modeBusy: action.busy, lastAction: 'setModeBusy' };
    case 'setModeError':
      return { ...state, modeError: action.error, lastAction: 'setModeError' };
    case 'history/set':
      return { ...state, history: action.entries, lastAction: 'history/set' };
    case 'setHistoryBusy':
      return { ...state, historyBusy: action.busy, lastAction: 'setHistoryBusy' };
    case 'setHistoryError':
      return { ...state, historyError: action.error, lastAction: 'setHistoryError' };
    case 'setEnabled':
      return {
        ...state,
        rules: state.rules.map((r) => (r.id === action.id ? { ...r, enabled: action.enabled } : r)),
        lastAction: 'setEnabled',
      };
    case 'preview/set':
      return { ...state, preview: action.preview, lastAction: 'preview/set' };
    case 'setPreviewBusy':
      return { ...state, previewBusy: action.busy, lastAction: 'setPreviewBusy' };
    case 'setPreviewError':
      return { ...state, previewError: action.error, lastAction: 'setPreviewError' };
  }
}

/**
 * Guard 的 PermissionRule → 面板展示用 PermissionRuleView。
 *   IPC（shanhai.permission.rules.list）返回的是 Guard 原始结构（match.toolName 等嵌套字段），
 *   面板只消费扁平字段，统一在域 store 里做一次转换（装配层与测试 harness 共用）。
 */
export function permissionRuleToView(r: PermissionRule): PermissionRuleView {
  return {
    id: r.id,
    scope: r.scope,
    effect: r.effect,
    toolName: r.match.toolName,
    ...(r.match.pathGlobs !== undefined ? { pathGlobs: r.match.pathGlobs } : {}),
    ...(r.match.dirRoots !== undefined ? { dirRoots: r.match.dirRoots } : {}),
    ...(r.match.argPatterns !== undefined
      ? { commandPrefixes: Object.keys(r.match.argPatterns) }
      : {}),
    hitCount: r.hitCount,
    createdAt: r.createdAt,
    ...(r.note !== undefined ? { note: r.note } : {}),
    projectKey: r.projectKey ?? null,
    sessionId: r.sessionId ?? null,
    ...(r.source !== undefined ? { source: r.source } : {}),
    ...(r.lastHitAt !== undefined ? { lastHitAt: r.lastHitAt } : {}),
    ...(r.enabled !== undefined ? { enabled: r.enabled } : {}),
  };
}

export function createPermissionStore(
  reducer: (
    state: PermissionState,
    action: PermissionAction,
  ) => PermissionState = permissionReducer,
  initial: PermissionState = initialPermissionState,
): DomainStore<PermissionState, PermissionAction> {
  return createDomainStore(reducer, initial);
}

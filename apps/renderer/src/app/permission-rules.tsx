// SPEC §19 M5-16 / ADR-0045 — 权限规则管理 UI（renderer）
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 状态从 caller 注入）：
//     1) PermissionRulesPanel / ScopeFilter / RuleRow / EmptyState 全部纯函数式 React 组件
//     2) §13.1 IPC 通道：permission.rules.list / .add / .remove
//        —— preload bridge 端走通用 invoke<TParams, TResult>(channel, params)；
//        renderer 端调用方（store）负责 invoke，本组件仅 props + 回调
//     3) §11.1 验收口径"撤销后立即生效" = Guard.removeRule 同步内存 Map.delete
//        —— renderer 在 invoke 响应里点 remove 后，从本地规则列表中过滤掉该 id
//        （不等下次 list 拉新数据，保证 UI 即时反映）
//     4) §0.4 显式失败：所有错误以 userMessage 字段展示，不抛
//     5) §0.10 scope 过滤：UI 层做（4 档：all / session / project / global）
//        —— 后端 Guard.listRules(scope?) 已支持，caller 可选择再过滤一遍避免往返

import type { ReactNode } from 'react';

// ───── 类型（复用 contracts 形状；renderer 端不 brand）───────────────────

export type PermissionScope = 'all' | 'once' | 'run' | 'session' | 'project' | 'global';

export type PermissionRuleView = {
  id: string;
  scope: 'once' | 'run' | 'session' | 'project' | 'global';
  effect: 'allow' | 'deny' | 'ask';
  toolName: string | readonly string[];
  pathGlobs?: readonly string[];
  commandPrefixes?: readonly string[];
  hitCount: number;
  createdAt: string;
  note?: string;
};

// ───── ScopeFilter — §11.1 4 档过滤 ──────────────────────────────────────

const SCOPE_LABELS: ReadonlyArray<{ value: PermissionScope; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'once', label: 'once' },
  { value: 'run', label: 'run' },
  { value: 'session', label: 'session' },
  { value: 'project', label: 'project' },
  { value: 'global', label: 'global' },
];

export interface PermissionRuleScopeFilterProps {
  value: PermissionScope;
  onChange(next: PermissionScope): void;
  /** 5 档总数（用于 chip 显示） */
  counts?: Partial<Record<PermissionScope, number>>;
}

export function PermissionRuleScopeFilter({
  value,
  onChange,
  counts,
}: PermissionRuleScopeFilterProps): ReactNode {
  return (
    <div className="permission-rules-filter" data-testid="permission-rules-filter" role="tablist">
      {SCOPE_LABELS.map((opt) => {
        const count = counts?.[opt.value];
        const isActive = value === opt.value;

        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`permission-rules-filter-tab${isActive ? ' active' : ''}`}
            data-scope={opt.value}
            data-testid={`permission-rules-filter-${opt.value}`}
            onClick={() => onChange(opt.value)}
          >
            {opt.label}
            {typeof count === 'number' ? <span className="count"> ({count})</span> : null}
          </button>
        );
      })}
    </div>
  );
}

// ───── RuleRow — 单行 ─────────────────────────────────────────────────────

export interface PermissionRuleRowProps {
  rule: PermissionRuleView;
  busy: boolean;
  onRemove(id: string): void;
}

function formatToolName(toolName: string | readonly string[]): string {
  if (typeof toolName === 'string') return toolName;
  return toolName.join(', ');
}

function formatPathGlobs(globs: readonly string[] | undefined): string {
  if (!globs || globs.length === 0) return '';
  if (globs.length <= 3) return globs.join(', ');
  return `${globs.slice(0, 3).join(', ')} …(+${globs.length - 3})`;
}

export function PermissionRuleRow({ rule, busy, onRemove }: PermissionRuleRowProps): ReactNode {
  const pathHint = formatPathGlobs(rule.pathGlobs);
  const toolNameView: string | readonly string[] = rule.toolName;
  return (
    <li
      className="permission-rule-row"
      data-testid="permission-rule-row"
      data-scope={rule.scope}
      data-effect={rule.effect}
    >
      <div className="permission-rule-meta">
        <span className="permission-rule-scope" data-testid="permission-rule-scope">
          {rule.scope}
        </span>
        <span className="permission-rule-effect" data-testid="permission-rule-effect">
          {rule.effect}
        </span>
        <span className="permission-rule-tool" data-testid="permission-rule-tool">
          {formatToolName(toolNameView)}
        </span>
        {pathHint ? (
          <span className="permission-rule-paths" data-testid="permission-rule-paths">
            {pathHint}
          </span>
        ) : null}
        <span className="permission-rule-hit" data-testid="permission-rule-hit">
          命中 {rule.hitCount} 次
        </span>
        <span className="permission-rule-created" data-testid="permission-rule-created">
          {rule.createdAt}
        </span>
        {rule.note ? (
          <span className="permission-rule-note" data-testid="permission-rule-note">
            {rule.note}
          </span>
        ) : null}
      </div>
      <button
        type="button"
        className="permission-rule-remove"
        data-testid="permission-rule-remove"
        disabled={busy}
        onClick={() => onRemove(rule.id)}
      >
        撤销
      </button>
    </li>
  );
}

// ───── EmptyState — 空态 ─────────────────────────────────────────────────

export interface PermissionRulesEmptyProps {
  scope: PermissionScope;
}

export function PermissionRulesEmpty({ scope }: PermissionRulesEmptyProps): ReactNode {
  const message =
    scope === 'all'
      ? '暂无规则——用户还没有在任何会话中产生允许/拒绝记录'
      : `当前 scope=${scope} 下无规则`;
  return (
    <p className="permission-rules-empty" data-testid="permission-rules-empty">
      {message}
    </p>
  );
}

// ───── PermissionModeSelector — 三档审批模式 ─────────────────────────────

export type PermissionMode = 'strict' | 'balanced' | 'open';

const MODE_OPTIONS: ReadonlyArray<{ value: PermissionMode; label: string; hint: string }> = [
  { value: 'strict', label: '严格审批', hint: '规则判不了就弹窗' },
  { value: 'balanced', label: '平衡', hint: '灰色区交给分类器' },
  { value: 'open', label: '放开', hint: '除毁灭级外自动通过' },
];

export interface PermissionModeSelectorProps {
  mode: PermissionMode;
  onChange(mode: PermissionMode): void;
  /** 切换中：禁用三档按钮，避免连点导致请求乱序 */
  busy?: boolean;
}

export function PermissionModeSelector({
  mode,
  onChange,
  busy = false,
}: PermissionModeSelectorProps): ReactNode {
  return (
    <div className="permission-mode-selector" data-testid="permission-mode-selector">
      <div className="permission-mode-title">审批模式</div>
      <div className="permission-mode-options" data-testid="permission-mode-options">
        {MODE_OPTIONS.map((opt) => (
          <button
            key={opt.value}
            type="button"
            aria-pressed={mode === opt.value}
            disabled={busy}
            className={`permission-mode-option${mode === opt.value ? ' active' : ''}`}
            data-mode={opt.value}
            data-testid={`permission-mode-${opt.value}`}
            onClick={() => onChange(opt.value)}
          >
            <span className="permission-mode-label">{opt.label}</span>
            <span className="permission-mode-hint">{opt.hint}</span>
          </button>
        ))}
      </div>
    </div>
  );
}

// ───── PermissionRulesPanel — 容器 ───────────────────────────────────────

export interface PermissionRulesPanelProps {
  visible: boolean;
  rules: readonly PermissionRuleView[];
  scope: PermissionScope;
  busy: boolean;
  error: string | null;
  onFilterChange(next: PermissionScope): void;
  onRemove(id: string): void;
  /** 审批模式（可选：旧 caller 不传时隐藏选择器） */
  mode?: PermissionMode;
  onModeChange?(mode: PermissionMode): void;
  /** 模式切换中：禁用三档按钮 */
  modeBusy?: boolean;
  /** 模式切换失败信息（失败时 mode 已回滚） */
  modeError?: string | null;
}

/**
 * §11.1 / §19 M5-16 — 权限规则管理 UI（容器）
 *   验收口径（SPEC §11.1 最后一行）：
 *     * 查看全部规则 ✓
 *     * 命中次数 ✓
 *     * 一键撤销 ✓
 *     * 按 scope 过滤 ✓
 *     * 撤销后立即生效（caller 在 invoke .then 里 filter；本组件仅暴露回调）
 */
export function PermissionRulesPanel(props: PermissionRulesPanelProps): ReactNode {
  if (!props.visible) return null;
  // §11.1：scope 过滤在 UI 层做（all = 不过滤；其它 = 按 rule.scope 等于过滤）
  const filtered =
    props.scope === 'all' ? props.rules : props.rules.filter((r) => r.scope === props.scope);
  // scope chip 显示计数：当前过滤后数量
  const scopeCounts: Partial<Record<PermissionScope, number>> = {
    all: props.rules.length,
    once: props.rules.filter((r) => r.scope === 'once').length,
    run: props.rules.filter((r) => r.scope === 'run').length,
    session: props.rules.filter((r) => r.scope === 'session').length,
    project: props.rules.filter((r) => r.scope === 'project').length,
    global: props.rules.filter((r) => r.scope === 'global').length,
  };
  const totalHit = props.rules.reduce((acc, r) => acc + r.hitCount, 0);
  return (
    <aside className="permission-rules-panel" data-testid="permission-rules-panel">
      <header className="permission-rules-header">
        <h2>权限规则</h2>
        <span className="permission-rules-total" data-testid="permission-rules-total">
          {props.rules.length} 条 · 总命中 {totalHit} 次
        </span>
      </header>
      {props.error ? (
        <p className="permission-rules-error" data-testid="permission-rules-error">
          {props.error}
        </p>
      ) : null}
      {props.mode !== undefined && props.onModeChange !== undefined ? (
        <>
          <PermissionModeSelector
            mode={props.mode}
            busy={props.modeBusy === true}
            onChange={props.onModeChange}
          />
          {props.modeError ? (
            <p className="permission-rules-error" data-testid="permission-mode-error">
              {props.modeError}
            </p>
          ) : null}
        </>
      ) : null}
      <PermissionRuleScopeFilter
        value={props.scope}
        onChange={props.onFilterChange}
        counts={scopeCounts}
      />
      {filtered.length === 0 ? (
        <PermissionRulesEmpty scope={props.scope} />
      ) : (
        <ul className="permission-rules-list" data-testid="permission-rules-list">
          {filtered.map((r) => (
            <PermissionRuleRow key={r.id} rule={r} busy={props.busy} onRemove={props.onRemove} />
          ))}
        </ul>
      )}
    </aside>
  );
}

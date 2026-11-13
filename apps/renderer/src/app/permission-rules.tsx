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

import type {
  PermissionHistoryEntry,
  PermissionRulePreviewResult,
  PermissionRuleSource,
} from '@shanhai/contracts';
import { type ReactNode, useState } from 'react';

// ───── 类型（复用 contracts 形状；renderer 端不 brand）───────────────────

export type PermissionScope = 'all' | 'once' | 'run' | 'session' | 'project' | 'global';

export type PermissionRuleView = {
  id: string;
  scope: 'once' | 'run' | 'session' | 'project' | 'global';
  effect: 'allow' | 'deny' | 'ask';
  toolName: string | readonly string[];
  pathGlobs?: readonly string[];
  /** 目录级授权（越界目录）：命中该目录下的后续操作 */
  dirRoots?: readonly string[];
  commandPrefixes?: readonly string[];
  hitCount: number;
  createdAt: string;
  note?: string;
  /** 规则绑定的项目 key（scope=project 时有值） */
  projectKey?: string | null;
  /** 规则绑定的会话（scope=session/run 时有值） */
  sessionId?: string | null;
  /** 规则来源：用户沉淀 / 远端创建 / 系统内置 */
  source?: PermissionRuleSource;
  /** 最近一次命中时间（缺省 = 从未命中） */
  lastHitAt?: string;
  /** false = 已停用（保留但不再参与判定） */
  enabled?: boolean;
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
  /** 启停切换（可选：旧 caller 不传时隐藏按钮） */
  onToggleEnabled?(id: string, enabled: boolean): void;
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

/** 绑定展示：让用户一眼看出「这条规则在哪个范围生效」 */
function formatBinding(rule: PermissionRuleView): string {
  if (rule.scope === 'session' && rule.sessionId) return `会话 ${rule.sessionId.slice(0, 8)}`;
  if (rule.scope === 'run' && rule.sessionId) return `任务 ${rule.sessionId.slice(0, 8)}`;
  if (rule.scope === 'project' && rule.projectKey) return `项目 ${rule.projectKey.slice(0, 8)}`;
  if (rule.scope === 'global') return '全局';
  return rule.scope;
}

const SOURCE_LABELS: Readonly<Record<PermissionRuleSource, string>> = {
  user: '用户',
  remote: '远程',
  system: '系统',
};

export function PermissionRuleRow({
  rule,
  busy,
  onRemove,
  onToggleEnabled,
}: PermissionRuleRowProps): ReactNode {
  const pathHint = formatPathGlobs(rule.pathGlobs);
  const toolNameView: string | readonly string[] = rule.toolName;
  const disabled = rule.enabled === false;
  return (
    <li
      className={`permission-rule-row${disabled ? ' disabled' : ''}`}
      data-testid="permission-rule-row"
      data-scope={rule.scope}
      data-effect={rule.effect}
      data-enabled={disabled ? 'false' : 'true'}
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
        <span className="permission-rule-binding" data-testid="permission-rule-binding">
          {formatBinding(rule)}
        </span>
        {rule.source ? (
          <span className="permission-rule-source" data-testid="permission-rule-source">
            {SOURCE_LABELS[rule.source]}
          </span>
        ) : null}
        {pathHint ? (
          <span className="permission-rule-paths" data-testid="permission-rule-paths">
            {pathHint}
          </span>
        ) : null}
        {rule.dirRoots && rule.dirRoots.length > 0 ? (
          <span className="permission-rule-paths" data-testid="permission-rule-dir-roots">
            目录 {formatPathGlobs(rule.dirRoots)}
          </span>
        ) : null}
        <span className="permission-rule-hit" data-testid="permission-rule-hit">
          命中 {rule.hitCount} 次
        </span>
        <span className="permission-rule-created" data-testid="permission-rule-created">
          {rule.createdAt}
        </span>
        {rule.lastHitAt ? (
          <span className="permission-rule-last-hit" data-testid="permission-rule-last-hit">
            最近命中 {rule.lastHitAt}
          </span>
        ) : null}
        {rule.note ? (
          <span className="permission-rule-note" data-testid="permission-rule-note">
            {rule.note}
          </span>
        ) : null}
      </div>
      <div className="permission-rule-actions">
        {onToggleEnabled !== undefined ? (
          <button
            type="button"
            className="permission-rule-toggle"
            data-testid="permission-rule-toggle"
            disabled={busy}
            onClick={() => onToggleEnabled(rule.id, disabled)}
          >
            {disabled ? '启用' : '停用'}
          </button>
        ) : null}
        <button
          type="button"
          className="permission-rule-remove"
          data-testid="permission-rule-remove"
          disabled={busy}
          onClick={() => onRemove(rule.id)}
        >
          撤销
        </button>
      </div>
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
      ? '暂无规则。规则只在选择「本会话 / 项目 / 全局允许」时沉淀；「允许一次」不计入。'
      : `当前 scope=${scope} 下无规则（「允许一次」不会沉淀规则）`;
  return (
    <p className="permission-rules-empty" data-testid="permission-rules-empty">
      {message}
    </p>
  );
}

// ───── PermissionModeSelector — 三档审批模式 ─────────────────────────────

export type PermissionMode = 'strict' | 'balanced' | 'open';

const MODE_OPTIONS: ReadonlyArray<{ value: PermissionMode; label: string; hint: string }> = [
  { value: 'strict', label: '严格审批', hint: '规则判不了就弹窗，弱提示也升级' },
  { value: 'balanced', label: '平衡', hint: '确定性规则 + 分类器，越界/毁灭级仍弹窗' },
  { value: 'open', label: '放开', hint: '不再弹窗，全部自动放行（仅显式拒绝规则生效）' },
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
  /** 启停切换（可选：旧 caller 不传时隐藏按钮） */
  onToggleEnabled?(id: string, enabled: boolean): void;
  /** 规则试算结果（只读；由 caller invoke IPC） */
  preview?: PermissionRulePreviewResult | null;
  previewBusy?: boolean;
  previewError?: string | null;
  /** argsText 为原始文本；JSON 解析与错误提示由 caller 负责 */
  onPreview?(input: { toolName: string; argsText: string }): void;
  /** 审批模式（可选：旧 caller 不传时隐藏选择器） */
  mode?: PermissionMode;
  onModeChange?(mode: PermissionMode): void;
  /** 模式切换中：禁用三档按钮 */
  modeBusy?: boolean;
  /** 模式切换失败信息（失败时 mode 已回滚） */
  modeError?: string | null;
  /** 最近审批历史（session events 投影；与规则列表是两件事） */
  history?: readonly PermissionHistoryEntry[];
  historyBusy?: boolean;
  historyError?: string | null;
}

const GROUP_SCOPE_ORDER: ReadonlyArray<Exclude<PermissionScope, 'all'>> = [
  'run',
  'session',
  'project',
  'global',
  'once',
];

function RuleRowList({
  items,
  busy,
  onRemove,
  onToggleEnabled,
}: {
  items: readonly PermissionRuleView[];
  busy: boolean;
  onRemove(id: string): void;
  onToggleEnabled?: ((id: string, enabled: boolean) => void) | undefined;
}): ReactNode {
  return (
    <ul className="permission-rules-list" data-testid="permission-rules-list">
      {items.map((r) => (
        <PermissionRuleRow
          key={r.id}
          rule={r}
          busy={busy}
          onRemove={onRemove}
          {...(onToggleEnabled !== undefined ? { onToggleEnabled } : {})}
        />
      ))}
    </ul>
  );
}

/** 规则试算：输入工具名 + 参数，回显每条规则的适用 / 匹配 / 胜出情况。 */
function PermissionRulePreviewSection({
  preview,
  busy,
  error,
  onPreview,
}: {
  preview: PermissionRulePreviewResult | null | undefined;
  busy: boolean;
  error: string | null | undefined;
  onPreview(input: { toolName: string; argsText: string }): void;
}): ReactNode {
  const [toolName, setToolName] = useState('');
  const [argsText, setArgsText] = useState('');
  return (
    <section className="permission-preview" data-testid="permission-preview">
      <header className="permission-preview-header">
        <h3>规则试算</h3>
        <span className="permission-preview-hint">只读：不改变命中次数，也不写缓存</span>
      </header>
      <form
        className="permission-preview-form"
        onSubmit={(e) => {
          e.preventDefault();
          if (toolName.trim() === '') return;
          onPreview({ toolName: toolName.trim(), argsText });
        }}
      >
        <input
          className="permission-preview-tool"
          data-testid="permission-preview-tool"
          placeholder="工具名，如 write_file"
          value={toolName}
          onChange={(e) => setToolName(e.target.value)}
        />
        <input
          className="permission-preview-args"
          data-testid="permission-preview-args"
          placeholder='参数 JSON（可选），如 {"path":"src/x.ts"}'
          value={argsText}
          onChange={(e) => setArgsText(e.target.value)}
        />
        <button
          type="submit"
          className="permission-preview-run"
          data-testid="permission-preview-run"
          disabled={busy || toolName.trim() === ''}
        >
          试算
        </button>
      </form>
      {error ? (
        <p className="permission-rules-error" data-testid="permission-preview-error">
          {error}
        </p>
      ) : null}
      {preview ? (
        <div className="permission-preview-result" data-testid="permission-preview-result">
          <p className="permission-preview-final" data-testid="permission-preview-final">
            结论：
            {preview.final === 'none' ? '无规则命中（交给 YOLO / 模式 / 分类器）' : preview.final}
            {preview.classKey ? ` · classKey=${preview.classKey}` : ''}
            {preview.winnerRuleId ? ` · 胜出规则 ${preview.winnerRuleId}` : ''}
          </p>
          {preview.candidates.length === 0 ? (
            <p className="permission-rules-empty" data-testid="permission-preview-empty">
              当前没有任何规则
            </p>
          ) : (
            <ul className="permission-preview-list" data-testid="permission-preview-list">
              {preview.candidates.map((c) => (
                <li
                  key={c.ruleId}
                  className={`permission-preview-row${c.selected ? ' selected' : ''}`}
                  data-testid="permission-preview-row"
                  data-selected={c.selected ? 'true' : 'false'}
                >
                  <span className="permission-preview-rule">{c.ruleId}</span>
                  <span className="permission-preview-scope">{c.scope}</span>
                  <span className="permission-preview-effect">{c.effect}</span>
                  {!c.enabled ? <span className="permission-preview-badge">已停用</span> : null}
                  {!c.applies ? <span className="permission-preview-badge">范围不适用</span> : null}
                  {!c.matched ? <span className="permission-preview-badge">条件不匹配</span> : null}
                  {c.selected ? <span className="permission-preview-badge">胜出</span> : null}
                </li>
              ))}
            </ul>
          )}
        </div>
      ) : null}
    </section>
  );
}

/**
 * §11.1 / §19 M5-16 — 权限规则管理 UI（容器）
 *   验收口径（SPEC §11.1 最后一行）：
 *     * 查看全部规则 ✓
 *     * 命中次数 ✓
 *     * 一键撤销 ✓
 *     * 按 scope 过滤 ✓
 *     * 撤销后立即生效（caller 在 invoke .then 里 filter；本组件仅暴露回调）
 *   排障增强：搜索 / 按 scope 分组 / 启停 / 规则试算。
 */
export function PermissionRulesPanel(props: PermissionRulesPanelProps): ReactNode {
  // 搜索 / 分组是纯本地展示状态（不需要跨组件共享，故不放 store）
  const [search, setSearch] = useState('');
  const [grouped, setGrouped] = useState(false);
  if (!props.visible) return null;
  // §11.1：scope 过滤在 UI 层做（all = 不过滤；其它 = 按 rule.scope 等于过滤）
  const filtered =
    props.scope === 'all' ? props.rules : props.rules.filter((r) => r.scope === props.scope);
  const query = search.trim().toLowerCase();
  const searched =
    query === ''
      ? filtered
      : filtered.filter((r) =>
          [
            formatToolName(r.toolName),
            r.note ?? '',
            r.id,
            r.scope,
            r.effect,
            r.projectKey ?? '',
            r.sessionId ?? '',
          ]
            .join(' ')
            .toLowerCase()
            .includes(query),
        );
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
          <p className="permission-mode-footnote" data-testid="permission-mode-footnote">
            「放开」不再弹出任何审核；「严格 / 平衡」下 critical / 毁灭级操作仍需人工确认。
          </p>
        </>
      ) : null}
      <PermissionRuleScopeFilter
        value={props.scope}
        onChange={props.onFilterChange}
        counts={scopeCounts}
      />
      <div className="permission-rules-tools" data-testid="permission-rules-tools">
        <input
          className="permission-rules-search"
          data-testid="permission-rules-search"
          placeholder="搜索工具 / 备注 / id"
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <label className="permission-rules-group-toggle">
          <input
            type="checkbox"
            data-testid="permission-rules-group"
            checked={grouped}
            onChange={(e) => setGrouped(e.target.checked)}
          />
          按 scope 分组
        </label>
      </div>
      {searched.length === 0 ? (
        query === '' ? (
          <PermissionRulesEmpty scope={props.scope} />
        ) : (
          <p className="permission-rules-empty" data-testid="permission-rules-empty">
            没有匹配「{search.trim()}」的规则
          </p>
        )
      ) : grouped ? (
        <div className="permission-rules-groups" data-testid="permission-rules-groups">
          {GROUP_SCOPE_ORDER.map((scope) => {
            const items = searched.filter((r) => r.scope === scope);
            if (items.length === 0) return null;
            return (
              <section
                key={scope}
                className="permission-rules-group"
                data-testid={`permission-rules-group-${scope}`}
              >
                <h4 className="permission-rules-group-title">
                  {scope} ({items.length})
                </h4>
                <RuleRowList
                  items={items}
                  busy={props.busy}
                  onRemove={props.onRemove}
                  onToggleEnabled={props.onToggleEnabled}
                />
              </section>
            );
          })}
        </div>
      ) : (
        <RuleRowList
          items={searched}
          busy={props.busy}
          onRemove={props.onRemove}
          onToggleEnabled={props.onToggleEnabled}
        />
      )}

      {props.onPreview !== undefined ? (
        <PermissionRulePreviewSection
          preview={props.preview}
          busy={props.previewBusy === true}
          error={props.previewError}
          onPreview={props.onPreview}
        />
      ) : null}

      {props.history !== undefined ? (
        <section className="permission-history" data-testid="permission-history">
          <header className="permission-history-header">
            <h3>最近审批</h3>
            <span className="permission-history-hint">规则是沉淀结果；这里记录每一次人工裁决</span>
          </header>
          {props.historyError ? (
            <p className="permission-rules-error" data-testid="permission-history-error">
              {props.historyError}
            </p>
          ) : null}
          {props.history.length === 0 ? (
            <p className="permission-rules-empty" data-testid="permission-history-empty">
              {props.historyBusy === true ? '加载中…' : '暂无审批记录（只记录人工裁决过的请求）'}
            </p>
          ) : (
            <ul className="permission-history-list" data-testid="permission-history-list">
              {props.history.map((entry) => (
                <li
                  key={`${entry.sessionId}:${entry.requestId}`}
                  className="permission-history-row"
                  data-testid="permission-history-row"
                  data-effect={entry.effect}
                >
                  <span className="permission-history-time" data-testid="permission-history-time">
                    {entry.at}
                  </span>
                  <span
                    className="permission-history-effect"
                    data-testid="permission-history-effect"
                  >
                    {entry.effect}
                  </span>
                  <span className="permission-history-tool" data-testid="permission-history-tool">
                    {entry.toolName}
                  </span>
                  <span className="permission-history-scope" data-testid="permission-history-scope">
                    {entry.scope}
                    {entry.remembered ? ' · 已沉淀' : ''}
                  </span>
                  {entry.sessionTitle ? (
                    <span
                      className="permission-history-session"
                      data-testid="permission-history-session"
                    >
                      {entry.sessionTitle}
                    </span>
                  ) : null}
                </li>
              ))}
            </ul>
          )}
        </section>
      ) : null}
    </aside>
  );
}

// SPEC §19 M4-09 / ADR-0052 — Skills 加载器面板（renderer）
//
//   设计要点（§0.1 硬规则 9 — 纯展示 / 状态从 caller 注入）：
//     1) SkillsCatalogPanel + SkillsCatalogRow + SkillsCatalogEmpty 全部纯函数式 React 组件
//     2) §13.1 IPC 通道：skills.catalog / skills.activate / skills.deactivate
//        —— preload bridge 端走通用 invoke<TParams, TResult>(channel, params)；
//        renderer 端调用方（store）负责 invoke，本组件仅 props + 回调
//     3) §9.8 catalog 段：每行展示 name / origin / displayName / description / triggers / activated / whenNotToUse
//     4) §0.4 显式失败：所有错误以 userMessage 字段展示，不抛
//     5) §9.8 触发匹配：catalog 中标注 triggers 关键词；UI 不实现自动激活（M4-10 范畴）
//     6) §11.1 验收口径：激活后立刻显示「已激活」状态；再次点击操作按钮即 deactivate

import type { ReactNode } from 'react';

// ───── 类型（与 contracts SkillCatalogView / SkillActivatedView 一致；renderer 端不 brand）───────

export type SkillOrigin = 'builtin' | 'user' | 'plugin' | 'mcp_prompt';

export interface SkillCatalogView {
  name: string;
  origin: SkillOrigin;
  displayName: string;
  description: string;
  whenToUse?: string;
  whenNotToUse?: string;
  /** DSH disable-model-invocation：仅用户手动触发 */
  disableModelInvocation?: boolean;
  /** DSH user-invocable：false → 不可手动触发 */
  userInvocable?: boolean;
  resourceCount?: number;
  triggers: readonly string[];
  activated: boolean;
  /**
   * 用户显式禁用（§19 M4-09 修复）。
   *   禁用优先级高于激活：禁用后模型完全不可见 / 不可 load / 斜杠命令不可用。
   */
  disabled: boolean;
  source: string;
}

export interface SkillActivatedView {
  name: string;
  displayName: string;
  origin: SkillOrigin;
  instructions: string;
  triggers: readonly string[];
  allowedTools?: readonly string[];
  whenToUse?: string;
  whenNotToUse?: string;
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  directory?: string;
  resources?: readonly string[];
  source: string;
}

export interface SkillsCatalogResult {
  skills: readonly SkillCatalogView[];
  totalCount: number;
  activatedCount: number;
}

// ───── OriginFilter — §9.8 origin 过滤 ─────────────────────────────────────────

export type SkillsOriginFilter = 'all' | SkillOrigin;

const ORIGIN_LABELS: ReadonlyArray<{ value: SkillsOriginFilter; label: string }> = [
  { value: 'all', label: '全部' },
  { value: 'builtin', label: '内置' },
  { value: 'user', label: '用户' },
  { value: 'plugin', label: '插件' },
  { value: 'mcp_prompt', label: 'MCP' },
];

export interface SkillsOriginFilterProps {
  value: SkillsOriginFilter;
  onChange(next: SkillsOriginFilter): void;
  counts?: Partial<Record<SkillsOriginFilter, number>>;
}

export function SkillsOriginFilter({
  value,
  onChange,
  counts,
}: SkillsOriginFilterProps): ReactNode {
  return (
    <div className="skills-catalog-filter" data-testid="skills-catalog-filter" role="tablist">
      {ORIGIN_LABELS.map((opt) => {
        const count = counts?.[opt.value];
        const isActive = value === opt.value;
        return (
          <button
            key={opt.value}
            type="button"
            role="tab"
            aria-selected={isActive}
            className={`skills-catalog-filter-tab${isActive ? ' active' : ''}`}
            data-origin={opt.value}
            data-testid={`skills-catalog-filter-${opt.value}`}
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

// ───── SkillRow — 单行 ─────────────────────────────────────────────────────────

export interface SkillRowProps {
  skill: SkillCatalogView;
  busy: boolean;
  onActivate(name: string): void;
  onDeactivate(name: string): void;
  /** §19 M4-09 修复：禁用 / 解除禁用 */
  onDisable?(name: string): void;
  onEnable?(name: string): void;
}

const ORIGIN_LABELS_MAP: Record<SkillOrigin, string> = {
  builtin: '内置',
  user: '用户',
  plugin: '插件',
  mcp_prompt: 'MCP',
};

function formatTriggers(triggers: readonly string[]): string {
  if (triggers.length === 0) return '—';
  if (triggers.length <= 3) return triggers.join(', ');
  return `${triggers.slice(0, 3).join(', ')} …(+${triggers.length - 3})`;
}

export function SkillRow({
  skill,
  busy,
  onActivate,
  onDeactivate,
  onDisable,
  onEnable,
}: SkillRowProps): ReactNode {
  const originLabel = ORIGIN_LABELS_MAP[skill.origin];
  // §19 M4-09 修复：三态 —— 已激活 / 未激活 / 已禁用（禁用优先于激活）
  const status = skill.disabled ? 'disabled' : skill.activated ? 'active' : 'inactive';
  const statusLabel = skill.disabled ? '已禁用' : skill.activated ? '已激活' : '未激活';
  return (
    <li
      className="skill-catalog-row"
      data-testid="skill-catalog-row"
      data-name={skill.name}
      data-origin={skill.origin}
      data-activated={skill.activated ? 'true' : 'false'}
      data-disabled={skill.disabled ? 'true' : 'false'}
    >
      <div className="skill-catalog-meta">
        <span className="skill-catalog-origin" data-testid="skill-catalog-origin">
          {originLabel}
        </span>
        <span className="skill-catalog-name" data-testid="skill-catalog-name">
          {skill.name}
        </span>
        <span className="skill-catalog-display" data-testid="skill-catalog-display">
          {skill.displayName}
        </span>
        <span
          className="skill-catalog-status"
          data-testid="skill-catalog-status"
          data-status={status}
        >
          {statusLabel}
        </span>
        <span className="skill-catalog-description" data-testid="skill-catalog-description">
          {skill.description}
        </span>
        {skill.disableModelInvocation ? (
          <span
            className="skill-catalog-badge"
            data-testid="skill-catalog-model-disabled"
            title="disable-model-invocation: 模型不能主动加载，只能手动 /<name> 触发"
          >
            仅手动
          </span>
        ) : null}
        {skill.userInvocable === false ? (
          <span
            className="skill-catalog-badge"
            data-testid="skill-catalog-user-disabled"
            title="user-invocable: false — 不可手动触发"
          >
            不可手动
          </span>
        ) : null}
        {skill.resourceCount !== undefined && skill.resourceCount > 0 ? (
          <span className="skill-catalog-badge" data-testid="skill-catalog-resources">
            资源 {skill.resourceCount}
          </span>
        ) : null}
        <span className="skill-catalog-triggers" data-testid="skill-catalog-triggers">
          triggers: {formatTriggers(skill.triggers)}
        </span>
        {skill.whenNotToUse ? (
          <span className="skill-catalog-when-not" data-testid="skill-catalog-when-not">
            whenNotToUse: {skill.whenNotToUse}
          </span>
        ) : null}
      </div>
      {/* §19 M4-09 修复：三态互斥按钮
          - 已禁用   → 「启用」（解除禁用；恢复为未激活）
          - 已激活   → 「取消激活」+「禁用」
          - 未激活   → 「激活」+「禁用」 */}
      {skill.disabled ? (
        <button
          type="button"
          className="skill-catalog-action"
          data-testid="skill-catalog-enable"
          data-action="enable"
          disabled={busy}
          onClick={() => onEnable?.(skill.name)}
        >
          启用
        </button>
      ) : skill.activated ? (
        <button
          type="button"
          className="skill-catalog-action"
          data-testid="skill-catalog-deactivate"
          data-action="deactivate"
          disabled={busy}
          onClick={() => onDeactivate(skill.name)}
        >
          取消激活
        </button>
      ) : (
        <button
          type="button"
          className="skill-catalog-action"
          data-testid="skill-catalog-activate"
          data-action="activate"
          disabled={busy}
          onClick={() => onActivate(skill.name)}
        >
          激活
        </button>
      )}
      {skill.disabled ? null : (
        <button
          type="button"
          className="skill-catalog-action skill-catalog-action-danger"
          data-testid="skill-catalog-disable"
          data-action="disable"
          disabled={busy}
          onClick={() => onDisable?.(skill.name)}
        >
          禁用
        </button>
      )}
    </li>
  );
}

// ───── SkillsCatalogEmpty — 空态 ──────────────────────────────────────────────

export interface SkillsCatalogEmptyProps {
  origin: SkillsOriginFilter;
}

export function SkillsCatalogEmpty({ origin }: SkillsCatalogEmptyProps): ReactNode {
  const message =
    origin === 'all'
      ? '暂无 skill——把 <name>/SKILL.md 或 <name>.md 放到 <dataDir>/skills/{builtin,user}、~/.dsh/skills/、~/.agents/skills/ 或 <workspaceRoot>/{.dsh,.agents,.shanhai}/skills/ 后重启'
      : `当前 origin=${origin} 下无 skill`;
  return (
    <div className="skill-catalog-empty" data-testid="skill-catalog-empty">
      {message}
    </div>
  );
}

// ───── SkillsCatalogPanel — 容器 ───────────────────────────────────────────────

export interface SkillsCatalogPanelProps {
  visible: boolean;
  originFilter: SkillsOriginFilter;
  onChangeOriginFilter(next: SkillsOriginFilter): void;
  skills: readonly SkillCatalogView[];
  totalCount: number;
  activatedCount: number;
  busy: boolean;
  error: string | null;
  onActivate(name: string): void;
  onDeactivate(name: string): void;
  /** §19 M4-09 修复：禁用 / 解除禁用 */
  onDisable?(name: string): void;
  onEnable?(name: string): void;
  /** DeepSeek Harness 语义：手动重新扫描技能目录（热更新兜底） */
  onReload?(): void;
}

export function SkillsCatalogPanel(props: SkillsCatalogPanelProps): ReactNode {
  if (!props.visible) return null;
  const counts: Partial<Record<SkillsOriginFilter, number>> = {
    all: props.totalCount,
    builtin: props.skills.filter((s) => s.origin === 'builtin').length,
    user: props.skills.filter((s) => s.origin === 'user').length,
    plugin: props.skills.filter((s) => s.origin === 'plugin').length,
    mcp_prompt: props.skills.filter((s) => s.origin === 'mcp_prompt').length,
  };
  // origin 过滤在 UI 层做（后端 catalog 已返全量，UI 层切片让 React 受控）
  const filtered =
    props.originFilter === 'all'
      ? props.skills
      : props.skills.filter((s) => s.origin === props.originFilter);
  return (
    <section
      className="skills-catalog-panel"
      data-testid="skills-catalog-panel"
      aria-label="Skills 目录"
    >
      <header className="skills-catalog-header">
        <span className="skills-catalog-title">Skills 目录</span>
        {props.onReload ? (
          <button
            type="button"
            className="skills-catalog-reload"
            data-testid="skills-catalog-reload"
            disabled={props.busy}
            onClick={() => props.onReload?.()}
            title="重新扫描技能目录（文件改动也会自动热更新）"
          >
            重新扫描
          </button>
        ) : null}
        <div className="skills-catalog-stats" data-testid="skills-catalog-stats">
          共 {props.totalCount} 个 · 已激活 {props.activatedCount}
        </div>
      </header>
      <SkillsOriginFilter
        value={props.originFilter}
        onChange={props.onChangeOriginFilter}
        counts={counts}
      />
      {props.error ? (
        <div className="skills-catalog-error" data-testid="skills-catalog-error" role="alert">
          {props.error}
        </div>
      ) : null}
      {filtered.length === 0 ? (
        <SkillsCatalogEmpty origin={props.originFilter} />
      ) : (
        <ul className="skills-catalog-list" data-testid="skills-catalog-list">
          {filtered.map((s) => (
            <SkillRow
              key={s.name}
              skill={s}
              busy={props.busy}
              onActivate={props.onActivate}
              onDeactivate={props.onDeactivate}
              {...(props.onDisable ? { onDisable: props.onDisable } : {})}
              {...(props.onEnable ? { onEnable: props.onEnable } : {})}
            />
          ))}
        </ul>
      )}
    </section>
  );
}

// ============================================================================
// permission/PermissionDialog.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 62-70,72-110）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
//
// v1.100（工作区绑定）：
//   - 展示 Guard 的敏感判定 findings（越界 / 外部脚本 / 提权 / 破坏性…）
//   - requiresReview=true（critical）时只保留「允许一次 / 拒绝」，并明示不记规则
// ============================================================================

import type { SensitiveFinding, SensitivityKind } from '@shanhai/contracts';
import type { ReactNode } from 'react';

export interface PermissionDialogProps {
  visible: boolean;
  tool: string;
  tier: 'read' | 'write' | 'execute' | 'network' | 'destructive';
  argsSummary: string;
  diffPreview?: string;
  command?: string;
  /** 敏感操作判定结果（来自 Guard.scanSensitiveOperations） */
  findings?: readonly SensitiveFinding[];
  /** true = critical 项：只能「仅本次允许」 */
  requiresReview?: boolean;
  /** 灰色区分类器裁决（balanced 模式） */
  classifier?: { risk: 'low' | 'medium' | 'high'; reversible: boolean; reasonCode: string };
  /** 该操作是否可回滚（工作区内 + 写前快照） */
  reversible?: boolean;
  /** 本次判定生效的审批模式 */
  mode?: 'strict' | 'balanced' | 'open';
  onDecide(
    decision: 'allow' | 'deny' | 'allow_run' | 'allow_session' | 'allow_project' | 'allow_global',
  ): void;
}

const TIER_GLYPH: Record<PermissionDialogProps['tier'], string> = {
  read: '读',
  write: '书',
  execute: '行',
  network: '网',
  destructive: '毁',
};

const TIER_LABEL: Record<PermissionDialogProps['tier'], string> = {
  read: '读 · 只读',
  write: '书 · 写入',
  execute: '行 · 执行',
  network: '网 · 网络',
  destructive: '毁 · 破坏',
};

/** 敏感项类别 → 印章旁的短标签 */
const KIND_LABEL: Record<SensitivityKind, string> = {
  outside_workspace: '越界路径',
  external_script: '外部脚本',
  inline_interpreter: '内联代码',
  privilege_escalation: '请求提权',
  destructive_command: '破坏性命令',
  secret_access: '凭证访问',
  remote_code_pipe: '远程代码',
};

interface DecisionDef {
  key: 'allow' | 'allow_run' | 'allow_session' | 'deny' | 'allow_project' | 'allow_global';
  glyph: string;
  short: string;
  full: string;
  primary?: boolean;
}

const DECISIONS: readonly DecisionDef[] = [
  { key: 'allow', glyph: '允', short: 'A', full: '允许一次' },
  { key: 'allow_run', glyph: '任', short: 'T', full: '本次任务允许' },
  { key: 'allow_session', glyph: '会', short: 'S', full: '本会话允许' },
  { key: 'allow_project', glyph: '项', short: 'P', full: '项目允许' },
  { key: 'allow_global', glyph: '全', short: 'G', full: '全局允许' },
  { key: 'deny', glyph: '拒', short: 'D', full: '拒绝', primary: true },
];

export function PermissionDialog({
  visible,
  tool,
  tier,
  argsSummary,
  diffPreview,
  command,
  findings,
  requiresReview,
  classifier,
  reversible,
  mode,
  onDecide,
}: PermissionDialogProps): ReactNode | null {
  if (!visible) return null;
  const critical = requiresReview === true;
  // 边界类（越界路径 / 外部脚本）：可以记住，但只覆盖当前目录 + 同一类命令
  const boundary =
    !critical &&
    (findings ?? []).some((f) => f.kind === 'outside_workspace' || f.kind === 'external_script');
  // critical 项不提供「记住」：一次审核不能永久扩大权限边界
  const decisions = critical
    ? DECISIONS.filter((d) => d.key === 'allow' || d.key === 'deny')
    : DECISIONS;
  return (
    <div role="dialog" aria-modal="true" className="permission-dialog">
      <div className="permission-card" data-tier={tier} data-review={critical ? 'true' : 'false'}>
        {/* 顶部小楣头：tier 字符印 + 标题 */}
        <header className="permission-card-head">
          <span className="permission-tier-seal" aria-hidden="true" data-tier={tier}>
            {TIER_GLYPH[tier]}
          </span>
          <div className="permission-head-text">
            <h2 className="permission-card-title">需示下 · 工具请示</h2>
            <div className="permission-head-meta">
              <code className="permission-tool-name" data-testid="permission-tool">
                {tool}
              </code>
              <span className="permission-tier-label">{TIER_LABEL[tier]}</span>
            </div>
          </div>
        </header>

        <p className="permission-args">{argsSummary}</p>

        {command ? (
          <div className="permission-cmd-wrap">
            <div className="permission-cmd-tag">CMD</div>
            <code className="permission-cmd">{command}</code>
          </div>
        ) : null}

        {classifier !== undefined || reversible === true || mode !== undefined ? (
          <div className="permission-verdict" data-testid="permission-verdict">
            {classifier !== undefined ? (
              <span className="permission-verdict-risk" data-risk={classifier.risk}>
                分类器 · {classifier.risk} · {classifier.reasonCode}
              </span>
            ) : null}
            {reversible === true ? (
              <span className="permission-verdict-reversible">可回滚（写前快照）</span>
            ) : null}
            {mode !== undefined ? (
              <span className="permission-verdict-mode" data-mode={mode}>
                模式 · {mode}
              </span>
            ) : null}
          </div>
        ) : null}

        {findings && findings.length > 0 ? (
          <div className="permission-findings" data-testid="permission-findings">
            <div className="permission-findings-tag">敏感判定 · Findings</div>
            <ul className="permission-findings-list">
              {findings.map((f) => (
                <li
                  key={`${f.kind}-${f.subject ?? f.detail}`}
                  className="permission-finding"
                  data-severity={f.severity}
                >
                  <span className="permission-finding-seal" aria-hidden="true">
                    {f.severity === 'critical' ? '重' : '警'}
                  </span>
                  <span className="permission-finding-text">
                    <span className="permission-finding-kind">{KIND_LABEL[f.kind]}</span>
                    <span className="permission-finding-detail">{f.detail}</span>
                  </span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}

        {diffPreview ? (
          <div className="permission-preview-wrap">
            <div className="permission-preview-tag">DIFF</div>
            <pre className="permission-preview">{diffPreview}</pre>
          </div>
        ) : null}

        {critical ? (
          <p className="permission-review-note" data-testid="permission-review-note">
            此项属关键敏感操作：仅本次放行，不会写入允许规则；下次仍需你确认。
          </p>
        ) : boundary ? (
          <p className="permission-boundary-note" data-testid="permission-boundary-note">
            边界外路径：选择「本会话 / 项目 / 全局允许」后，仅对该目录下的同类操作生效；
            脚本内容变化后会重新审核。
          </p>
        ) : null}

        <div className="permission-actions">
          {decisions.map((d) => (
            <button
              key={d.key}
              type="button"
              className={`permission-action ${d.primary ? 'permission-action--deny' : ''}`}
              onClick={() => onDecide(d.key)}
              data-decision={d.key}
              data-primary={d.primary ? 'true' : 'false'}
            >
              <span className="permission-action-glyph" aria-hidden="true">
                {d.glyph}
              </span>
              <span className="permission-action-text">
                <span className="permission-action-short">{d.short}</span>
                <span className="permission-action-full">{d.full}</span>
              </span>
            </button>
          ))}
        </div>
      </div>
    </div>
  );
}

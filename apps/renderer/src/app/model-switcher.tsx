// SPEC §19 M5+（v1.92+）— Models 域 chat 头部模型切换器（紧凑版）
//   渲染位置：InputBox 的「发送按钮左边」—— 由父组件通过 modelSwitcherSlot 注入。
//   UI：单行 trigger，只显示当前 active model 的 displayName；点击展开下拉菜单。
//
//   行为：
//     - 状态=idle：点击选新模型 → 立即调 shanhai.session.setActiveModel 写盘
//     - 状态=running：点击 → 弹 confirm dialog
//       "放弃当前输出，使用 [新模型] 继续？当前输出将作为上下文传入新模型。"
//       - 确认：3 步救援流程
//         1) shanhai.session.interrupt(runId) — 停当前 run
//         2) shanhai.session.setActiveModel(sessionId, newModelId) — 切模型
//         3) 通过 onRescueReplay 让父组件重发同一段 user text
//       - 取消：保持原样
//
//   新增模型后立即可见：
//     - 本组件启动 / 每次 activeSessionId 变化时拉一次 catalog（`shanhai.models.list`）
//     - 父组件在 ModelsSettingsPanel 新增模型成功后，调用 onModelsChanged()（可选 callback）
//       → 触发 catalog 重新拉取 → 新模型在下拉里立即可见。

import type { ReactNode } from 'react';
import { useCallback, useEffect, useState } from 'react';
import type {
  ModelCardView,
  ModelsListResult,
  ModelsSetDefaultResult,
  SessionGetActiveModelResult,
  SessionSetActiveModelResult,
} from '@shanhai/contracts';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

// IPC channel 集中常量
const CH_LIST = 'shanhai.models.list' as const;
const CH_SET_DEFAULT = 'shanhai.models.setDefault' as const;
const CH_SET_ACTIVE = 'shanhai.session.setActiveModel' as const;
const CH_GET_ACTIVE = 'shanhai.session.getActiveModel' as const;
const CH_INTERRUPT = 'shanhai.session.interrupt' as const;

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export interface ModelSwitcherProps {
  /** 当前 session id（null 时只展示 catalog 摘要 + 提示"未选 session"） */
  sessionId: string | null;
  /** 当前 session 是否正在跑（true → 切模型弹 confirm） */
  running: boolean;
  /** 当前正在跑的 runId（running=true 时必填；切模型救援流程要传给 interrupt） */
  runId: string | null;
  /** 父组件 replay callback —— mid-run 救援第 3 步：父组件知道 lastUserText / buildHistoryForSend → 调 onSend(lastUserText) 重发 */
  onRescueReplay?: (input: { sessionId: string; targetModelId: string }) => void;
  /** 模型切换完成通知（父组件可刷新右栏 contextWindow） */
  onChanged?: (input: { modelId: string | null; model: ModelCardView | null }) => void;
  /**
   * 新增 / 删除 / 更新模型后由父组件调（ModelsSettingsPanel 在 add / remove 成功后调），
   * 触发 catalog 重新拉取，让下拉菜单立即反映变化。
   */
  onModelsChanged?: () => void;
  /**
   * 增量为 v1.93 留口：catalog 变化 token（父组件持有，每次 catalog 写盘后自增）；
   * ModelSwitcher useEffect 依赖 token 触发重新拉。
   */
  catalogVersion?: number;
}

export function ModelSwitcher(props: ModelSwitcherProps): ReactNode | null {
  const api: ShanhaiApi | null = createWindowBridge();

  const [catalog, setCatalog] = useState<ModelCardView[]>([]);
  const [active, setActive] = useState<ModelCardView | null>(null);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  // §Bug-fix v1.92+：catalog 全局默认（无 session 时作为激活显示与切换目标）
  const [catalogDefaultId, setCatalogDefaultId] = useState<string | null>(null);
  const [open, setOpen] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [confirmPending, setConfirmPending] = useState<{
    targetModelId: string;
    targetModelName: string;
  } | null>(null);

  // 拉 catalog（启动 / sessionId 变 / catalogVersion 变 → 重拉）
  useEffect(() => {
    if (!api) return;
    let cancelled = false;
    (async () => {
      try {
        const env = await api.invoke(CH_LIST, {}, rid('ms-list'));
        if (cancelled || !env.ok) return;
        const r = env.result as ModelsListResult;
        setCatalog(r.models ?? []);
        // §Bug-fix v1.92+：catalog 默认 id（无 session 时作为"当前激活"显示与切换目标）
        setCatalogDefaultId(r.activeModelId ?? null);
      } catch {
        /* noop */
      }
    })();
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [api, props.catalogVersion, props.onModelsChanged]);

  // sessionId 变化 / 启动时：拉当前激活模型
  //   §Bug-fix v1.92+：无 session 时回退到 catalog default（与 catalogDefaultId state 同步）
  //   让 trigger 在任意状态下都能显示当前默认。
  useEffect(() => {
    if (!api) return;
    if (!props.sessionId) {
      // 无 session：用 catalog default 作为显示用 active
      const fallback = catalogDefaultId
        ? catalog.find((m) => m.id === catalogDefaultId) ?? null
        : null;
      setActive(fallback);
      setActiveModelId(catalogDefaultId);
      return;
    }
    let cancelled = false;
    (async () => {
      try {
        const env = await api.invoke(
          CH_GET_ACTIVE,
          { sessionId: props.sessionId as string },
          rid('ms-active'),
        );
        if (cancelled || !env.ok) return;
        const r = env.result as SessionGetActiveModelResult;
        setActive(r.model ?? null);
        setActiveModelId(r.modelId ?? null);
      } catch {
        /* noop */
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [api, props.sessionId, catalog, catalogDefaultId]);

  // 切模型：idle 直接写；running 弹 confirm
  //   §Bug-fix v1.92+：原版在无 active session 时直接 return，用户感知"手动选也失败"。
  //   现改为：无 session 时回退到 catalog default（ch.setDefault）—— 让用户在还没建
  //   会话时也能选默认模型；下次 session.create 时即用这个默认。
  const selectModel = useCallback(
    async (modelId: string): Promise<void> => {
      if (!api) return;
      const target = catalog.find((m) => m.id === modelId);
      if (!target) return;
      // 已有 active model 且 id 相同 → 收起
      const currentActiveId = activeModelId ?? catalogDefaultId;
      if (modelId === currentActiveId) {
        setOpen(false);
        return;
      }
      // running 状态 → 弹 confirm（无论 session 是否存在都按 rescue 流程走）
      if (props.running && props.runId && props.sessionId) {
        setConfirmPending({ targetModelId: modelId, targetModelName: target.displayName });
        setOpen(false);
        return;
      }
      // idle 分支
      setBusy(true);
      setError(null);
      try {
        if (props.sessionId) {
          // 有 session：写 SQLite session.active_model_id
          const env = await api.invoke(
            CH_SET_ACTIVE,
            { sessionId: props.sessionId, modelId },
            rid('ms-set'),
          );
          if (!env.ok) {
            setError(env.error?.userMessage ?? '切换失败');
            return;
          }
          const out = env.result as SessionSetActiveModelResult;
          setActive(out.model);
          setActiveModelId(out.modelId);
          props.onChanged?.({ modelId: out.modelId, model: out.model });
        } else {
          // 无 session：写 catalog default（下次新建会话即用此模型）
          const env = await api.invoke(
            CH_SET_DEFAULT,
            { id: modelId },
            rid('ms-default'),
          );
          if (!env.ok) {
            setError(env.error?.userMessage ?? '设置默认失败');
            return;
          }
          const out = env.result as ModelsSetDefaultResult;
          setActiveModelId(out.activeModelId);
          setActive(target);
          props.onChanged?.({ modelId: out.activeModelId, model: target });
        }
        setOpen(false);
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [api, props, catalog, activeModelId, catalogDefaultId],
  );

  // confirm 救援：3 步
  //   1) 停当前 run
  //   2) 切模型（写盘）
  //   3) 调 onRescueReplay 让父组件重发（父组件知道 lastUserText / buildHistoryForSend）
  const confirmRescue = useCallback(async (): Promise<void> => {
    if (!api || !props.sessionId || !props.runId || !confirmPending) return;
    setBusy(true);
    setError(null);
    try {
      // 1) 停当前 run
      const intEnv = await api.invoke(
        CH_INTERRUPT,
        { sessionId: props.sessionId, runId: props.runId },
        rid('ms-int'),
      );
      if (!intEnv.ok) {
        setError(intEnv.error?.userMessage ?? '停止当前输出失败');
        setConfirmPending(null);
        return;
      }
      // 2) 切模型
      const setEnv = await api.invoke(
        CH_SET_ACTIVE,
        { sessionId: props.sessionId, modelId: confirmPending.targetModelId },
        rid('ms-set'),
      );
      if (!setEnv.ok) {
        setError(setEnv.error?.userMessage ?? '切模型失败');
        setConfirmPending(null);
        return;
      }
      const out = setEnv.result as SessionSetActiveModelResult;
      setActive(out.model);
      setActiveModelId(out.modelId);
      props.onChanged?.({ modelId: out.modelId, model: out.model });
      // 3) 通知父组件 replay（父组件负责 buildHistoryForSend + 调 onSend）
      //    失败不回滚 setActive —— abort + setActive 已成功；用户可手动重发。
      if (props.onRescueReplay) {
        try {
          props.onRescueReplay({
            sessionId: props.sessionId,
            targetModelId: confirmPending.targetModelId,
          });
        } catch (e) {
          void e;
        }
      }
      setConfirmPending(null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api, props, confirmPending]);

  if (!api) {
    return null;
  }

  // 紧凑 trigger：只显示 active.displayName；空态显示 "选择模型" 占位
  //   外层 <details> 自管 open/close —— 不需要 useState + 浮层定位。
  //   catalog 为空时显示 "未配置"，点击无效（提示去设置 → 模型）。
  //   §Bug-fix v1.92+：active 已由上面 useEffect 同步：
  //     - 有 session：useEffect 拉到 session.activeModelId
  //     - 无 session：useEffect 落到 catalogDefaultId
  const label = active
    ? active.displayName
    : catalog.length === 0
      ? '未配置模型'
      : '选择模型';
  const empty = catalog.length === 0;

  return (
    <details
      className="model-switcher-slot"
      data-testid="zh-model-switcher"
      data-open={open}
      data-busy={busy}
      data-active-model-id={activeModelId ?? ''}
      onToggle={(e) => setOpen((e.currentTarget as HTMLDetailsElement).open)}
    >
      <summary
        className="model-switcher-trigger-slot"
        data-testid="zh-model-switcher-trigger"
        data-empty={empty}
      >
        <span className="model-switcher-name">{label}</span>
        {catalog.length > 0 ? (
          <span className="model-switcher-caret-slot" aria-hidden="true">
            ▾
          </span>
        ) : null}
      </summary>
      {open && catalog.length > 0 ? (
        <div
          className="model-switcher-menu-slot"
          data-testid="zh-model-switcher-menu"
          role="listbox"
        >
          {catalog.map((m) => (
            <button
              type="button"
              key={m.id}
              className="model-switcher-item-slot"
              data-testid={`zh-model-switcher-item-${m.id}`}
              // §Bug-fix v1.92+：无 session 时 activeModelId 为 null，
              //   退到 catalogDefaultId（catalog 列表的默认）。两种来源都要高亮 ✓。
              data-active={m.id === (activeModelId ?? catalogDefaultId)}
              onClick={(e) => {
                // 阻止 summary 收起
                e.preventDefault();
                void selectModel(m.id);
              }}
              role="option"
              aria-selected={m.id === (activeModelId ?? catalogDefaultId)}
            >
              <span className="model-switcher-item-name-slot">{m.displayName}</span>
              {m.id === (activeModelId ?? catalogDefaultId) ? (
                <span className="model-switcher-item-badge-slot" aria-label="当前">
                  ✓
                </span>
              ) : null}
            </button>
          ))}
        </div>
      ) : null}
      {open && catalog.length === 0 ? (
        <div className="model-switcher-menu-slot" data-testid="zh-model-switcher-menu">
          <p className="model-switcher-empty-slot" data-testid="zh-model-switcher-empty">
            尚未配置模型。请到「设置 → 模型」里添加。
          </p>
        </div>
      ) : null}
      {error ? (
        <p className="model-switcher-error-slot" data-testid="zh-model-switcher-error" role="alert">
          {error}
        </p>
      ) : null}
      {confirmPending ? (
        <div
          className="model-switcher-confirm-slot"
          data-testid="zh-model-switcher-confirm"
          role="alertdialog"
          aria-label="确认切换模型"
        >
          <p>
            放弃当前输出，使用 <b>{confirmPending.targetModelName}</b> 继续？
          </p>
          <small>当前输出将作为上下文传入新模型。</small>
          <div className="model-switcher-confirm-actions-slot">
            <button
              type="button"
              data-testid="zh-model-switcher-confirm-cancel"
              disabled={busy}
              onClick={() => setConfirmPending(null)}
            >
              取消
            </button>
            <button
              type="button"
              data-testid="zh-model-switcher-confirm-ok"
              disabled={busy}
              onClick={() => void confirmRescue()}
            >
              {busy ? '切换中…' : '确认切换'}
            </button>
          </div>
        </div>
      ) : null}
    </details>
  );
}

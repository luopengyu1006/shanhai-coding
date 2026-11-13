// SPEC §19 M5+（v1.92+）— Models 设置面板
//   顶部：当前默认模型（catalog.activeModelId）展示
//   中部：catalog 列表（displayName / modelType / model / apiKey 脱敏 / maxContext / 操作）
//   底部：「+ 新增」表单（含 maxContext 档位 chips + 自定义）
//
//  范式：与 memory-settings-panel.tsx 同型 —— panel 自取 IPC bridge，useState + useEffect；
//  数据规模小（通常 1~5 条），不需要 store + reducer。
//
//  v1.92+ Models-rescue 新增：
//   - 铸·模提交时先调 shanhai.models.testValidity 真实发一次最简 chat，验证通过才落 add
//   - 删除用自定义 shanhai 风格 ConfirmDialog（不再走原生 confirm）

import {
  asTokenCount,
  type ModelCardView,
  type ModelEffort,
  type ModelsListResult,
  type ModelsSetDefaultResult,
  type ModelsTestValidityResult,
  type ModelsUpdateResult,
  type ModelType,
  type TokenCount,
} from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';
import { EFFORT_PRESETS, effortHint } from './model-effort-presets.ts';

// ── IPC channel 集中常量（与 desktop 主进程 handler 一致）──
const CH_LIST = 'shanhai.models.list' as const;
const CH_ADD = 'shanhai.models.add' as const;
const CH_UPDATE = 'shanhai.models.update' as const;
const CH_REMOVE = 'shanhai.models.remove' as const;
const CH_SET_DEFAULT = 'shanhai.models.setDefault' as const;
const CH_TEST_VALIDITY = 'shanhai.models.testValidity' as const;

// ── effort 档位（§Effort）────────────────────────────────────────────
//   档位表抽到 model-effort-presets.ts —— 设置页与输入框共用同一份，
//   保证「设置 → 模型 → 思考深度」与输入框里模型名右边的下拉永远一致。
//   协议：`reasoning_effort: 'max'`（顶层字符串，非对象），档位越高思考越充分；省略时服务端按 max 档处理。
//   刻意**不提供**「关闭思考」选项 —— 服务端对 effort:'none' / thinking:disabled 一律返 400。

// ── maxContext 档位（用户提的"几个档位点击选择，也可以输入"）──
const CONTEXT_PRESETS: ReadonlyArray<{ label: string; value: TokenCount }> = [
  { label: '8k', value: asTokenCount(8_192) },
  { label: '16k', value: asTokenCount(16_384) },
  { label: '32k', value: asTokenCount(32_768) },
  { label: '64k', value: asTokenCount(65_536) },
  { label: '128k', value: asTokenCount(131_072) },
  { label: '200k', value: asTokenCount(200_000) },
  { label: '1M', value: asTokenCount(1_000_000) },
];

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

function redactKey(apiKey: string): string {
  if (apiKey.length === 0) return '(empty)';
  if (apiKey.length <= 4) return '****';
  return `****${apiKey.slice(-4)}`;
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(n % 1_000_000 === 0 ? 0 : 1)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n % 1_000 === 0 ? 0 : 1)}k`;
  return String(n);
}

export interface ModelsSettingsPanelProps {
  visible: boolean;
  /**
   * §19 M5+ / v1.92+ Models-rescue：catalog 写盘后回调（add / update / remove / setDefault）。
   *   父组件拿这个去触发 chat 头部 ModelSwitcher 重新拉 catalog —— 新增/删除/更新
   *   后立即可见。
   */
  onModelsChanged?: () => void;
  /**
   * §Effort：catalog 变化 token（父组件每次 catalog 写盘后自增）。
   *   面板 useEffect 依赖它触发重新拉 catalog —— 这样在**输入框里**改了
   *   「思考深度」后，本面板打开/停留时也会看到同一份档位（两处读写同一个
   *   catalog 条目的 effort 字段，天然一致）。
   */
  catalogVersion?: number;
}

export function ModelsSettingsPanel({
  visible,
  onModelsChanged,
  catalogVersion,
}: ModelsSettingsPanelProps): ReactNode | null {
  const api: ShanhaiApi | null = createWindowBridge();

  const [models, setModels] = useState<ModelCardView[]>([]);
  const [activeModelId, setActiveModelId] = useState<string | null>(null);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [showAdd, setShowAdd] = useState<boolean>(false);
  // §19 M5+ / v1.92+ Models-rescue：删除二次确认 dialog 状态
  const [pendingRemove, setPendingRemove] = useState<ModelCardView | null>(null);

  const refresh = useCallback(async (): Promise<void> => {
    if (!api) return;
    setBusy(true);
    setError(null);
    try {
      const env = await api.invoke(CH_LIST, {}, rid('models-refresh'));
      if (!env.ok) {
        setError(env.error?.userMessage ?? '读取模型列表失败');
        return;
      }
      const result = env.result as ModelsListResult;
      setModels(result.models ?? []);
      setActiveModelId(result.activeModelId ?? null);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api]);

  useEffect(() => {
    // catalogVersion 只作为「重拉」触发器：值本身不参与请求体，此处显式引用以
    //   让依赖声明与实现一致（而不是靠 suppress 注释掩盖）。
    void catalogVersion;
    if (visible) void refresh();
  }, [visible, refresh, catalogVersion]);

  const onSetDefault = useCallback(
    async (id: string): Promise<void> => {
      if (!api) return;
      setBusy(true);
      setError(null);
      try {
        const env = await api.invoke(CH_SET_DEFAULT, { id }, rid('models-default'));
        if (!env.ok) {
          setError(env.error?.userMessage ?? '设置默认失败');
          return;
        }
        const out = env.result as ModelsSetDefaultResult;
        setActiveModelId(out.activeModelId);
        // §19 M5+ / v1.92+ Models-rescue：catalog 变化 → 通知父组件
        onModelsChanged?.();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [api, onModelsChanged],
  );

  // §Effort：行内改思考深度档位（走 shanhai.models.update）。
  //   传 null = 清空（回到「不注入 reasoning_effort」）。
  const onUpdateEffort = useCallback(
    async (id: string, effort: ModelEffort | null): Promise<void> => {
      if (!api) return;
      setBusy(true);
      setError(null);
      try {
        const env = await api.invoke(CH_UPDATE, { id, effort }, rid('models-effort'));
        if (!env.ok) {
          setError(env.error?.userMessage ?? '修改思考深度失败');
          return;
        }
        const out = env.result as ModelsUpdateResult;
        // 原地更新列表（不重拉 —— 列表通常只有几条，但重拉更简单且不会闪烁）
        setModels((prev) => prev.map((m) => (m.id === id ? out.model : m)));
        // §19 M5+ / v1.92+ Models-rescue：catalog 变化 → 通知父组件
        onModelsChanged?.();
      } catch (e) {
        setError((e as Error).message);
      } finally {
        setBusy(false);
      }
    },
    [api, onModelsChanged],
  );

  // §19 M5+ / v1.92+ Models-rescue：删除入口改成打开 ConfirmDialog（不直接 confirm）
  const onRemove = useCallback(
    (id: string): void => {
      const target = models.find((m) => m.id === id) ?? null;
      setPendingRemove(target);
    },
    [models],
  );

  const confirmRemove = useCallback(async (): Promise<void> => {
    if (!api || !pendingRemove) return;
    const id = pendingRemove.id;
    setPendingRemove(null);
    setBusy(true);
    setError(null);
    try {
      const env = await api.invoke(CH_REMOVE, { id }, rid('models-remove'));
      if (!env.ok) {
        setError(env.error?.userMessage ?? '删除失败');
        return;
      }
      await refresh();
      // §19 M5+ / v1.92+ Models-rescue：catalog 变化 → 通知父组件
      onModelsChanged?.();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api, pendingRemove, refresh, onModelsChanged]);

  const counts = useMemo(() => ({ total: models.length }), [models]);

  if (!visible) {
    return <p className="empty">模型域未启用（需先注入 IPC bridge）</p>;
  }

  return (
    <section className="models-settings-panel" data-testid="zh-models-settings">
      <header className="models-settings-head">
        <h3>模型 · Models</h3>
        <div className="models-settings-head-actions">
          <span className="models-settings-count">
            共 <b>{counts.total}</b> 条
          </span>
          <button
            type="button"
            data-testid="zh-models-refresh"
            onClick={() => void refresh()}
            disabled={busy}
          >
            {busy ? '刷新中…' : '刷新'}
          </button>
          <button
            type="button"
            data-testid="zh-models-add"
            onClick={() => setShowAdd((s) => !s)}
            disabled={busy}
          >
            {showAdd ? '收起' : '+ 新增'}
          </button>
        </div>
      </header>

      {error ? (
        <p className="models-settings-error" data-testid="zh-models-error" role="alert">
          {error}
        </p>
      ) : null}

      {showAdd ? (
        <AddModelForm
          api={api}
          busy={busy}
          onCancel={() => setShowAdd(false)}
          onSaved={() => {
            setShowAdd(false);
            void refresh();
            // §19 M5+ / v1.92+ Models-rescue：新增成功 → 通知父组件
            //   触发 chat 头部 ModelSwitcher 重新拉 catalog，新模型立即可见。
            onModelsChanged?.();
          }}
          onError={setError}
        />
      ) : null}

      <ul className="models-settings-list" data-testid="zh-models-list">
        {models.length === 0 ? (
          <li className="models-settings-empty" data-testid="zh-models-empty">
            尚未配置任何模型。点击「+ 新增」添加一个 OpenAI 兼容模型。
          </li>
        ) : (
          models.map((m) => (
            <ModelRow
              key={m.id}
              model={m}
              isDefault={m.id === activeModelId}
              busy={busy}
              onSetDefault={() => void onSetDefault(m.id)}
              onRemove={() => onRemove(m.id)}
              onUpdateEffort={(effort) => void onUpdateEffort(m.id, effort)}
            />
          ))
        )}
      </ul>

      {/* §19 M5+ / v1.92+ Models-rescue：删除二次确认 dialog（山海烛龙风格） */}
      {pendingRemove ? (
        <ConfirmDestroyDialog
          target={pendingRemove}
          isDefault={pendingRemove.id === activeModelId}
          busy={busy}
          onCancel={() => setPendingRemove(null)}
          onConfirm={() => void confirmRemove()}
        />
      ) : null}
    </section>
  );
}

// ─── 单行展示 ───────────────────────────────────
interface ModelRowProps {
  model: ModelCardView;
  isDefault: boolean;
  busy: boolean;
  onSetDefault(): void;
  onRemove(): void;
  /** §Effort：改思考深度档位；null = 清空（回到「不注入 reasoning_effort」）。 */
  onUpdateEffort(effort: ModelEffort | null): void;
}

export function ModelRow({
  model,
  isDefault,
  busy,
  onSetDefault,
  onRemove,
  onUpdateEffort,
}: ModelRowProps): ReactNode {
  return (
    <li className="models-row" data-testid={`zh-models-row-${model.id}`} data-default={isDefault}>
      <div className="models-row-head">
        <span className="models-row-name">{model.displayName}</span>
        <span className="models-row-type">{model.modelType}</span>
        {isDefault ? (
          <span className="models-row-default" data-testid="zh-models-default-badge">
            默认
          </span>
        ) : null}
      </div>
      <div className="models-row-meta">
        <span>
          <code>{model.model}</code>
        </span>
        <span>apiKey: {redactKey(model.apiKey)}</span>
        <span>ctx: {formatTokens(model.maxContext)}</span>
        {model.baseUrl ? (
          <span>
            baseUrl: <code>{model.baseUrl}</code>
          </span>
        ) : null}
      </div>
      {/* §Effort：行内思考深度选择。
          下拉第一个选项是「默认」= 不注入 reasoning_effort（服务端按 max 档处理），
          与本项目既有行为一致；其余为显式档位。 */}
      <label className="models-row-effort" data-testid={`zh-models-effort-field-${model.id}`}>
        <span className="models-row-effort-label">思考深度</span>
        <select
          value={model.effort ?? ''}
          data-testid={`zh-models-effort-select-${model.id}`}
          disabled={busy}
          onChange={(e) => {
            const v = e.currentTarget.value;
            onUpdateEffort(v === '' ? null : (v as ModelEffort));
          }}
        >
          <option value="">默认</option>
          {EFFORT_PRESETS.map((p) => (
            <option key={p.value} value={p.value}>
              {p.label}
            </option>
          ))}
        </select>
        <span className="models-row-effort-hint">
          {effortHint(model.effort)}
          {/* §Effort-hot-toggle（方案 A）：per-turn 生效 —— 切换后从「下一次模型
              请求」起生效（新会话同样立即生效）；已发出的请求体不变。 */}
          <em className="models-row-effort-effect">· 切换后从下一次模型请求起生效</em>
        </span>
      </label>
      <div className="models-row-actions">
        {!isDefault ? (
          <button
            type="button"
            data-testid={`zh-models-set-default-${model.id}`}
            disabled={busy}
            onClick={onSetDefault}
          >
            设为默认
          </button>
        ) : null}
        <button
          type="button"
          data-testid={`zh-models-remove-${model.id}`}
          disabled={busy}
          onClick={onRemove}
        >
          删除
        </button>
      </div>
    </li>
  );
}

// ─── 新增表单 ───────────────────────────────────
interface AddModelFormProps {
  api: ShanhaiApi | null;
  busy: boolean;
  onCancel(): void;
  onSaved(): void;
  onError(msg: string | null): void;
}

/**
 * §19 M5+ / v1.92+ Models-rescue：表单提交分三段：
 *   1. 验证表单字段（必填）
 *   2. testValidity：真实发一次最简 chat（apiKey / baseUrl / model 三件套）
 *   3. add：验证通过后落盘
 * 任意一步失败都不调 add；testValidity 失败时把 errorCode 翻译成人话显示在错误条。
 */
type SubmitPhase = 'idle' | 'validating' | 'saving';

export function AddModelForm({
  api,
  busy,
  onCancel,
  onSaved,
  onError,
}: AddModelFormProps): ReactNode {
  const [displayName, setDisplayName] = useState('');
  const [modelType, setModelType] = useState<ModelType>('openai');
  const [model, setModel] = useState('gpt-4o-mini');
  const [apiKey, setApiKey] = useState('');
  const [baseUrl, setBaseUrl] = useState('');
  const [maxContextPreset, setMaxContextPreset] = useState<TokenCount>(asTokenCount(128_000));
  const [maxContextCustom, setMaxContextCustom] = useState<string>('');
  // §Effort：思考深度档位；'' = 未设置（不注入 reasoning_effort，服务端按 max 档）。
  const [effort, setEffort] = useState<ModelEffort | ''>('');
  const [showKey, setShowKey] = useState(false);
  const [phase, setPhase] = useState<SubmitPhase>('idle');
  const [localError, setLocalError] = useState<string | null>(null);
  // §19 M5+ / v1.92+ Models-rescue：高端触感的微交互状态
  //   - focusedField：聚焦时给当前 input 框触发「烛龙朱砂环」动效
  //   - shake：错误出现时整段表单震动反馈
  const [focusedField, setFocusedField] = useState<string | null>(null);
  const [shake, setShake] = useState<number>(0);
  //   触发 shake 重新跑一次 CSS 动画：变更 key prop，浏览器自动重启 keyframes
  const triggerShake = useCallback((): void => {
    setShake((s) => s + 1);
  }, []);

  const finalMaxContext = useMemo<TokenCount>(() => {
    if (maxContextCustom.trim().length > 0) {
      const n = Number.parseInt(maxContextCustom, 10);
      if (Number.isFinite(n) && n > 0) return asTokenCount(n);
    }
    return maxContextPreset;
  }, [maxContextCustom, maxContextPreset]);

  const onSubmit = useCallback(
    async (e: React.FormEvent): Promise<void> => {
      e.preventDefault();
      if (!api) return;
      if (!displayName.trim() || !model.trim() || !apiKey.trim()) {
        setLocalError('展示名称、model 名称、apiKey 必填');
        triggerShake();
        return;
      }
      const trimmedBaseUrl = baseUrl.trim();

      // §Models-rescue：阶段 1/2 —— 探活。seal button 进入「验证中」状态
      setPhase('validating');
      setLocalError(null);
      onError(null);
      let probeResult: ModelsTestValidityResult;
      try {
        const env = await api.invoke(
          CH_TEST_VALIDITY,
          {
            apiKey: apiKey.trim(),
            ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
            model: model.trim(),
            modelType,
            // §Effort：探活带上档位 —— 服务端若不支持该档，探活阶段就报错
            ...(effort !== '' ? { effort } : {}),
          },
          rid('models-validity'),
        );
        if (!env.ok) {
          setLocalError(env.error?.userMessage ?? '探活失败');
          triggerShake();
          setPhase('idle');
          return;
        }
        probeResult = env.result as ModelsTestValidityResult;
      } catch (err) {
        setLocalError((err as Error).message);
        triggerShake();
        setPhase('idle');
        return;
      }
      if (!probeResult.ok) {
        // §Models-rescue：探活失败 → 错误条 + 抖动，不写盘
        setLocalError(probeResult.errorMessage ?? '探活失败');
        triggerShake();
        setPhase('idle');
        return;
      }

      // §Models-rescue：阶段 2/2 —— 写盘
      setPhase('saving');
      try {
        const env = await api.invoke(
          CH_ADD,
          {
            displayName: displayName.trim(),
            modelType,
            model: model.trim(),
            apiKey: apiKey.trim(),
            ...(trimmedBaseUrl ? { baseUrl: trimmedBaseUrl } : {}),
            maxContext: finalMaxContext,
            // §Effort：未选 → 不传（缺省 = 不注入 reasoning_effort，与既有行为一致）
            ...(effort !== '' ? { effort } : {}),
          },
          rid('models-add'),
        );
        if (!env.ok) {
          setLocalError(env.error?.userMessage ?? '新增失败');
          triggerShake();
          return;
        }
        onSaved();
      } catch (err) {
        setLocalError((err as Error).message);
        triggerShake();
      } finally {
        setPhase('idle');
      }
    },
    [
      api,
      displayName,
      modelType,
      model,
      apiKey,
      baseUrl,
      finalMaxContext,
      effort,
      onSaved,
      onError,
      triggerShake,
    ],
  );

  const isBusy = busy || phase !== 'idle';
  const submitLabel = phase === 'validating' ? '验证中…' : phase === 'saving' ? '铸造中…' : '铸·入';
  const submitMark = phase === 'validating' ? '问' : phase === 'saving' ? '御' : '御';

  return (
    <form
      key={`models-add-form-${shake}`}
      className="models-add-form"
      data-testid="zh-models-add-form"
      data-shake={shake > 0 ? 'true' : 'false'}
      data-error={localError ? 'true' : 'false'}
      data-phase={phase}
      onSubmit={(e) => void onSubmit(e)}
    >
      {/* §19 M5+ / v1.92+ Models-rescue：铸·模标题栏（山海烛龙的「铸器」意象） */}
      <header className="models-add-form-head" data-testid="zh-models-add-form-head">
        <div className="models-add-form-head-seal" aria-hidden="true">
          铸
        </div>
        <div className="models-add-form-head-meta">
          <h4 className="models-add-form-title">铸·模</h4>
          <p className="models-add-form-subtitle">为山海烛龙注入新的模型：填名 · 填键 · 择上下文</p>
        </div>
      </header>

      {/* 字段：展示名称 + modelType 并排（节省纵向空间） */}
      <div className="models-add-form-row">
        <label
          className="models-add-form-field"
          data-focused={focusedField === 'displayName' ? 'true' : 'false'}
        >
          <span className="models-add-form-label">
            <em className="models-add-form-label-mark">名</em>
            <span>展示名称</span>
            <span className="models-add-form-required">*</span>
          </span>
          <input
            type="text"
            required
            placeholder="工作 · GPT-4o mini"
            value={displayName}
            onFocus={() => setFocusedField('displayName')}
            onBlur={() => setFocusedField(null)}
            onChange={(e) => setDisplayName(e.currentTarget.value)}
            disabled={isBusy}
          />
        </label>
        <label
          className="models-add-form-field models-add-form-field--type"
          data-focused={focusedField === 'modelType' ? 'true' : 'false'}
        >
          <span className="models-add-form-label">
            <em className="models-add-form-label-mark">类</em>
            <span>模型类型</span>
          </span>
          <select
            value={modelType}
            onFocus={() => setFocusedField('modelType')}
            onBlur={() => setFocusedField(null)}
            onChange={(e) => setModelType(e.currentTarget.value as ModelType)}
            disabled={isBusy}
          >
            <option value="openai">openai</option>
            <option value="anthropic" disabled>
              anthropic（v2 启用）
            </option>
            <option value="gemini" disabled>
              gemini（v2 启用）
            </option>
            <option value="ollama" disabled>
              ollama（v2 启用）
            </option>
          </select>
        </label>
      </div>

      {/* 字段：model 名称 */}
      <label
        className="models-add-form-field"
        data-focused={focusedField === 'model' ? 'true' : 'false'}
      >
        <span className="models-add-form-label">
          <em className="models-add-form-label-mark">号</em>
          <span>model 名称</span>
          <span className="models-add-form-required">*</span>
        </span>
        <input
          type="text"
          required
          placeholder="gpt-4o-mini"
          value={model}
          onFocus={() => setFocusedField('model')}
          onBlur={() => setFocusedField(null)}
          onChange={(e) => setModel(e.currentTarget.value)}
          disabled={isBusy}
        />
      </label>

      {/* 字段：apiKey（含显示切换按钮） */}
      <label
        className="models-add-form-field"
        data-focused={focusedField === 'apiKey' ? 'true' : 'false'}
      >
        <span className="models-add-form-label">
          <em className="models-add-form-label-mark">钥</em>
          <span>apiKey</span>
          <span className="models-add-form-required">*</span>
        </span>
        <div className="models-add-form-keyrow">
          <input
            type={showKey ? 'text' : 'password'}
            required
            placeholder="sk-..."
            value={apiKey}
            onFocus={() => setFocusedField('apiKey')}
            onBlur={() => setFocusedField(null)}
            onChange={(e) => setApiKey(e.currentTarget.value)}
            disabled={isBusy}
          />
          <button
            type="button"
            className="models-add-form-eye"
            data-testid="zh-models-toggle-key"
            data-open={showKey}
            aria-label={showKey ? '隐藏 apiKey' : '显示 apiKey'}
            onClick={() => setShowKey((s) => !s)}
            disabled={isBusy}
          >
            <span className="models-add-form-eye-mark" aria-hidden="true">
              {showKey ? '○' : '●'}
            </span>
          </button>
        </div>
      </label>

      {/* 字段：baseUrl（可选） */}
      <label
        className="models-add-form-field"
        data-focused={focusedField === 'baseUrl' ? 'true' : 'false'}
      >
        <span className="models-add-form-label">
          <em className="models-add-form-label-mark">址</em>
          <span>baseUrl</span>
          <small className="models-add-form-optional">可选</small>
        </span>
        <input
          type="text"
          placeholder="https://api.openai.com/v1（默认）"
          value={baseUrl}
          onFocus={() => setFocusedField('baseUrl')}
          onBlur={() => setFocusedField(null)}
          onChange={(e) => setBaseUrl(e.currentTarget.value)}
          disabled={isBusy}
        />
      </label>

      {/* 字段：最大上下文（档位 + 自定义） */}
      {/* onFocus/onBlur 挂在 fieldset 上（focus 事件会冒泡），避免在内部 div 上
          叠加交互 handler 而不得不补一个 ARIA role。 */}
      <fieldset
        className="models-add-form-ctx"
        data-focused={focusedField === 'maxContext' ? 'true' : 'false'}
        onFocus={() => setFocusedField('maxContext')}
        onBlur={() => setFocusedField(null)}
      >
        <legend>
          <em className="models-add-form-label-mark">度</em>
          最大上下文
          <span className="models-add-form-ctx-preview">
            <b>{formatTokens(finalMaxContext)}</b> tokens
          </span>
        </legend>
        <div className="models-add-form-ctx-presets" data-testid="zh-models-ctx-presets">
          {CONTEXT_PRESETS.map((p, idx) => (
            <button
              key={p.label}
              type="button"
              className="models-add-form-ctx-chip"
              data-testid={`zh-models-ctx-${p.label}`}
              data-active={maxContextCustom.trim().length === 0 && maxContextPreset === p.value}
              style={{ animationDelay: `${idx * 30}ms` }}
              onClick={() => {
                setMaxContextPreset(p.value);
                setMaxContextCustom('');
              }}
              disabled={isBusy}
            >
              <span className="models-add-form-ctx-chip-label">{p.label}</span>
            </button>
          ))}
        </div>
        <label className="models-add-form-ctx-custom">
          <span className="models-add-form-label-sm">自定义 tokens</span>
          <input
            type="number"
            min="1"
            placeholder="留空即用上方档位"
            value={maxContextCustom}
            onFocus={() => setFocusedField('maxContext')}
            onBlur={() => setFocusedField(null)}
            onChange={(e) => setMaxContextCustom(e.currentTarget.value)}
            disabled={isBusy}
          />
        </label>
      </fieldset>

      {/* 字段：思考深度 effort（§Effort）
          留空 = 未设置 → 请求体不带 reasoning_effort（服务端按 max 档处理，与既有行为一致）。
          刻意不提供「关闭思考」—— 服务端对 effort:'none' / thinking:disabled 一律返 400。 */}
      <fieldset
        className="models-add-form-ctx"
        data-focused={focusedField === 'effort' ? 'true' : 'false'}
        onFocus={() => setFocusedField('effort')}
        onBlur={() => setFocusedField(null)}
      >
        <legend>
          <em className="models-add-form-label-mark">思</em>
          思考深度
          <span className="models-add-form-ctx-preview">
            effort: <b>{effort === '' ? '默认' : effort}</b>
          </span>
        </legend>
        <div className="models-add-form-ctx-presets" data-testid="zh-models-effort-presets">
          <button
            type="button"
            className="models-add-form-ctx-chip"
            data-testid="zh-models-effort-default"
            data-active={effort === ''}
            onClick={() => setEffort('')}
            disabled={isBusy}
          >
            <span className="models-add-form-ctx-chip-label">默认</span>
          </button>
          {EFFORT_PRESETS.map((p, idx) => (
            <button
              key={p.value}
              type="button"
              className="models-add-form-ctx-chip"
              data-testid={`zh-models-effort-${p.value}`}
              data-active={effort === p.value}
              title={p.hint}
              style={{ animationDelay: `${(idx + 1) * 30}ms` }}
              onClick={() => setEffort(p.value)}
              disabled={isBusy}
            >
              <span className="models-add-form-ctx-chip-label">{p.label}</span>
            </button>
          ))}
        </div>
        <p className="models-add-form-effort-note">
          档位越高思考越充分；留空则不发送 reasoning_effort，由服务端按默认档（max）处理。
        </p>
      </fieldset>

      {/* 错误条：朱砂底 + 描边 + 自带入场 */}
      {localError ? (
        <p className="models-add-form-error" data-testid="zh-models-add-form-error" role="alert">
          <span className="models-add-form-error-mark" aria-hidden="true">
            !
          </span>
          {localError}
        </p>
      ) : null}

      {/* 底部操作栏：朱砂印章主按钮 + 幽灵副按钮 */}
      <div className="models-add-form-actions">
        <button
          type="button"
          className="models-add-form-cancel"
          data-testid="zh-models-add-cancel"
          disabled={busy || phase !== 'idle'}
          onClick={onCancel}
        >
          取消
        </button>
        <button
          type="submit"
          className="models-add-form-seal"
          data-testid="zh-models-add-submit"
          disabled={busy || phase !== 'idle'}
          data-busy={phase !== 'idle'}
          data-phase={phase}
        >
          <span className="models-add-form-seal-mark" aria-hidden="true">
            {submitMark}
          </span>
          <span className="models-add-form-seal-label">{submitLabel}</span>
        </button>
      </div>
    </form>
  );
}

// ─── 删除二次确认 dialog（山海烛龙风格） ───────────────────
interface ConfirmDestroyDialogProps {
  target: ModelCardView;
  isDefault: boolean;
  busy: boolean;
  onCancel(): void;
  onConfirm(): void;
}

/**
 * §19 M5+ / v1.92+ Models-rescue：删除二次确认 dialog（山海烛龙风格）。
 *   - 朱砂 + 青铜 边框
 *   - 篆体「销」印
 *   - 述说模型详情（displayName / model / apiKey 脱敏 / baseUrl / ctx / 是否默认）
 *   - 取消（幽灵）+ 确认销毁（朱砂主按钮）
 */
function ConfirmDestroyDialog({
  target,
  isDefault,
  busy,
  onCancel,
  onConfirm,
}: ConfirmDestroyDialogProps): ReactNode {
  // Esc 关闭：dialog 打开时绑定全局 keydown
  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === 'Escape' && !busy) onCancel();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  // 「点空白关闭」是鼠标便利路径（键盘用户走 Esc 或下方取消按钮）。
  //   放在 document 上而不是给遮罩 div 挂 onClick —— 后者必须补 ARIA role，
  //   而 role="button" 又要求原生 <button>，套在含 alertdialog 的容器上语义更差。
  useEffect(() => {
    const onClick = (e: MouseEvent): void => {
      const el = e.target as HTMLElement | null;
      if (el?.dataset['scrim'] === 'true' && !busy) onCancel();
    };
    document.addEventListener('click', onClick);
    return () => document.removeEventListener('click', onClick);
  }, [busy, onCancel]);

  return (
    <div className="zh-confirm-scrim" data-scrim="true" data-testid="zh-models-confirm-scrim">
      <div
        className="zh-confirm-dialog"
        role="alertdialog"
        aria-modal="true"
        aria-labelledby="zh-models-confirm-title"
        data-testid="zh-models-confirm-dialog"
      >
        <header className="zh-confirm-dialog-head">
          <div className="zh-confirm-dialog-stamp" aria-hidden="true">
            销
          </div>
          <div className="zh-confirm-dialog-head-meta">
            <h4 id="zh-models-confirm-title" className="zh-confirm-dialog-title">
              销毁模型
            </h4>
            <p className="zh-confirm-dialog-subtitle">
              此操作不可逆 —— 模型将从山海烛龙的铸炉中抹除
            </p>
          </div>
        </header>

        <dl className="zh-confirm-dialog-body">
          <div className="zh-confirm-dialog-row">
            <dt>展示名称</dt>
            <dd>{target.displayName}</dd>
          </div>
          <div className="zh-confirm-dialog-row">
            <dt>model</dt>
            <dd>
              <code>{target.model}</code>
            </dd>
          </div>
          <div className="zh-confirm-dialog-row">
            <dt>apiKey</dt>
            <dd>
              <code>{redactKey(target.apiKey)}</code>
            </dd>
          </div>
          <div className="zh-confirm-dialog-row">
            <dt>baseUrl</dt>
            <dd>
              <code>{target.baseUrl ?? 'https://api.openai.com/v1（默认）'}</code>
            </dd>
          </div>
          <div className="zh-confirm-dialog-row">
            <dt>最大上下文</dt>
            <dd>
              <b>{formatTokens(target.maxContext)}</b> tokens
            </dd>
          </div>
          {isDefault ? (
            <div className="zh-confirm-dialog-warn">
              <span className="zh-confirm-dialog-warn-mark" aria-hidden="true">
                !
              </span>
              <span>该模型是当前默认 —— 销毁后默认将自动清空，下次新建会话需重新选择。</span>
            </div>
          ) : null}
        </dl>

        <div className="zh-confirm-dialog-actions">
          <button
            type="button"
            className="zh-confirm-dialog-cancel"
            data-testid="zh-models-confirm-cancel"
            onClick={onCancel}
            disabled={busy}
          >
            取消
          </button>
          <button
            type="button"
            className="zh-confirm-dialog-confirm"
            data-testid="zh-models-confirm-destroy"
            onClick={onConfirm}
            disabled={busy}
            data-busy={busy}
          >
            <span className="zh-confirm-dialog-confirm-mark" aria-hidden="true">
              销
            </span>
            <span className="zh-confirm-dialog-confirm-label">{busy ? '销毁中…' : '确认销毁'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}

// §remote-settings — 飞书机器人设置面板
//   在「设置 → 飞书」里配置 appId / appSecret / 允许使用者白名单 / 项目目录 / 超时 / 群模式，
//   保存后主进程写 remote.json（app_secret 只进 SecretStore）并热重启远程桥。
//
//   范式与 models-settings-panel.tsx 同型：panel 自取 IPC bridge，useState + useEffect，
//   不引入 store / reducer（数据规模小、操作低频）。

import type {
  RemoteProjectView,
  RemoteSettingsSaveResult,
  RemoteSettingsView,
  RemoteStatusView,
  WorkspaceListResult,
  WorkspaceProjectView,
} from '@shanhai/contracts';
import type { ReactNode } from 'react';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

const CH_GET = 'shanhai.remoteSettings.get' as const;
const CH_SET = 'shanhai.remoteSettings.set' as const;
const CH_STATUS = 'shanhai.remoteSettings.status' as const;
const CH_RESTART = 'shanhai.remoteSettings.restart' as const;
const CH_WORKSPACES = 'shanhai.workspace.list' as const;

const CHAT_TAB_LABELS: ReadonlyArray<{ value: 'topic' | 'off'; label: string }> = [
  { value: 'topic', label: '话题群：每个话题一个会话' },
  { value: 'off', label: '关闭：仅处理单聊' },
];

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

/** 路径比较键：Windows 盘符大小写 / 分隔符差异不影响「是否已加入」判断。 */
function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

/** 由目录名派生飞书项目别名（保证不与已用别名冲突）。 */
function deriveAlias(name: string, taken: Set<string>): string {
  const base =
    name
      .replace(/[^\p{L}\p{N}_-]+/gu, '-')
      .replace(/^-+|-+$/g, '')
      .toLowerCase() || 'project';
  let alias = base;
  let suffix = 2;
  while (taken.has(alias)) {
    alias = `${base}-${suffix}`;
    suffix += 1;
  }
  return alias;
}

interface RemoteForm {
  enabled: boolean;
  appId: string;
  allowedOpenIds: string;
  projects: RemoteProjectView[];
  defaultProject: string | null;
  askUserMinutes: string;
  permissionMinutes: string;
  progressSeconds: string;
  allowSessionScope: boolean;
  groupMode: 'topic' | 'off';
  sessionSyncChatId: string;
  streamMode: 'off' | 'summary';
  allowBroadScope: boolean;
  deliverMedia: boolean;
}

function formFromView(view: RemoteSettingsView): RemoteForm {
  return {
    enabled: view.enabled,
    appId: view.appId,
    allowedOpenIds: view.allowedOpenIds.join('\n'),
    projects: view.projects.map((p) => ({ ...p })),
    defaultProject: view.defaultProject,
    askUserMinutes: String(Math.round(view.askUserTimeoutMs / 60_000)),
    permissionMinutes: String(Math.round(view.permissionTimeoutMs / 60_000)),
    progressSeconds: String(Math.round(view.progressUpdateMs / 1_000)),
    allowSessionScope: view.allowSessionScope,
    groupMode: view.groupMode,
    sessionSyncChatId: view.sessionSyncChatId,
    streamMode: view.streamMode,
    allowBroadScope: view.allowBroadScope,
    deliverMedia: view.deliverMedia,
  };
}

export interface RemoteSettingsPanelProps {
  visible: boolean;
}

export function RemoteSettingsPanel({ visible }: RemoteSettingsPanelProps): ReactNode | null {
  const api: ShanhaiApi | null = createWindowBridge();

  const [view, setView] = useState<RemoteSettingsView | null>(null);
  const [status, setStatus] = useState<RemoteStatusView | null>(null);
  // 桌面端「新建会话」可选的项目（workspaces.json 注册表）
  const [workspaceProjects, setWorkspaceProjects] = useState<WorkspaceProjectView[]>([]);
  const [form, setForm] = useState<RemoteForm | null>(null);
  const [secret, setSecret] = useState('');
  const [showSecret, setShowSecret] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  // 首次配置时把桌面端全部可用项目预填进来（仅执行一次；已有配置时尊重用户选择）
  const autoPrefilledRef = useRef(false);

  const refresh = useCallback(async (): Promise<void> => {
    if (!api) return;
    setBusy(true);
    setError(null);
    try {
      const env = await api.invoke(CH_GET, {}, rid('remote-get'));
      if (!env.ok) {
        setError(env.error?.userMessage ?? '读取飞书配置失败');
        return;
      }
      const next = env.result as RemoteSettingsView;
      setView(next);
      setForm(formFromView(next));
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api]);

  const refreshStatus = useCallback(async (): Promise<void> => {
    if (!api) return;
    try {
      const env = await api.invoke(CH_STATUS, {}, rid('remote-status'));
      if (env.ok) setStatus(env.result as RemoteStatusView);
    } catch {
      // 状态刷新失败不打扰用户
    }
  }, [api]);

  const refreshWorkspaces = useCallback(async (): Promise<void> => {
    if (!api) return;
    try {
      const env = await api.invoke(CH_WORKSPACES, {}, rid('remote-workspaces'));
      if (env.ok) {
        const result = env.result as WorkspaceListResult;
        setWorkspaceProjects(result.projects ?? []);
      }
    } catch {
      // 项目列表读取失败不打断配置读取
    }
  }, [api]);

  useEffect(() => {
    if (!visible) return;
    void refresh();
    void refreshStatus();
    void refreshWorkspaces();
  }, [visible, refresh, refreshStatus, refreshWorkspaces]);

  // 首次配置（或配置里还没有项目）时，把桌面端「新建会话」可选的可用项目全部预填，
  //   让「能选到的项目」默认都能在飞书看到；用户可自行移出。
  useEffect(() => {
    if (autoPrefilledRef.current) return;
    if (form === null || view === null || workspaceProjects.length === 0) return;
    autoPrefilledRef.current = true;
    if (view.exists && view.projects.length > 0) return;
    const usable = workspaceProjects.filter((wp) => !wp.missing);
    if (usable.length === 0) return;
    setForm((prev) => {
      if (prev === null || prev.projects.length > 0) return prev;
      const taken = new Set<string>();
      const projects = usable.map((wp) => {
        const alias = deriveAlias(wp.name, taken);
        taken.add(alias);
        return { alias, label: wp.name, workspaceRoot: wp.root };
      });
      return { ...prev, projects, defaultProject: projects[0]?.alias ?? null };
    });
  }, [form, view, workspaceProjects]);

  const patch = useCallback((next: Partial<RemoteForm>): void => {
    setForm((prev) => (prev === null ? prev : { ...prev, ...next }));
    setNotice(null);
  }, []);

  const onSave = useCallback(async (): Promise<void> => {
    if (!api || form === null) return;

    if (form.enabled && form.projects.length === 0) {
      setNotice(null);
      setError('启用飞书远程前至少需要加入一个项目：在上方「可选项目」里点「+ 加入飞书」');
      return;
    }

    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const env = await api.invoke(
        CH_SET,
        {
          enabled: form.enabled,
          appId: form.appId.trim(),
          ...(secret.trim().length > 0 ? { appSecret: secret.trim() } : {}),
          allowedOpenIds: form.allowedOpenIds
            .split('\n')
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
          projects: form.projects,
          defaultProject: form.defaultProject ?? form.projects[0]?.alias ?? null,
          askUserTimeoutMs: Number(form.askUserMinutes) * 60_000,
          permissionTimeoutMs: Number(form.permissionMinutes) * 60_000,
          progressUpdateMs: Number(form.progressSeconds) * 1_000,
          allowSessionScope: form.allowSessionScope,
          groupMode: form.groupMode,
          sessionSyncChatId: form.sessionSyncChatId.trim(),
          streamMode: form.streamMode,
          allowBroadScope: form.allowBroadScope,
          deliverMedia: form.deliverMedia,
        },
        rid('remote-set'),
      );
      if (!env.ok) {
        setError(env.error?.userMessage ?? '保存失败');
        return;
      }
      const result = env.result as RemoteSettingsSaveResult;
      setView(result.settings);
      setForm(formFromView(result.settings));
      setStatus(result.status);
      setSecret('');
      if (result.restarted) {
        setNotice('已保存并重启飞书远程桥');
      } else if (!result.settings.enabled) {
        setNotice('已保存，飞书远程已停用');
      } else {
        setNotice(`已保存，但远程桥未启动：${result.error ?? '配置不完整'}`);
      }
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api, form, secret]);

  const onRestart = useCallback(async (): Promise<void> => {
    if (!api) return;
    setBusy(true);
    setError(null);
    setNotice(null);
    try {
      const env = await api.invoke(CH_RESTART, {}, rid('remote-restart'));
      if (!env.ok) {
        setError(env.error?.userMessage ?? '重启失败');
        return;
      }
      const result = env.result as RemoteSettingsSaveResult;
      setView(result.settings);
      setStatus(result.status);
      setNotice(result.restarted ? '飞书远程桥已重启' : `未启动：${result.error ?? '配置不完整'}`);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  }, [api]);

  // §remote-settings：项目来源 = 桌面端「新建会话」可选的项目（workspaces.json），
  //   加入后自动派生一个可改的飞书别名。
  const toggleWorkspaceProject = useCallback((wp: WorkspaceProjectView): void => {
    setNotice(null);
    setError(null);
    setForm((prev) => {
      if (prev === null) return prev;
      const key = pathKey(wp.root);
      const existing = prev.projects.find((p) => pathKey(p.workspaceRoot) === key);
      if (existing) {
        const projects = prev.projects.filter((p) => p.alias !== existing.alias);
        return {
          ...prev,
          projects,
          defaultProject:
            prev.defaultProject === existing.alias
              ? (projects[0]?.alias ?? null)
              : prev.defaultProject,
        };
      }
      const alias = deriveAlias(wp.name, new Set(prev.projects.map((p) => p.alias)));
      return {
        ...prev,
        projects: [...prev.projects, { alias, label: wp.name, workspaceRoot: wp.root }],
        defaultProject: prev.defaultProject ?? alias,
      };
    });
  }, []);

  const setProjectAlias = useCallback((workspaceRoot: string, nextAlias: string): void => {
    setForm((prev) => {
      if (prev === null) return prev;
      const target = prev.projects.find((p) => p.workspaceRoot === workspaceRoot);
      if (!target) return prev;
      const oldAlias = target.alias;
      const alias = nextAlias.trim();
      const projects = prev.projects.map((p) =>
        p.workspaceRoot === workspaceRoot ? { ...p, alias } : p,
      );
      return {
        ...prev,
        projects,
        defaultProject: prev.defaultProject === oldAlias ? alias || null : prev.defaultProject,
      };
    });
  }, []);

  const removeProject = useCallback((alias: string): void => {
    setForm((prev) => {
      if (prev === null) return prev;
      const projects = prev.projects.filter((p) => p.alias !== alias);
      return {
        ...prev,
        projects,
        defaultProject:
          prev.defaultProject === alias ? (projects[0]?.alias ?? null) : prev.defaultProject,
      };
    });
  }, []);

  if (!visible) {
    return <p className="empty">飞书远程设置未启用（需先注入 IPC bridge）</p>;
  }
  if (form === null) {
    return (
      <section className="remote-settings-panel" data-testid="zh-remote-settings">
        <p className="models-settings-empty">{busy ? '读取中…' : '暂无配置'}</p>
        {error ? (
          <p className="models-settings-error" role="alert">
            {error}
          </p>
        ) : null}
      </section>
    );
  }

  const statusLabel =
    status === null ? '未知' : !status.attached ? '未启用' : status.connected ? '已连接' : '未连接';

  return (
    <section className="remote-settings-panel" data-testid="zh-remote-settings">
      <header className="models-settings-head">
        <h3>飞书 · 远程控制</h3>
        <div className="models-settings-head-actions">
          <span
            className="remote-status-badge"
            data-state={status?.connected === true ? 'on' : status?.attached ? 'warn' : 'off'}
            data-testid="zh-remote-status"
          >
            {statusLabel}
            {status?.attached ? ` · 待处理 ${status.pending}` : ''}
          </span>
          <button type="button" onClick={() => void refresh()} disabled={busy}>
            刷新
          </button>
          <button
            type="button"
            data-testid="zh-remote-restart"
            onClick={() => void onRestart()}
            disabled={busy}
          >
            重启桥
          </button>
        </div>
      </header>

      {error ? (
        <p className="models-settings-error" data-testid="zh-remote-error" role="alert">
          {error}
        </p>
      ) : null}
      {notice ? (
        <p className="remote-settings-notice" data-testid="zh-remote-notice">
          {notice}
        </p>
      ) : null}
      {view !== null && !view.exists ? (
        <p className="remote-settings-warn" data-testid="zh-remote-missing">
          未找到配置文件 <code>{view.filePath}</code>
          —— 重装 / 清理时可能被删除，飞书远程因此不会启动（也不会有托盘与关窗隐藏）。 请重新填写
          App ID 与 App Secret 后保存。
        </p>
      ) : view?.issue ? (
        <p className="remote-settings-warn" data-testid="zh-remote-issue">
          当前未能启动：{view.issue}
        </p>
      ) : null}
      {form.enabled && form.sessionSyncChatId.trim().length === 0 ? (
        <p className="remote-settings-warn" data-testid="zh-remote-sync-hint">
          未配置「会话同步群」：桌面端新建的会话只能同步到与第一个允许使用者的单聊（需先在手机上给机器人发过一条消息）。想同步到群：把机器人拉进群，在群里发
          /where 拿到 chat_id 后填到下方。
        </p>
      ) : null}

      <label className="remote-field remote-field--switch">
        <input
          type="checkbox"
          checked={form.enabled}
          onChange={(e) => patch({ enabled: e.currentTarget.checked })}
          data-testid="zh-remote-enabled"
        />
        <span>启用飞书远程（关闭窗口后由托盘常驻，手机可继续处理任务）</span>
      </label>

      <div className="remote-grid">
        <label className="remote-field">
          <span className="remote-label">App ID</span>
          <input
            type="text"
            placeholder="cli_xxxxxxxxxxxx"
            value={form.appId}
            onChange={(e) => patch({ appId: e.currentTarget.value })}
            data-testid="zh-remote-app-id"
          />
        </label>
        <label className="remote-field">
          <span className="remote-label">
            App Secret
            {view?.hasAppSecret ? <em className="remote-hint">已配置，留空保持不变</em> : null}
          </span>
          <div className="remote-secret-row">
            <input
              type={showSecret ? 'text' : 'password'}
              placeholder={view?.hasAppSecret ? '••••••••' : '请输入应用 Secret'}
              value={secret}
              onChange={(e) => setSecret(e.currentTarget.value)}
              data-testid="zh-remote-app-secret"
            />
            <button type="button" onClick={() => setShowSecret((s) => !s)} disabled={busy}>
              {showSecret ? '隐藏' : '显示'}
            </button>
          </div>
          <span className="remote-hint">
            Secret 只加密存放在本机 SecretStore，不会写进 remote.json
          </span>
        </label>
      </div>

      <label className="remote-field">
        <span className="remote-label">允许使用者 open_id（每行一个）</span>
        <textarea
          rows={3}
          placeholder="ou_xxxxxxxxxxxxxxxx"
          value={form.allowedOpenIds}
          onChange={(e) => patch({ allowedOpenIds: e.currentTarget.value })}
          data-testid="zh-remote-allowed"
        />
        <span className="remote-hint">白名单为空时不允许启用（fail-closed）</span>
      </label>

      <div className="remote-projects">
        <div className="remote-projects-head">
          <span>可选项目（与桌面端「新建会话」一致）</span>
          <button type="button" onClick={() => void refreshWorkspaces()} disabled={busy}>
            刷新列表
          </button>
        </div>
        {workspaceProjects.length === 0 ? (
          <p className="models-settings-empty">
            桌面端还没有登记项目：先在主界面「新建会话」里选择或打开一个目录，再回来刷新。
          </p>
        ) : (
          <ul className="remote-projects-list" data-testid="zh-remote-workspace-list">
            {workspaceProjects.map((wp) => {
              const joined = form.projects.some(
                (p) => pathKey(p.workspaceRoot) === pathKey(wp.root),
              );
              return (
                <li
                  key={wp.root}
                  className="remote-project-row"
                  data-default={joined}
                  data-missing={wp.missing}
                >
                  <div className="remote-project-main">
                    <b>{wp.name}</b>
                    {wp.active ? <span className="remote-project-badge">当前</span> : null}
                    {wp.missing ? (
                      <span className="remote-project-badge remote-project-badge--warn">
                        目录不存在
                      </span>
                    ) : null}
                    <span className="remote-project-path">{wp.root}</span>
                  </div>
                  <div className="remote-project-actions">
                    <button
                      type="button"
                      disabled={wp.missing && !joined}
                      onClick={() => toggleWorkspaceProject(wp)}
                      data-testid={`zh-remote-workspace-${wp.name}`}
                    >
                      {joined ? '移出飞书' : '+ 加入飞书'}
                    </button>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="remote-projects">
        <div className="remote-projects-head">
          <span>飞书项目别名（在飞书里用它切换 / 指定）</span>
          <span className="remote-hint">默认项目：{form.defaultProject ?? '未设置'}</span>
        </div>
        {form.projects.length === 0 ? (
          <p className="models-settings-empty">还没有加入任何项目。</p>
        ) : (
          <ul className="remote-projects-list" data-testid="zh-remote-project-list">
            {form.projects.map((p) => (
              <li
                key={p.workspaceRoot}
                className="remote-project-row"
                data-default={form.defaultProject === p.alias}
              >
                <div className="remote-project-main">
                  <input
                    className="remote-alias-input"
                    type="text"
                    value={p.alias}
                    placeholder="别名"
                    onChange={(e) => setProjectAlias(p.workspaceRoot, e.currentTarget.value)}
                    data-testid={`zh-remote-alias-${p.workspaceRoot}`}
                  />
                  <span className="remote-project-path">{p.workspaceRoot}</span>
                </div>
                <div className="remote-project-actions">
                  <button
                    type="button"
                    disabled={form.defaultProject === p.alias}
                    onClick={() => patch({ defaultProject: p.alias })}
                  >
                    {form.defaultProject === p.alias ? '默认' : '设为默认'}
                  </button>
                  <button type="button" onClick={() => removeProject(p.alias)}>
                    移除
                  </button>
                </div>
              </li>
            ))}
          </ul>
        )}
      </div>

      <div className="remote-grid remote-grid--timeouts">
        <label className="remote-field">
          <span className="remote-label">ask_user 超时（分钟）</span>
          <input
            type="number"
            min={5}
            value={form.askUserMinutes}
            onChange={(e) => patch({ askUserMinutes: e.currentTarget.value })}
          />
        </label>
        <label className="remote-field">
          <span className="remote-label">权限审批超时（分钟）</span>
          <input
            type="number"
            min={1}
            value={form.permissionMinutes}
            onChange={(e) => patch({ permissionMinutes: e.currentTarget.value })}
          />
        </label>
        <label className="remote-field">
          <span className="remote-label">进度更新间隔（秒）</span>
          <input
            type="number"
            min={1}
            value={form.progressSeconds}
            onChange={(e) => patch({ progressSeconds: e.currentTarget.value })}
          />
        </label>
        <label className="remote-field">
          <span className="remote-label">群聊模式</span>
          <select
            value={form.groupMode}
            onChange={(e) => patch({ groupMode: e.currentTarget.value as 'topic' | 'off' })}
          >
            {CHAT_TAB_LABELS.map((t) => (
              <option key={t.value} value={t.value}>
                {t.label}
              </option>
            ))}
          </select>
        </label>
      </div>

      <div className="remote-grid">
        <label className="remote-field">
          <span className="remote-label">会话同步群 chat_id</span>
          <input
            type="text"
            placeholder="oc_xxxxxxxxxxxxxxxx（留空 = 不自动同步）"
            value={form.sessionSyncChatId}
            onChange={(e) => patch({ sessionSyncChatId: e.currentTarget.value })}
            data-testid="zh-remote-sync-chat"
          />
          <span className="remote-hint">
            桌面端新建会话时，自动在该群建话题并同步进度；在话题里回复即可续聊
          </span>
        </label>
        <label className="remote-field">
          <span className="remote-label">进度展示</span>
          <select
            value={form.streamMode}
            onChange={(e) => patch({ streamMode: e.currentTarget.value as 'off' | 'summary' })}
          >
            <option value="summary">阶段摘要 + 最新生成内容（推荐）</option>
            <option value="off">仅里程碑（不展示生成内容）</option>
          </select>
        </label>
      </div>

      <label className="remote-field remote-field--switch">
        <input
          type="checkbox"
          checked={form.allowSessionScope}
          onChange={(e) => patch({ allowSessionScope: e.currentTarget.checked })}
        />
        <span>允许在卡片上选择「本会话内都允许」（allow_session）</span>
      </label>

      <label className="remote-field remote-field--switch">
        <input
          type="checkbox"
          checked={form.allowBroadScope}
          onChange={(e) => patch({ allowBroadScope: e.currentTarget.checked })}
        />
        <span>允许在卡片上选择「本次运行 / 本项目 / 全局允许」（范围更大，谨慎开启）</span>
      </label>

      <label className="remote-field remote-field--switch">
        <input
          type="checkbox"
          checked={form.deliverMedia}
          onChange={(e) => patch({ deliverMedia: e.currentTarget.checked })}
          data-testid="zh-remote-deliver-media"
        />
        <span>结果里的图片 / 视频直接发到飞书（关闭则只保留正文与文件）</span>
      </label>

      <p className="remote-hint">
        审批超时与 ask_user 超时需要重启应用后生效；其余配置保存后立即热重启远程桥。配置文件：
        <code>{view?.filePath ?? 'remote.json'}</code>
      </p>

      <div className="remote-actions">
        {error ? (
          <span className="remote-actions-error" role="alert" data-testid="zh-remote-save-error">
            {error}
          </span>
        ) : form.enabled && form.projects.length === 0 ? (
          <span className="remote-actions-hint">启用前需先加入至少一个项目</span>
        ) : null}
        <button
          type="button"
          className="remote-save"
          onClick={() => void onSave()}
          disabled={busy}
          data-testid="zh-remote-save"
        >
          {busy ? '保存中…' : '保存并应用'}
        </button>
      </div>
    </section>
  );
}

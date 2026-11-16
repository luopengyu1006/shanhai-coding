// §remote-settings — 飞书远程设置页的 IPC 契约（主进程直挂，不走 IpcRouter 业务流）。
//
//   安全约束：
//     - app_secret 只写不读：get 只回 hasAppSecret 布尔，绝不回传明文；
//     - 白名单为空时启用 = fail-closed（handler 拒绝保存）。

/** 设置页可见的项目条目。 */
export interface RemoteProjectView {
  alias: string;
  label: string;
  workspaceRoot: string;
}

/** shanhai.remoteSettings.get result */
export interface RemoteSettingsView {
  /** <dataDir>/remote.json 的绝对路径（供 UI 提示） */
  filePath: string;
  /** 配置文件是否存在 */
  exists: boolean;
  enabled: boolean;
  appId: string;
  /** SecretStore 中是否已有 app_secret（不返回明文） */
  hasAppSecret: boolean;
  allowedOpenIds: string[];
  projects: RemoteProjectView[];
  defaultProject: string | null;
  askUserTimeoutMs: number;
  permissionTimeoutMs: number;
  progressUpdateMs: number;
  allowSessionScope: boolean;
  groupMode: 'topic' | 'off';
  /** 桌面端新建会话自动同步话题的飞书群 chat_id（空串 = 不同步） */
  sessionSyncChatId: string;
  /** 进度卡流式预览：off = 只推里程碑；summary = 附带最近生成内容 */
  streamMode: 'off' | 'summary';
  /** 审批卡是否提供「本项目允许 / 全局允许」 */
  allowBroadScope: boolean;
  /** run 结果里的图片 / 视频是否作为飞书媒体消息下发 */
  deliverMedia: boolean;
  /** 当前配置为何未能启动远程桥（null = 配置完整且已启用） */
  issue: string | null;
}

/** shanhai.remoteSettings.set params */
export interface RemoteSettingsSaveParams {
  enabled: boolean;
  appId: string;
  /** 非空 = 更新密钥；null = 清除；省略 / 空串 = 保留原值。 */
  appSecret?: string | null;
  allowedOpenIds: string[];
  projects: RemoteProjectView[];
  defaultProject: string | null;
  askUserTimeoutMs: number;
  permissionTimeoutMs: number;
  progressUpdateMs: number;
  allowSessionScope: boolean;
  groupMode: 'topic' | 'off';
  sessionSyncChatId: string;
  streamMode: 'off' | 'summary';
  allowBroadScope: boolean;
  deliverMedia: boolean;
}

/** shanhai.remoteSettings.status result */
export interface RemoteStatusView {
  /** 远程桥是否已装配（配置未启用 / 启动失败时为 false） */
  attached: boolean;
  running: boolean;
  connected: boolean;
  lastError: string | null;
  allowedUsers: number;
  projects: number;
  boundSessions: number;
  pending: number;
  /**
   * 「配置已启用但桥未装配」的原因；已装配或配置未启用时为 null。
   *   用于主窗口常驻提示 —— 配置文件丢失 / 密钥缺失不能只写进 remote.log。
   */
  issue: string | null;
}

/** shanhai.remoteSettings.set / restart result */
export interface RemoteSettingsSaveResult {
  settings: RemoteSettingsView;
  status: RemoteStatusView;
  /** 保存后是否已成功热重启远程桥 */
  restarted: boolean;
  /** restarted=false 时的原因 */
  error: string | null;
}

// SPEC §11.7 Electron 安全基线（强制）
//   - nodeIntegration: false
//   - contextIsolation: true
//   - sandbox: true（renderer）
//   - webSecurity: true
//   - setWindowOpenHandler: deny
//   - will-navigate: 阻止非白名单导航
//   - CSP: default-src 'self'; ...
//   - 单实例锁: app.requestSingleInstanceLock
//   - 协议处理：严格校验来源

export interface WebPreferences {
  nodeIntegration: false;
  contextIsolation: true;
  sandbox: true;
  webSecurity: true;
  preload?: string;
}

export const SECURITY_PRESET_WEB_PREFERENCES: WebPreferences = {
  nodeIntegration: false,
  contextIsolation: true,
  sandbox: true,
  webSecurity: true,
};

export const CONTENT_SECURITY_POLICY =
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data: blob: shanhai-resource:; " +
  "media-src 'self' data: blob: shanhai-resource:; " +
  "frame-src 'self' shanhai-resource:; " +
  "connect-src 'self' ipc: http://ipc.localhost";

export const DEFAULT_ALLOWED_EXTERNAL_DOMAINS = [
  'https://docs.npmjs.com',
  'https://github.com',
  'https://*.anthropic.com',
  'https://*.openai.com',
];

export interface ExternalUrlCheckInput {
  url: string;
  allowedDomains?: readonly string[];
}

export function isAllowedExternalUrl(input: ExternalUrlCheckInput): boolean {
  const allowed = input.allowedDomains ?? DEFAULT_ALLOWED_EXTERNAL_DOMAINS;
  let u: URL;
  try {
    u = new URL(input.url);
  } catch {
    return false;
  }
  if (u.protocol !== 'https:') return false;
  return allowed.some((pattern) => matchDomain(pattern, u.host, u.protocol));
}

// 白名单条目允许写成 origin（`https://github.com`）、通配 origin（`https://*.openai.com`）或裸主机名，
// 而 URL.host 不含协议，故必须先归一化为主机模式再比较；否则任何条目都匹配不上（外链全部被拒）。
function matchDomain(pattern: string, host: string, protocol: string): boolean {
  const normalized = normalizeDomainPattern(pattern);
  if (normalized === null) return false;
  // 条目自带协议时要求协议一致（§11.7：外链只放行 https:）
  if (normalized.protocol !== null && normalized.protocol !== protocol) return false;
  const hostPattern = normalized.host;
  if (hostPattern === host) return true;
  if (hostPattern.startsWith('*.')) {
    const suffix = hostPattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return false;
}

function normalizeDomainPattern(pattern: string): { protocol: string | null; host: string } | null {
  const trimmed = pattern.trim().toLowerCase();
  if (trimmed.length === 0) return null;
  const schemeSep = trimmed.indexOf('://');
  if (schemeSep < 0) {
    const bareHost = stripPathAndQuery(trimmed);
    return bareHost.length === 0 ? null : { protocol: null, host: bareHost };
  }
  const protocol = trimmed.slice(0, schemeSep + 1);
  const host = stripPathAndQuery(trimmed.slice(schemeSep + 3));
  return host.length === 0 ? null : { protocol, host };
}

function stripPathAndQuery(value: string): string {
  const cut = value.search(/[/?#]/);
  return cut < 0 ? value : value.slice(0, cut);
}

export interface NavigationCheckInput {
  url: string;
  rendererOrigin: string;
}

export function shouldAllowNavigation(input: NavigationCheckInput): boolean {
  try {
    const target = new URL(input.url);
    const origin = new URL(input.rendererOrigin);
    return target.origin === origin.origin;
  } catch {
    return false;
  }
}

export interface MainSecurityChecks {
  singleInstanceLockOk: boolean;
  secureWebPreferences: WebPreferences;
  csp: string;
}

export function runPreStartupChecks(platform: string): { ok: boolean; issues: string[] } {
  const issues: string[] = [];
  if (platform !== 'win32' && platform !== 'darwin' && platform !== 'linux') {
    issues.push(`unsupported platform: ${platform}`);
  }
  return { ok: issues.length === 0, issues };
}

export interface UtilityProcessSpec {
  serviceName: string;
  scriptPath: string;
  serviceWorkerPath?: string;
}

export interface UtilityProcessLaunchOptions {
  serviceName: string;
  allowLoadingUnsignedLibraries?: boolean;
  respondToAuthRequestsFromMainProcess?: boolean;
  /** 防止 utilityProcess 加载 Node 集成之外的任意 native module */
  args?: readonly string[];
}

export const UTILITY_PROCESS_DEFAULT_OPTIONS: Omit<UtilityProcessLaunchOptions, 'serviceName'> = {
  allowLoadingUnsignedLibraries: false,
  respondToAuthRequestsFromMainProcess: false,
};

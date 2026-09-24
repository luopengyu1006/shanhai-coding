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
  "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; connect-src 'self' ipc: http://ipc.localhost";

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
  return allowed.some((pattern) => matchDomain(pattern, u.host));
}

function matchDomain(pattern: string, host: string): boolean {
  if (pattern === host) return true;
  if (pattern.startsWith('*.')) {
    const suffix = pattern.slice(2);
    return host === suffix || host.endsWith(`.${suffix}`);
  }
  return false;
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

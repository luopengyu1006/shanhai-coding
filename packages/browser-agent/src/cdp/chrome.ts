import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { join } from 'node:path';
import { BrowserAgentError } from '../util/errors.ts';
import type { Logger } from '../util/logger.ts';

export interface ChromeEndpoint {
  wsUrl: string;
  httpBase: string;
  port: number;
  pid: number | null;
  launched: boolean;
  userDataDir: string;
  child: ChildProcess | null;
}

export interface LaunchChromeOptions {
  executablePath: string | null;
  userDataDir: string;
  headless: boolean;
  viewport: { width: number; height: number };
  extraArgs: string[];
  launchTimeoutMs: number;
  logger: Logger;
}

interface JsonVersion {
  webSocketDebuggerUrl?: string;
  Browser?: string;
  'User-Agent'?: string;
}

const CHROME_CANDIDATES: Record<string, string[]> = {
  win32: [
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
  ],
  darwin: [
    '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    '/Applications/Chromium.app/Contents/MacOS/Chromium',
    '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
  ],
  linux: [
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
    '/usr/bin/chromium',
    '/usr/bin/chromium-browser',
    '/usr/bin/microsoft-edge',
  ],
};

export function findChromeExecutable(configuredPath: string | null): string {
  if (configuredPath !== null) {
    if (!existsSync(configuredPath)) {
      throw new BrowserAgentError('BROWSER_NOT_FOUND', `配置的浏览器路径不存在：${configuredPath}`);
    }
    return configuredPath;
  }

  const envPath = process.env['CODEL_BROWSER_PATH'];
  if (envPath !== undefined && envPath.length > 0 && existsSync(envPath)) return envPath;

  for (const candidate of CHROME_CANDIDATES[process.platform] ?? []) {
    if (existsSync(candidate)) return candidate;
  }

  const command = process.platform === 'win32' ? 'where.exe' : 'which';
  const targets =
    process.platform === 'win32'
      ? ['chrome.exe', 'msedge.exe']
      : ['google-chrome', 'google-chrome-stable', 'chromium', 'chromium-browser'];
  for (const target of targets) {
    try {
      const output = execFileSync(command, [target], {
        encoding: 'utf8',
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'ignore'],
      }).trim();
      const first = output.split(/\r?\n/u)[0]?.trim();
      if (first !== undefined && first.length > 0 && existsSync(first)) return first;
    } catch {
      // 继续尝试下一个候选。
    }
  }

  throw new BrowserAgentError(
    'BROWSER_NOT_FOUND',
    '未找到 Chrome/Chromium/Edge，请通过 CODEL_BROWSER_PATH 或 browser.browserPath 指定可执行文件',
  );
}

export async function launchChrome(options: LaunchChromeOptions): Promise<ChromeEndpoint> {
  try {
    return await launchChromeOnce(options);
  } catch (error) {
    // 2026-11-18（实测 code=21）：上次异常退出的 Chrome 仍占着 profile 锁
    //   （RESULT_CODE_PROFILE_IN_USE），新实例直接退出。此时 DevToolsActivePort 已被
    //   launchChromeOnce 清理，attach 也无从下手 —— 清理本 profile 的残留 Chrome 后重试一次。
    if (!isProfileInUseError(error)) throw error;
    options.logger.warn('chrome profile in use; terminating leftover chrome and retrying');
    await killChromeByProfileDir(options.userDataDir);
    await sleep(300);
    return await launchChromeOnce(options);
  }
}

function isProfileInUseError(error: unknown): boolean {
  return (
    error instanceof BrowserAgentError &&
    error.code === 'BROWSER_NOT_FOUND' &&
    /exited \(code=21\b/u.test(error.message)
  );
}

/**
 * 终止使用指定 profile 的残留 Chrome（仅限本应用的专用 profile，不会碰用户日常浏览器）。
 *   Windows: PowerShell + Get-CimInstance 按命令行匹配；POSIX: pkill -f。失败静默。
 */
async function killChromeByProfileDir(userDataDir: string): Promise<void> {
  await new Promise<void>((resolve) => {
    try {
      if (process.platform === 'win32') {
        const pattern = userDataDir.replace(/'/gu, "''");
        const script =
          `$p = Get-CimInstance Win32_Process -Filter "Name = 'chrome.exe'" | ` +
          `Where-Object { $_.CommandLine -like '*${pattern}*' }; ` +
          `if ($p) { $p | ForEach-Object { Stop-Process -Id $_.ProcessId -Force -ErrorAction SilentlyContinue } }`;
        execFile(
          'powershell.exe',
          ['-NoProfile', '-NonInteractive', '-Command', script],
          { windowsHide: true },
          () => resolve(),
        );
        return;
      }
      execFile('pkill', ['-f', `--user-data-dir=${userDataDir}`], () => resolve());
    } catch {
      resolve();
    }
  });
}

async function launchChromeOnce(options: LaunchChromeOptions): Promise<ChromeEndpoint> {
  const { logger } = options;
  await mkdir(options.userDataDir, { recursive: true });
  const activePortFile = join(options.userDataDir, 'DevToolsActivePort');
  // 上一次异常退出可能残留端口文件；先清掉，避免读到旧端口。
  await rm(activePortFile, { force: true });

  const args = [
    '--remote-debugging-port=0',
    `--user-data-dir=${options.userDataDir}`,
    `--window-size=${options.viewport.width},${options.viewport.height}`,
    '--remote-allow-origins=*',
    '--no-first-run',
    '--no-default-browser-check',
    '--disable-background-networking',
    '--disable-component-update',
    '--disable-default-apps',
    '--disable-sync',
    '--disable-extensions',
    '--metrics-recording-only',
    '--mute-audio',
    ...(options.headless ? ['--headless=new', '--hide-scrollbars'] : []),
    ...(process.platform === 'linux' ? ['--disable-dev-shm-usage'] : []),
    ...options.extraArgs,
    'about:blank',
  ];

  logger.debug('launching chrome', {
    executable: options.executablePath,
    headless: options.headless,
  });
  const child = spawn(options.executablePath ?? findChromeExecutable(null), args, {
    stdio: ['ignore', 'ignore', 'pipe'],
    windowsHide: true,
  });

  let stderr = '';
  child.stderr?.on('data', (chunk: Buffer) => {
    stderr = `${stderr}${chunk.toString('utf8')}`.slice(-8_000);
  });

  let exitReason: string | null = null;
  child.once('exit', (code, signal) => {
    exitReason = `chrome exited (code=${code ?? 'null'}, signal=${signal ?? 'null'})`;
  });

  const deadline = Date.now() + options.launchTimeoutMs;
  let devtoolsPort: number | null = null;
  while (Date.now() < deadline) {
    if (exitReason !== null) {
      const hint = /code=21\b/u.test(exitReason)
        ? '（profile 被其他 Chrome 实例占用：可能是上次异常退出残留的浏览器进程）'
        : '';
      throw new BrowserAgentError(
        'BROWSER_NOT_FOUND',
        `Chrome 启动失败：${exitReason}${hint}${stderr.length > 0 ? `\n${stderr}` : ''}`,
      );
    }
    if (existsSync(activePortFile)) {
      const port = await readActivePort(activePortFile);
      if (port !== null) {
        devtoolsPort = port;
        break;
      }
    }
    await sleep(100);
  }

  if (devtoolsPort === null) {
    await terminateChrome({
      wsUrl: '',
      httpBase: '',
      port: 0,
      pid: child.pid ?? null,
      launched: true,
      userDataDir: options.userDataDir,
      child,
    });
    throw new BrowserAgentError(
      'BROWSER_NOT_FOUND',
      `Chrome 未在 ${options.launchTimeoutMs}ms 内暴露 CDP 端口${stderr.length > 0 ? `\n${stderr}` : ''}`,
    );
  }

  const httpBase = `http://127.0.0.1:${devtoolsPort}`;
  const version = await fetchJsonVersion(httpBase, options.launchTimeoutMs);
  if (version.webSocketDebuggerUrl === undefined) {
    throw new BrowserAgentError(
      'CDP_CONNECT_FAILED',
      `Chrome 调试端点缺少 webSocketDebuggerUrl：${httpBase}`,
    );
  }

  logger.debug('chrome ready', { port: devtoolsPort, browser: version.Browser ?? 'unknown' });
  return {
    wsUrl: version.webSocketDebuggerUrl,
    httpBase,
    port: devtoolsPort,
    pid: child.pid ?? null,
    launched: true,
    userDataDir: options.userDataDir,
    child,
  };
}

export async function attachChrome(endpoint: string, timeoutMs = 10_000): Promise<ChromeEndpoint> {
  const trimmed = endpoint.trim();
  if (trimmed.length === 0) {
    throw new BrowserAgentError('CDP_CONNECT_FAILED', 'cdpEndpoint 为空');
  }

  if (trimmed.startsWith('ws://') || trimmed.startsWith('wss://')) {
    if (trimmed.includes('/devtools/browser/')) {
      const parsed = new URL(trimmed);
      const port =
        parsed.port.length > 0 ? Number(parsed.port) : parsed.protocol === 'wss:' ? 443 : 80;
      return {
        wsUrl: trimmed,
        httpBase: `${parsed.protocol === 'wss:' ? 'https' : 'http'}://${parsed.hostname}:${port}`,
        port,
        pid: null,
        launched: false,
        userDataDir: '',
        child: null,
      };
    }
    return attachChrome(`http://${new URL(trimmed).host}`, timeoutMs);
  }

  const httpBase =
    trimmed.startsWith('http://') || trimmed.startsWith('https://')
      ? trimmed.replace(/\/+$/u, '')
      : `http://${trimmed.replace(/\/+$/u, '')}`;
  const version = await fetchJsonVersion(httpBase, timeoutMs);
  if (version.webSocketDebuggerUrl === undefined) {
    throw new BrowserAgentError(
      'CDP_CONNECT_FAILED',
      `调试端点缺少 webSocketDebuggerUrl：${httpBase}（禁止连接裸 devtools/browser endpoint）`,
    );
  }
  const parsed = new URL(httpBase);
  const port =
    parsed.port.length > 0 ? Number(parsed.port) : parsed.protocol === 'https:' ? 443 : 80;
  return {
    wsUrl: version.webSocketDebuggerUrl,
    httpBase,
    port,
    pid: null,
    launched: false,
    userDataDir: '',
    child: null,
  };
}

export async function terminateChrome(endpoint: ChromeEndpoint): Promise<void> {
  if (!endpoint.launched || endpoint.pid === null) return;
  const pid = endpoint.pid;

  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], { windowsHide: true }, () =>
        resolve(),
      );
    });
    return;
  }

  try {
    process.kill(-pid, 'SIGTERM');
  } catch {
    try {
      process.kill(pid, 'SIGTERM');
    } catch {
      return;
    }
  }
  await sleep(1_500);
  try {
    process.kill(-pid, 'SIGKILL');
  } catch {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // already gone
    }
  }
}

export async function fetchJsonVersion(httpBase: string, timeoutMs = 10_000): Promise<JsonVersion> {
  const url = `${httpBase.replace(/\/+$/u, '')}/json/version`;
  let response: Response;
  try {
    response = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (error) {
    throw new BrowserAgentError(
      'CDP_CONNECT_FAILED',
      `无法访问 ${url}：${(error as Error).message}`,
      {
        cause: error,
      },
    );
  }
  if (!response.ok) {
    throw new BrowserAgentError('CDP_CONNECT_FAILED', `${url} 返回 HTTP ${response.status}`);
  }
  return (await response.json()) as JsonVersion;
}

async function readActivePort(path: string): Promise<number | null> {
  try {
    const content = await readFile(path, 'utf8');
    const firstLine = content.split(/\r?\n/u)[0]?.trim() ?? '';
    const port = Number(firstLine);
    return Number.isInteger(port) && port > 0 ? port : null;
  } catch {
    return null;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

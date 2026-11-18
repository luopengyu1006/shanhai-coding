import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import type { LogLevel } from './util/logger.ts';

export type BrowserMode = 'managed' | 'attach';
export type ClickStrategy = 'coordinate-first' | 'dom-first';
export type DialogPolicy = 'dismiss' | 'accept';

export interface BrowserAgentConfig {
  browser: {
    mode: BrowserMode;
    browserPath: string | null;
    headless: boolean;
    cdpEndpoint: string | null;
    profileDir: string;
    crawlProfileDir: string;
    viewport: { width: number; height: number };
    launchTimeoutMs: number;
    extraArgs: string[];
    /** 空闲 N 毫秒后自动关闭受管浏览器（释放内存；0 = 不自动关闭）。 */
    idleShutdownMs: number;
    /** 只保留主页面 tab：每次工具调用前关闭站点弹窗/脚本留下的多余 page target。 */
    singleTab: boolean;
  };
  perception: {
    quietMs: number;
    maxWaitMs: number;
    maxActiveAnimations: number;
    maxNameLength: number;
    maxNodes: number;
    actionability: {
      checkPointerEvents: boolean;
      checkOcclusion: boolean;
      checkDisabled: boolean;
      checkViewport: boolean;
    };
  };
  execution: {
    actionTimeoutMs: number;
    navigationTimeoutMs: number;
    clickStrategy: ClickStrategy;
    maxProgramSteps: number;
    /** 动作后额外等待，避免刚触发导航/请求就探查。 */
    postActionDelayMs: number;
  };
  crawling: {
    maxDepth: number;
    maxStates: number;
    maxActions: number;
    excludeDestructive: boolean;
    executeSafeOps: boolean;
  };
  memory: {
    dir: string;
    keepVersions: number;
    maxStates: number;
  };
  loopGuard: {
    repeatActionWarn: number;
    repeatActionAbort: number;
    stallSnapshotCount: number;
    programStepStuck: number;
  };
  security: {
    allowLocalhost: boolean;
    allowPrivateIP: boolean;
    allowFileUrls: boolean;
    allowDownloads: boolean;
    allowedUploadDirs: string[];
    dialogPolicy: DialogPolicy;
  };
  vault: {
    dir: string;
    serviceName: string;
    /** Linux 无 secret-tool 时是否允许退化到 0600 明文文件；默认关闭，改为拒绝写入。 */
    allowPlaintextFallback: boolean;
  };
  /**
   * ADR-0091 视觉链路：截图产出与上限。
   *   - 缩放策略 = CDP clip 钳制（crop 不 resize，零依赖纪律）；
   *   - 截图是新增泄漏面：redactor 无法扫描图片，开附件门控前自行确认目标页面敏感度。
   */
  vision: {
    /** 截图落盘目录（browser_screenshot / 失败自截图共用）。 */
    artifactsDir: string;
    /** jpeg 质量（1-100）。 */
    jpegQuality: number;
    /** 单图最大宽/高（px）——clip 钳制上限。 */
    maxWidth: number;
    maxHeight: number;
    /** 单图 base64 字节上限；超限返回 path-only + hint（数据仍落盘）。 */
    maxImageBytes: number;
    /** 单条工具结果最多携带图片数；超出仅落盘并提示路径。 */
    maxImagesPerResult: number;
    /** 可恢复失败时是否自动附截图（修复链路输入）。 */
    onFailure: boolean;
    /** 每任务键失败截图上限（成本闸门，超出后不再附图）。 */
    maxFailureShotsPerTask: number;
  };
  logging: {
    level: LogLevel;
  };
}

export interface LoadedConfig {
  config: BrowserAgentConfig;
  warnings: string[];
  sourcePath: string;
}

export interface LoadConfigOptions {
  homeDir?: string;
  env?: NodeJS.ProcessEnv;
  filePath?: string;
}

export function defaultConfig(homeDir = homedir()): BrowserAgentConfig {
  const codel = join(homeDir, '.codel');
  return {
    browser: {
      mode: 'managed',
      browserPath: null,
      // 2026-11-17：默认静默执行（无窗口）——浏览器只通过右栏预览面板可见（ADR-0092 投屏）。
      //   需要人工介入（扫码/短信验证/肉眼排查）时用 CODEL_BROWSER_HEADLESS=0 或
      //   ~/.codel/browser.json 里 {"browser":{"headless":false}} 临时切回可见窗口。
      headless: true,
      cdpEndpoint: null,
      profileDir: join(codel, 'browser-profile'),
      crawlProfileDir: join(codel, 'browser-profile-crawl'),
      viewport: { width: 1280, height: 800 },
      launchTimeoutMs: 20_000,
      extraArgs: [],
      // 2026-11-18：用户反馈「一个 tab 开着不影响性能」→ 默认不自动关闭浏览器；
      //   需要内存回收时设 idleShutdownMs > 0（如 600000 = 空闲 10 分钟关闭）。
      //   多 tab 只会白占内存（Agent 无法切 tab，预览也只镜像主页面），默认只保留 1 个。
      idleShutdownMs: 0,
      singleTab: true,
    },
    perception: {
      quietMs: 120,
      maxWaitMs: 2_000,
      maxActiveAnimations: 3,
      maxNameLength: 200,
      maxNodes: 200,
      actionability: {
        checkPointerEvents: true,
        checkOcclusion: true,
        checkDisabled: true,
        checkViewport: true,
      },
    },
    execution: {
      actionTimeoutMs: 5_000,
      navigationTimeoutMs: 30_000,
      clickStrategy: 'coordinate-first',
      maxProgramSteps: 40,
      postActionDelayMs: 0,
    },
    crawling: {
      maxDepth: 3,
      maxStates: 30,
      maxActions: 120,
      excludeDestructive: true,
      executeSafeOps: true,
    },
    memory: {
      dir: join(codel, 'browser-memory'),
      keepVersions: 5,
      maxStates: 200,
    },
    loopGuard: {
      repeatActionWarn: 3,
      repeatActionAbort: 5,
      stallSnapshotCount: 2,
      programStepStuck: 3,
    },
    security: {
      allowLocalhost: true,
      allowPrivateIP: true,
      allowFileUrls: false,
      allowDownloads: false,
      allowedUploadDirs: [],
      dialogPolicy: 'dismiss',
    },
    vault: {
      dir: join(codel, 'browser-vault'),
      serviceName: 'codel-browser',
      allowPlaintextFallback: false,
    },
    vision: {
      artifactsDir: join(codel, 'browser-artifacts'),
      jpegQuality: 80,
      maxWidth: 1280,
      maxHeight: 1280,
      maxImageBytes: 1_500_000,
      maxImagesPerResult: 2,
      onFailure: true,
      maxFailureShotsPerTask: 2,
    },
    logging: {
      level: 'info',
    },
  };
}

export function loadConfig(options: LoadConfigOptions = {}): LoadedConfig {
  const homeDir = options.homeDir ?? homedir();
  const env = options.env ?? process.env;
  const sourcePath = options.filePath ?? join(homeDir, '.codel', 'browser.json');
  const base = defaultConfig(homeDir);
  const warnings: string[] = [];

  const raw = readConfigFile(sourcePath, warnings);
  const config = raw === null ? base : mergeConfig(base, raw, warnings);
  applyEnvOverrides(config, env, warnings);
  expandPaths(config, homeDir);
  return { config, warnings, sourcePath };
}

function readConfigFile(path: string, warnings: string[]): Record<string, unknown> | null {
  if (!existsSync(path)) return null;
  try {
    const parsed: unknown = JSON.parse(readFileSync(path, 'utf8'));
    if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
      warnings.push(`config ${path} 不是 JSON 对象，已使用默认配置`);
      return null;
    }
    return parsed as Record<string, unknown>;
  } catch (error) {
    warnings.push(`config ${path} 解析失败：${(error as Error).message}，已使用默认配置`);
    return null;
  }
}

export function mergeConfig(
  base: BrowserAgentConfig,
  raw: Record<string, unknown>,
  warnings: string[],
): BrowserAgentConfig {
  const out: BrowserAgentConfig = structuredClone(base);
  const browser = section(raw, 'browser', warnings);
  if (browser) {
    out.browser.mode = readEnum(
      browser,
      'mode',
      ['managed', 'attach'],
      out.browser.mode,
      'browser.mode',
      warnings,
    );
    out.browser.browserPath = readNullableString(
      browser,
      'browserPath',
      out.browser.browserPath,
      'browser.browserPath',
      warnings,
    );
    out.browser.headless = readBool(
      browser,
      'headless',
      out.browser.headless,
      'browser.headless',
      warnings,
    );
    out.browser.cdpEndpoint = readNullableString(
      browser,
      'cdpEndpoint',
      out.browser.cdpEndpoint,
      'browser.cdpEndpoint',
      warnings,
    );
    out.browser.profileDir = readString(
      browser,
      'profileDir',
      out.browser.profileDir,
      'browser.profileDir',
      warnings,
    );
    out.browser.crawlProfileDir = readString(
      browser,
      'crawlProfileDir',
      out.browser.crawlProfileDir,
      'browser.crawlProfileDir',
      warnings,
    );
    out.browser.launchTimeoutMs = readPositive(
      browser,
      'launchTimeoutMs',
      out.browser.launchTimeoutMs,
      'browser.launchTimeoutMs',
      warnings,
    );
    out.browser.extraArgs = readStringArray(
      browser,
      'extraArgs',
      out.browser.extraArgs,
      'browser.extraArgs',
      warnings,
    );
    out.browser.idleShutdownMs = readNonNegative(
      browser,
      'idleShutdownMs',
      out.browser.idleShutdownMs,
      'browser.idleShutdownMs',
      warnings,
    );
    out.browser.singleTab = readBool(
      browser,
      'singleTab',
      out.browser.singleTab,
      'browser.singleTab',
      warnings,
    );
    const viewport = section(browser, 'viewport', warnings);
    if (viewport) {
      out.browser.viewport.width = readPositive(
        viewport,
        'width',
        out.browser.viewport.width,
        'browser.viewport.width',
        warnings,
      );
      out.browser.viewport.height = readPositive(
        viewport,
        'height',
        out.browser.viewport.height,
        'browser.viewport.height',
        warnings,
      );
    }
  }

  const perception = section(raw, 'perception', warnings);
  if (perception) {
    out.perception.quietMs = readNonNegative(
      perception,
      'quietMs',
      out.perception.quietMs,
      'perception.quietMs',
      warnings,
    );
    out.perception.maxWaitMs = readPositive(
      perception,
      'maxWaitMs',
      out.perception.maxWaitMs,
      'perception.maxWaitMs',
      warnings,
    );
    out.perception.maxActiveAnimations = readNonNegative(
      perception,
      'maxActiveAnimations',
      out.perception.maxActiveAnimations,
      'perception.maxActiveAnimations',
      warnings,
    );
    out.perception.maxNameLength = readPositive(
      perception,
      'maxNameLength',
      out.perception.maxNameLength,
      'perception.maxNameLength',
      warnings,
    );
    out.perception.maxNodes = readPositive(
      perception,
      'maxNodes',
      out.perception.maxNodes,
      'perception.maxNodes',
      warnings,
    );
    const actionability = section(perception, 'actionability', warnings);
    if (actionability) {
      for (const key of [
        'checkPointerEvents',
        'checkOcclusion',
        'checkDisabled',
        'checkViewport',
      ] as const) {
        out.perception.actionability[key] = readBool(
          actionability,
          key,
          out.perception.actionability[key],
          `perception.actionability.${key}`,
          warnings,
        );
      }
    }
  }

  const execution = section(raw, 'execution', warnings);
  if (execution) {
    out.execution.actionTimeoutMs = readPositive(
      execution,
      'actionTimeoutMs',
      out.execution.actionTimeoutMs,
      'execution.actionTimeoutMs',
      warnings,
    );
    out.execution.navigationTimeoutMs = readPositive(
      execution,
      'navigationTimeoutMs',
      out.execution.navigationTimeoutMs,
      'execution.navigationTimeoutMs',
      warnings,
    );
    out.execution.clickStrategy = readEnum(
      execution,
      'clickStrategy',
      ['coordinate-first', 'dom-first'],
      out.execution.clickStrategy,
      'execution.clickStrategy',
      warnings,
    );
    out.execution.maxProgramSteps = readPositive(
      execution,
      'maxProgramSteps',
      out.execution.maxProgramSteps,
      'execution.maxProgramSteps',
      warnings,
    );
    out.execution.postActionDelayMs = readNonNegative(
      execution,
      'postActionDelayMs',
      out.execution.postActionDelayMs,
      'execution.postActionDelayMs',
      warnings,
    );
  }

  const crawling = section(raw, 'crawling', warnings);
  if (crawling) {
    out.crawling.maxDepth = readNonNegative(
      crawling,
      'maxDepth',
      out.crawling.maxDepth,
      'crawling.maxDepth',
      warnings,
    );
    out.crawling.maxStates = readPositive(
      crawling,
      'maxStates',
      out.crawling.maxStates,
      'crawling.maxStates',
      warnings,
    );
    out.crawling.maxActions = readPositive(
      crawling,
      'maxActions',
      out.crawling.maxActions,
      'crawling.maxActions',
      warnings,
    );
    out.crawling.excludeDestructive = readBool(
      crawling,
      'excludeDestructive',
      out.crawling.excludeDestructive,
      'crawling.excludeDestructive',
      warnings,
    );
    out.crawling.executeSafeOps = readBool(
      crawling,
      'executeSafeOps',
      out.crawling.executeSafeOps,
      'crawling.executeSafeOps',
      warnings,
    );
  }

  const memory = section(raw, 'memory', warnings);
  if (memory) {
    out.memory.dir = readString(memory, 'dir', out.memory.dir, 'memory.dir', warnings);
    out.memory.keepVersions = readNonNegative(
      memory,
      'keepVersions',
      out.memory.keepVersions,
      'memory.keepVersions',
      warnings,
    );
    out.memory.maxStates = readPositive(
      memory,
      'maxStates',
      out.memory.maxStates,
      'memory.maxStates',
      warnings,
    );
  }

  const loopGuard = section(raw, 'loopGuard', warnings);
  if (loopGuard) {
    out.loopGuard.repeatActionWarn = readPositive(
      loopGuard,
      'repeatActionWarn',
      out.loopGuard.repeatActionWarn,
      'loopGuard.repeatActionWarn',
      warnings,
    );
    out.loopGuard.repeatActionAbort = readPositive(
      loopGuard,
      'repeatActionAbort',
      out.loopGuard.repeatActionAbort,
      'loopGuard.repeatActionAbort',
      warnings,
    );
    out.loopGuard.stallSnapshotCount = readPositive(
      loopGuard,
      'stallSnapshotCount',
      out.loopGuard.stallSnapshotCount,
      'loopGuard.stallSnapshotCount',
      warnings,
    );
    out.loopGuard.programStepStuck = readPositive(
      loopGuard,
      'programStepStuck',
      out.loopGuard.programStepStuck,
      'loopGuard.programStepStuck',
      warnings,
    );
  }

  const security = section(raw, 'security', warnings);
  if (security) {
    out.security.allowLocalhost = readBool(
      security,
      'allowLocalhost',
      out.security.allowLocalhost,
      'security.allowLocalhost',
      warnings,
    );
    out.security.allowPrivateIP = readBool(
      security,
      'allowPrivateIP',
      out.security.allowPrivateIP,
      'security.allowPrivateIP',
      warnings,
    );
    out.security.allowFileUrls = readBool(
      security,
      'allowFileUrls',
      out.security.allowFileUrls,
      'security.allowFileUrls',
      warnings,
    );
    out.security.allowDownloads = readBool(
      security,
      'allowDownloads',
      out.security.allowDownloads,
      'security.allowDownloads',
      warnings,
    );
    out.security.allowedUploadDirs = readStringArray(
      security,
      'allowedUploadDirs',
      out.security.allowedUploadDirs,
      'security.allowedUploadDirs',
      warnings,
    );
    out.security.dialogPolicy = readEnum(
      security,
      'dialogPolicy',
      ['dismiss', 'accept'],
      out.security.dialogPolicy,
      'security.dialogPolicy',
      warnings,
    );
  }

  const vault = section(raw, 'vault', warnings);
  if (vault) {
    out.vault.dir = readString(vault, 'dir', out.vault.dir, 'vault.dir', warnings);
    out.vault.serviceName = readString(
      vault,
      'serviceName',
      out.vault.serviceName,
      'vault.serviceName',
      warnings,
    );
    out.vault.allowPlaintextFallback = readBool(
      vault,
      'allowPlaintextFallback',
      out.vault.allowPlaintextFallback,
      'vault.allowPlaintextFallback',
      warnings,
    );
  }

  // ADR-0091：vision 段（截图产出与上限）
  const vision = section(raw, 'vision', warnings);
  if (vision) {
    out.vision.artifactsDir = readString(
      vision,
      'artifactsDir',
      out.vision.artifactsDir,
      'vision.artifactsDir',
      warnings,
    );
    out.vision.jpegQuality = readPositive(
      vision,
      'jpegQuality',
      out.vision.jpegQuality,
      'vision.jpegQuality',
      warnings,
    );
    out.vision.maxWidth = readPositive(
      vision,
      'maxWidth',
      out.vision.maxWidth,
      'vision.maxWidth',
      warnings,
    );
    out.vision.maxHeight = readPositive(
      vision,
      'maxHeight',
      out.vision.maxHeight,
      'vision.maxHeight',
      warnings,
    );
    out.vision.maxImageBytes = readPositive(
      vision,
      'maxImageBytes',
      out.vision.maxImageBytes,
      'vision.maxImageBytes',
      warnings,
    );
    out.vision.maxImagesPerResult = readPositive(
      vision,
      'maxImagesPerResult',
      out.vision.maxImagesPerResult,
      'vision.maxImagesPerResult',
      warnings,
    );
    out.vision.onFailure = readBool(
      vision,
      'onFailure',
      out.vision.onFailure,
      'vision.onFailure',
      warnings,
    );
    out.vision.maxFailureShotsPerTask = readPositive(
      vision,
      'maxFailureShotsPerTask',
      out.vision.maxFailureShotsPerTask,
      'vision.maxFailureShotsPerTask',
      warnings,
    );
  }

  const logging = section(raw, 'logging', warnings);
  if (logging) {
    out.logging.level = readEnum(
      logging,
      'level',
      ['debug', 'info', 'warn', 'error'],
      out.logging.level,
      'logging.level',
      warnings,
    );
  }

  return out;
}

function applyEnvOverrides(
  config: BrowserAgentConfig,
  env: NodeJS.ProcessEnv,
  warnings: string[],
): void {
  const get = (name: string): string | undefined => {
    const value = env[`CODEL_BROWSER_${name}`];
    return value === undefined || value.trim().length === 0 ? undefined : value.trim();
  };
  const bool = (name: string, apply: (value: boolean) => void): void => {
    const value = get(name);
    if (value === undefined) return;
    if (value === '1' || value.toLowerCase() === 'true') apply(true);
    else if (value === '0' || value.toLowerCase() === 'false') apply(false);
    else warnings.push(`环境变量 CODEL_BROWSER_${name} 不是布尔值：${value}`);
  };
  const num = (name: string, apply: (value: number) => void, min = 0): void => {
    const value = get(name);
    if (value === undefined) return;
    const parsed = Number(value);
    if (!Number.isFinite(parsed) || parsed < min) {
      warnings.push(`环境变量 CODEL_BROWSER_${name} 不是合法数字：${value}`);
      return;
    }
    apply(parsed);
  };
  const str = (name: string, apply: (value: string) => void): void => {
    const value = get(name);
    if (value !== undefined) apply(value);
  };

  str('MODE', (value) => {
    if (value === 'managed' || value === 'attach') config.browser.mode = value;
    else warnings.push(`CODEL_BROWSER_MODE 只能是 managed/attach：${value}`);
  });
  str('BROWSER_PATH', (value) => {
    config.browser.browserPath = value;
  });
  str('CDP_ENDPOINT', (value) => {
    config.browser.cdpEndpoint = value;
  });
  str('PROFILE_DIR', (value) => {
    config.browser.profileDir = value;
  });
  str('MEMORY_DIR', (value) => {
    config.memory.dir = value;
  });
  str('VAULT_DIR', (value) => {
    config.vault.dir = value;
  });
  str('LOG_LEVEL', (value) => {
    if (value === 'debug' || value === 'info' || value === 'warn' || value === 'error') {
      config.logging.level = value;
    }
  });
  bool('HEADLESS', (value) => {
    config.browser.headless = value;
  });
  bool('SINGLE_TAB', (value) => {
    config.browser.singleTab = value;
  });
  num('IDLE_SHUTDOWN_MS', (value) => {
    config.browser.idleShutdownMs = value;
  });
  bool('ALLOW_LOCALHOST', (value) => {
    config.security.allowLocalhost = value;
  });
  bool('ALLOW_PRIVATE_IP', (value) => {
    config.security.allowPrivateIP = value;
  });
  bool('ALLOW_FILE_URLS', (value) => {
    config.security.allowFileUrls = value;
  });
  bool('ALLOW_DOWNLOADS', (value) => {
    config.security.allowDownloads = value;
  });
  bool('VAULT_ALLOW_PLAINTEXT', (value) => {
    config.vault.allowPlaintextFallback = value;
  });
  str('VISION_ARTIFACTS_DIR', (value) => {
    config.vision.artifactsDir = value;
  });
  bool('VISION_ON_FAILURE', (value) => {
    config.vision.onFailure = value;
  });
  num(
    'ACTION_TIMEOUT_MS',
    (value) => {
      config.execution.actionTimeoutMs = value;
    },
    1,
  );
  num(
    'NAVIGATION_TIMEOUT_MS',
    (value) => {
      config.execution.navigationTimeoutMs = value;
    },
    1,
  );
  num('QUIET_MS', (value) => {
    config.perception.quietMs = value;
  });
  num(
    'MAX_WAIT_MS',
    (value) => {
      config.perception.maxWaitMs = value;
    },
    1,
  );
}

function expandPaths(config: BrowserAgentConfig, homeDir: string): void {
  config.browser.profileDir = expandPath(config.browser.profileDir, homeDir);
  config.browser.crawlProfileDir = expandPath(config.browser.crawlProfileDir, homeDir);
  config.memory.dir = expandPath(config.memory.dir, homeDir);
  config.vault.dir = expandPath(config.vault.dir, homeDir);
  config.vision.artifactsDir = expandPath(config.vision.artifactsDir, homeDir);
  config.security.allowedUploadDirs = config.security.allowedUploadDirs.map((dir) =>
    expandPath(dir, homeDir),
  );
}

function expandPath(path: string, homeDir: string): string {
  if (path === '~') return homeDir;
  if (path.startsWith('~/') || path.startsWith('~\\')) return join(homeDir, path.slice(2));
  return isAbsolute(path) ? path : resolve(path);
}

function section(
  raw: Record<string, unknown>,
  key: string,
  warnings: string[],
): Record<string, unknown> | null {
  const value = raw[key];
  if (value === undefined) return null;
  if (value === null || typeof value !== 'object' || Array.isArray(value)) {
    warnings.push(`配置项 ${key} 应为对象，已忽略`);
    return null;
  }
  return value as Record<string, unknown>;
}

function readString(
  raw: Record<string, unknown>,
  key: string,
  fallback: string,
  path: string,
  warnings: string[],
): string {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'string') {
    warnings.push(`配置项 ${path} 应为字符串，已忽略`);
    return fallback;
  }
  return value;
}

function readNullableString(
  raw: Record<string, unknown>,
  key: string,
  fallback: string | null,
  path: string,
  warnings: string[],
): string | null {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (value === null) return null;
  if (typeof value !== 'string') {
    warnings.push(`配置项 ${path} 应为字符串或 null，已忽略`);
    return fallback;
  }
  return value;
}

function readBool(
  raw: Record<string, unknown>,
  key: string,
  fallback: boolean,
  path: string,
  warnings: string[],
): boolean {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'boolean') {
    warnings.push(`配置项 ${path} 应为布尔值，已忽略`);
    return fallback;
  }
  return value;
}

function readPositive(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  path: string,
  warnings: string[],
): number {
  return readNumber(raw, key, fallback, path, warnings, 1);
}

function readNonNegative(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  path: string,
  warnings: string[],
): number {
  return readNumber(raw, key, fallback, path, warnings, 0);
}

function readNumber(
  raw: Record<string, unknown>,
  key: string,
  fallback: number,
  path: string,
  warnings: string[],
  min: number,
): number {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value !== 'number' || !Number.isFinite(value) || value < min) {
    warnings.push(`配置项 ${path} 应为 >= ${min} 的数字，已忽略`);
    return fallback;
  }
  return value;
}

function readStringArray(
  raw: Record<string, unknown>,
  key: string,
  fallback: string[],
  path: string,
  warnings: string[],
): string[] {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (!Array.isArray(value) || value.some((item) => typeof item !== 'string')) {
    warnings.push(`配置项 ${path} 应为字符串数组，已忽略`);
    return fallback;
  }
  return value as string[];
}

function readEnum<T extends string>(
  raw: Record<string, unknown>,
  key: string,
  allowed: readonly T[],
  fallback: T,
  path: string,
  warnings: string[],
): T {
  const value = raw[key];
  if (value === undefined) return fallback;
  if (typeof value === 'string' && (allowed as readonly string[]).includes(value)) {
    return value as T;
  }
  warnings.push(`配置项 ${path} 只能是 ${allowed.join('/')}，已忽略`);
  return fallback;
}

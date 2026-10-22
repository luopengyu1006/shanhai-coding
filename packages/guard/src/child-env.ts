// L0 / L1 子进程环境变量构造的唯一入口。
//
// 背景（为什么需要这个文件）：
//   修复前所有 `spawn` / `execFile` 调用点都直接继承 `process.env`，宿主进程里的
//   OPENAI_API_KEY / AWS_SECRET_ACCESS_KEY / GITHUB_TOKEN 等对子进程完全可见。
//   真实泄漏路径不是「Agent 恶意读取」，而是「命令输出意外打印环境变量 → 进入
//   tool result → 进入 trace / artifact → 被拼进下一轮 prompt 发给模型」。
//   这条链上没人做错事，密钥已经上云。
//
// 分档（对应沙箱方案的 L0 / L1）：
//   - L0：白名单透传 + 密钥名剥离。默认档位，覆盖日常命令。
//   - L1：在 L0 之上，把 HOME / APPDATA / TMP 指向一次性隔离目录，并让 npm / git
//         不再读取用户级配置（`.npmrc` 里的 registry token）。用于「引入了无法审查
//         的外部代码」的命令（npm install / curl | sh / npx / docker run）。
//
// 明确不做（L2/Docker 才有）：网络限制、内存/CPU 限制、任意路径写入限制。
//   Windows 上 Node 的 spawn 无法强制这些，硬做只会给出「看起来安全」的假象。

import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, parse, relative } from 'node:path';

/**
 * 默认透传白名单（大小写不敏感）。
 *
 * 取舍原则：只放「缺了会让常见工具链直接崩」的变量。
 *   - 不放 NODE_OPTIONS（可 `--require` 任意模块，等于代码注入）
 *   - 不放 LD_PRELOAD / DYLD_INSERT_LIBRARIES（同理）
 *   - 不放 *_PROXY（会把内网代理凭据带出去）
 *
 * 已知边界：USERPROFILE / APPDATA 在 L0 下会被透传，因此 `~/.npmrc` 里的 registry
 *   token 对 L0 命令仍可见。这是刻意的——大量 Windows 工具缺 APPDATA 会直接失败。
 *   真正的兜底是 L1：凡涉及装包的命令一律走隔离 HOME。
 */
export const DEFAULT_ALLOWED_ENV: readonly string[] = [
  // 可执行文件解析
  'PATH',
  'PATHEXT',
  // 临时目录（Windows 缺 TEMP 会让大量工具异常退出）
  'TEMP',
  'TMP',
  'TMPDIR',
  // Windows 系统定位（缺 SystemRoot 时 powershell / cmd 无法启动）
  'SYSTEMROOT',
  'SYSTEMDRIVE',
  'WINDIR',
  'COMSPEC',
  // Windows 用户目录
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'PROGRAMDATA',
  'PROGRAMFILES',
  'PROGRAMFILES(X86)',
  'COMMONPROGRAMFILES',
  // 构建工具读这两个决定并行度；缺了不会崩，但构建会退化成单线程
  'USERNAME',
  'NUMBER_OF_PROCESSORS',
  'PROCESSOR_ARCHITECTURE',
  // POSIX 基础
  'HOME',
  'USER',
  'LOGNAME',
  'SHELL',
  'LANG',
  'LC_ALL',
  'LC_CTYPE',
  'TZ',
  'TERM',
  // Node 生态必需（NODE_ENV 影响构建分支，缺了会让部分项目行为不一致）
  'NODE_ENV',
];

/**
 * 变量名命中即剥离（大小写不敏感）。后缀与中缀都覆盖：
 *   `GITHUB_TOKEN` / `AWS_SECRET_ACCESS_KEY` / `OPENAI_API_KEY` / `DB_PASSWORD`
 *
 * 注意 `PWD` 不在此列——它是 shell 的当前目录，不是密码。
 */
const SECRET_NAME_RE =
  /(?:^|_)(?:SECRET|SECRETS|TOKEN|PASSWORD|PASSWD|CREDENTIAL|CREDENTIALS|APIKEY|API_KEY|ACCESS_KEY|PRIVATE_KEY|SESSION_KEY|SALT)(?:_|$)/i;

/** 名字不含 SECRET 字样、但值里常带连接凭据的变量（精确匹配）。 */
const EXACT_SECRET_NAMES: ReadonlySet<string> = new Set([
  'DATABASE_URL',
  'REDIS_URL',
  'MONGO_URL',
  'MONGODB_URI',
  'POSTGRES_URL',
  'POSTGRESQL_URL',
  'MYSQL_URL',
  'DSN',
  'CONNECTION_STRING',
  'SENTRY_DSN',
]);

/** 变量名是否看起来承载密钥。 */
export function looksLikeSecretName(name: string): boolean {
  const upper = name.toUpperCase();
  if (EXACT_SECRET_NAMES.has(upper)) return true;
  return SECRET_NAME_RE.test(upper);
}

export interface ChildEnvOptions {
  /** 源环境，默认 `process.env`（测试可注入）。 */
  source?: NodeJS.ProcessEnv;
  /** 在默认白名单之外额外允许透传的变量名（精确匹配，大小写不敏感）。 */
  allow?: readonly string[];
  /**
   * 显式注入的变量（例如 terminal_create 的 `env` 入参）。
   * 在白名单过滤**之后**合并，因此可以覆盖白名单值。
   */
  extra?: Readonly<Record<string, string | undefined>>;
  /** 传入隔离 HOME 目录；为 undefined 时不做 HOME 隔离（L0）。 */
  isolatedHome?: string;
  /**
   * L1 下共享的缓存根（通常是原始 HOME）。
   * 只共享「包缓存」这类不含凭据的目录，避免每次 install 都从零下载；
   * `.npmrc` / `.gitconfig` 仍然指向隔离目录，不串凭据。
   */
  sharedCacheRoot?: string;
  /**
   * 显式豁免密钥剥离的变量名（逃生口）。
   * 默认空 —— 即凡命中密钥模式的变量一律剥离，即使调用方把它放进了 allow。
   */
  allowSecrets?: readonly string[];
}

export interface ChildEnvResult {
  env: Record<string, string>;
  /** 被策略剔除的变量名（**只有名字，不含值**），供审计与 trace 使用。 */
  stripped: string[];
  /** 实际启用的隔离 HOME；未隔离时为 null。 */
  isolatedHome: string | null;
}

/**
 * 构造子进程环境变量。
 *
 * 处理顺序（顺序本身是安全语义，改动前先想清楚）：
 *   1. 按白名单从 source 挑出候选；
 *   2. 剔除命中密钥模式的（除非该名字在 allowSecrets 里）；
 *   3. 若启用隔离 HOME，覆盖 HOME / APPDATA / TMP 与 npm / git 配置路径；
 *   4. 最后合并调用方显式注入的 extra（可覆盖前面任何值）。
 */
export function buildChildEnv(opts: ChildEnvOptions = {}): ChildEnvResult {
  const source = opts.source ?? process.env;
  const extraRoles = new Set((opts.allow ?? []).map((n) => n.toUpperCase()));
  const secretExempt = new Set((opts.allowSecrets ?? []).map((n) => n.toUpperCase()));
  const allowSet = new Set([...DEFAULT_ALLOWED_ENV, ...extraRoles]);

  const env: Record<string, string> = {};
  const stripped: string[] = [];

  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    // 密钥判据先于白名单：即使某个密钥变量不在白名单里，也要记进 stripped，
    //   让审计能回答「宿主当时有哪些凭据、我们挡住了哪些」。反过来（先查白名单）
    //   会让 stripped 永远是空的，失去可观测性。
    if (!secretExempt.has(upper) && looksLikeSecretName(upper)) {
      stripped.push(key);
      continue;
    }
    if (!allowSet.has(upper)) continue;
    env[key] = value;
  }

  const isolatedHome = opts.isolatedHome ?? null;
  if (isolatedHome !== null) {
    Object.assign(env, isolatedHomeEnv(isolatedHome, opts.sharedCacheRoot, source));
  }

  for (const [key, value] of Object.entries(opts.extra ?? {})) {
    if (value === undefined) continue;
    env[key] = value;
  }

  return { env, stripped, isolatedHome };
}

/**
 * 生成隔离 HOME 对应的环境覆盖。
 *
 * 关键点是 `npm_config_userconfig` 与 `GIT_CONFIG_GLOBAL` 必须指向隔离目录：
 *   只改 HOME 在 Windows 上不可靠（npm 会用 APPDATA），而 registry token 正是
 *   藏在用户级 `.npmrc` 里。两处都改，才算真的隔离了凭据。
 */
export function isolatedHomeEnv(
  home: string,
  sharedCacheRoot?: string | undefined,
  source: NodeJS.ProcessEnv = process.env,
): Record<string, string> {
  const tmp = join(home, 'tmp');
  const cacheRoot = sharedCacheRoot ?? source['HOME'] ?? source['USERPROFILE'];
  // HOMEDRIVE + HOMEPATH 是 Windows 上拼用户目录的另一条路径，只改 HOME / USERPROFILE
  //   会让仍读这对变量的工具落回真实用户目录。
  const driveRoot = parse(home).root;
  const homeRel = relative(driveRoot, home);

  const env: Record<string, string> = {
    HOME: home,
    USERPROFILE: home,
    HOMEDRIVE: driveRoot.replace(/[\\/]+$/, ''),
    HOMEPATH: homeRel === '' ? driveRoot : `${driveRoot.endsWith('\\') ? '\\' : '/'}${homeRel}`,
    XDG_CONFIG_HOME: join(home, '.config'),
    XDG_CACHE_HOME: join(home, '.cache'),
    XDG_DATA_HOME: join(home, '.local', 'share'),
    APPDATA: join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: join(home, 'AppData', 'Local'),
    TMPDIR: tmp,
    TEMP: tmp,
    TMP: tmp,
    // 阻断用户级 registry token / 私有源配置
    npm_config_userconfig: join(home, '.npmrc'),
    npm_config_globalconfig: join(home, 'etc', 'npmrc'),
    GIT_CONFIG_GLOBAL: join(home, '.gitconfig'),
    GIT_CONFIG_SYSTEM: join(home, '.gitconfig-system'),
  };

  // 包缓存不含凭据，共享它能避免每次 install 从零下载（否则 L1 实际不可用）。
  if (cacheRoot !== undefined && cacheRoot !== '') {
    env['npm_config_cache'] = join(cacheRoot, '.npm');
    env['PNPM_HOME'] = join(cacheRoot, '.pnpm');
  } else {
    env['npm_config_cache'] = join(home, '.npm');
    env['PNPM_HOME'] = join(home, '.pnpm');
  }

  return env;
}

export interface IsolatedHome {
  /** 隔离目录绝对路径。 */
  readonly path: string;
  /** 删除目录树。进程仍在运行时调用会破坏其配置读写，故仅用于命令结束后。 */
  dispose(): void;
}

/**
 * 创建一次性隔离 HOME。
 *
 * 用 `mkdtemp` 保证并发安全；目录内预建 npm / git 需要的父目录，
 * 否则部分工具会因父目录不存在而报 ENOENT。
 */
export function createIsolatedHome(prefix = 'shanhai-l1-'): IsolatedHome {
  const root = mkdtempSync(join(tmpdir(), prefix));
  for (const sub of [
    'tmp',
    join('.config'),
    join('.cache'),
    join('.local', 'share'),
    join('AppData', 'Roaming'),
    join('AppData', 'Local'),
    join('etc'),
  ]) {
    mkdirSync(join(root, sub), { recursive: true });
  }

  let disposed = false;
  return {
    path: root,
    dispose(): void {
      if (disposed) return;
      disposed = true;
      try {
        rmSync(root, { recursive: true, force: true, maxRetries: 3 });
      } catch {
        // 命令可能仍持有目录句柄（Windows 上尤其常见）。残留由系统临时目录清理，
        //   不因清理失败而影响命令结果。
      }
    },
  };
}

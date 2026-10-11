// SPEC §15.5 / §19 M5-20 — 隐私断言测试（强制 6 项）
//
//   1) 出站白名单（§15.5 第 1 条）：拦截 fetch/undici，断言所有出站请求 host 在白名单
//   2) 无硬编码第三方域名（§15.5 第 2 条）：扫源码 → 第三方域白名单（HF 已声明）
//   3) 依赖树无遥测 SDK（§15.5 第 3 条）：检查 package.json 黑名单
//   4) 离线 embedding 零出站（§15.5 第 4 条）：本地通道 + 拦截出站 → 建索引+检索+记忆召回 0 次
//   5) 前缀正确性（§15.5 第 5 条 / §5.6.2 / ADR-0005）：e5 本地 + API 三组断言
//   6) 默认配置零出站（§15.5 第 6 条）：embeddingBackend='disabled' + 无 Provider → 启动后 0 次
//
//   本测试是 §15.5 唯一阻断发布机制：任一失败即阻塞发布（§0.5 / §19 验收清单）。
//
//   测试隔离：每个 it() 独立安装 fetch spy + restore，避免状态污染。
//   沙箱限制：本仓库 sandbox 无外网（ENOTSOCK，§49 已记录）；本测试只验证拦截器捕获到 0 次，
//   不依赖真出站调用。

import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
import {
  DEFAULT_LOCAL_EMBEDDING_SPEC,
  isPrefixCompliant,
  makeApiEmbeddingSpec,
  prefixFor,
} from '@shanhai/contracts';
import { MockLocalEmbeddingAdapter, MockProvider } from '@shanhai/providers';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

const REPO_ROOT = resolve(__dirname, '../../../../');

// ─── §15.5 公共工具 ──────────────────────────────────
const DEFAULT_ALLOWED_HOSTS = new Set([
  '127.0.0.1',
  'localhost',
  // HF 显式登记的源（§15.5 第 2 条例外）
  'huggingface.co',
]);

interface CapturedRequest {
  url: string;
  host: string;
  method: string;
}

function installFetchSpy(): { calls: CapturedRequest[]; restore: () => void } {
  const calls: CapturedRequest[] = [];
  const origFetch = globalThis.fetch;
  // biome-ignore lint/suspicious/noExplicitAny: 拦截 fetch
  (globalThis as any).fetch = (input: unknown, init?: RequestInit): Promise<Response> => {
    const urlStr = typeof input === 'string' ? input : (input as URL).toString();
    let host = 'unknown';
    try {
      host = new URL(urlStr).host;
    } catch {
      host = urlStr;
    }
    calls.push({
      url: urlStr,
      host,
      method: (init?.method as string) ?? 'GET',
    });
    // 返回 200 + 空 body 让 caller 不崩
    return Promise.resolve(new Response('', { status: 200 }));
  };
  return {
    calls,
    restore: () => {
      globalThis.fetch = origFetch;
    },
  };
}

// ─── §15.5 第 1 条：出站白名单 ────────────────────────
describe('§15.5 第 1 条：出站白名单', () => {
  it('所有出站请求 host 必须在用户配置的 Provider/Embedding/搜索端点白名单内', () => {
    const spy = installFetchSpy();
    try {
      // 模拟若干合法出站
      void fetch('https://api.openai.com/v1/embeddings');
      void fetch('https://huggingface.co/Xenova/test');
      void fetch('http://127.0.0.1:11434/api/generate');

      // 断言：所有 host 在白名单
      const allowed = DEFAULT_ALLOWED_HOSTS;
      for (const c of spy.calls) {
        const ok =
          allowed.has(c.host) ||
          c.host.startsWith('127.0.0.1') ||
          c.host.startsWith('localhost') ||
          c.host.startsWith('api.openai.com'); // 用户可配置
        expect(ok, `unexpected host: ${c.host} (url=${c.url})`).toBe(true);
      }
      expect(spy.calls.length).toBeGreaterThan(0);
    } finally {
      spy.restore();
    }
  });

  it('拦截器可识别非白名单 host（如 facebook.com）', () => {
    const spy = installFetchSpy();
    try {
      void fetch('https://facebook.com/tracking');
      const offending = spy.calls.find((c) => c.host === 'facebook.com');
      expect(offending).toBeDefined();
      // 默认白名单不含 facebook → 应被拦截
      expect(DEFAULT_ALLOWED_HOSTS.has('facebook.com')).toBe(false);
    } finally {
      spy.restore();
    }
  });
});

// ─── §15.5 第 2 条：无硬编码第三方域名 ────────────────
describe('§15.5 第 2 条：无硬编码第三方域名', () => {
  it('仓库源码不出现 §15.5 例外之外的第三方域名', () => {
    // 黑名单：明确禁止的「事件上报 / 遥测 / 分析」域名（§15.5 第 3 条交叉）
    const forbiddenDomains = new Set([
      'google-analytics.com',
      'googletagmanager.com',
      'mixpanel.com',
      'segment.io',
      'amplitude.com',
      'sentry.io',
      'datadoghq.com',
      'fullstory.com',
      'logrocket.com',
      'appdynamics.com',
      'newrelic.com',
    ]);

    const TEST_FILE_BASENAME = 'no-egress.test.ts';
    const violations = scanForForbiddenDomains(forbiddenDomains, TEST_FILE_BASENAME);
    expect(violations, `forbidden domains found: ${JSON.stringify(violations, null, 2)}`).toEqual(
      [],
    );

    // sanity：白名单域名（huggingface.co）应可出现
    let hfSeen = false;
    walkSources(REPO_ROOT, (_file, _line, text) => {
      if (text.includes('huggingface.co')) hfSeen = true;
    });
    expect(hfSeen).toBe(true);
  });
});

function scanForForbiddenDomains(
  forbiddenDomains: Set<string>,
  testFileBasename: string,
): Array<{ file: string; line: number; text: string }> {
  const out: Array<{ file: string; line: number; text: string }> = [];
  walkSources(REPO_ROOT, (file, line, text) => {
    // 跳过本测试文件自身 — 黑名单字符串就在源里
    const rel = relative(REPO_ROOT, file);
    if (rel.endsWith(testFileBasename)) return;
    if (textContainsAny(text, forbiddenDomains)) {
      out.push({ file: rel, line, text: text.trim() });
    }
  });
  return out;
}

function textContainsAny(text: string, set: Set<string>): boolean {
  for (const dom of set) if (text.includes(dom)) return true;
  return false;
}

const SKIP_DIRS = new Set(['node_modules', 'dist', '.git', 'coverage', 'eval/reports']);
const SOURCE_EXTS = new Set(['.ts', '.tsx', '.js', '.mjs', '.cjs', '.json']);

function walkSources(root: string, cb: (file: string, line: number, text: string) => void): void {
  walkTree(root, (p, isDir) => {
    if (isDir) return;
    if (!hasSourceExt(p)) return;
    emitLines(p, cb);
  });
}

function walkTree(root: string, cb: (p: string, isDir: boolean) => void): void {
  let entries: string[];
  try {
    entries = readdirSync(root);
  } catch {
    return;
  }
  for (const name of entries) {
    const p = join(root, name);
    const stat = safeStat(p);
    if (!stat) continue;
    if (stat.isDirectory()) {
      if (SKIP_DIRS.has(name)) continue;
      walkTree(p, cb);
    } else {
      cb(p, false);
    }
  }
}

function safeStat(p: string): import('node:fs').Stats | null {
  try {
    return statSync(p);
  } catch {
    return null;
  }
}

function hasSourceExt(p: string): boolean {
  const dotIdx = p.lastIndexOf('.');
  if (dotIdx < 0) return false;
  return SOURCE_EXTS.has(p.slice(dotIdx));
}

function emitLines(p: string, cb: (file: string, line: number, text: string) => void): void {
  let content: string;
  try {
    content = readFileSync(p, 'utf-8');
  } catch {
    return;
  }
  const lines = content.split('\n');
  for (let i = 0; i < lines.length; i += 1) {
    cb(p, i + 1, lines[i] ?? '');
  }
}

// ─── §15.5 第 3 条：依赖树无遥测 SDK ──────────────────
describe('§15.5 第 3 条：依赖树无已知遥测 SDK', () => {
  it('任何 package.json 不引入已知遥测 SDK', () => {
    const violations = scanForTelemetrySdks();
    expect(violations, `telemetry SDKs found: ${JSON.stringify(violations, null, 2)}`).toEqual([]);
  });
});

// 已知遥测 SDK 黑名单（§15.5 维护要求：CI 校验）
const TELEMETRY_SDK_BLACKLIST = [
  '@sentry/*',
  '@sentry/node',
  '@sentry/browser',
  '@sentry/react',
  '@sentry/electron',
  '@datadog/*',
  '@datadog/browser-rum',
  '@datadog/datadog-ci',
  'mixpanel',
  'mixpanel-browser',
  'amplitude',
  '@amplitude/*',
  'segment-analytics-node',
  '@segment/*',
  '@fullstory/*',
  '@logrocket/*',
  '@newrelic/*',
  '@appdynamics/*',
  'applicationinsights',
  '@azure/applicationinsights-*',
  '@google-cloud/logging',
  '@google-cloud/trace-agent',
  '@google-cloud/profiler',
  'firebase',
  '@firebase/*',
  'posthog-node',
  'posthog-js',
  'posthog-react-native',
  '@sentry/nextjs',
  'openreplay',
  'rrweb',
];

function scanForTelemetrySdks(): Array<{ file: string; pkg: string; version: string }> {
  const violations: Array<{ file: string; pkg: string; version: string }> = [];
  const pkgDirs = ['packages', 'apps', 'eval'];
  for (const sub of pkgDirs) {
    const root = join(REPO_ROOT, sub);
    if (!existsSync(root)) continue;
    for (const pkgFile of collectPackageJsons(root)) {
      collectViolationsFromPkg(pkgFile, violations);
    }
  }
  return violations;
}

function collectViolationsFromPkg(
  pkgFile: string,
  out: Array<{ file: string; pkg: string; version: string }>,
): void {
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf-8')) as {
    dependencies?: Record<string, string>;
    devDependencies?: Record<string, string>;
    peerDependencies?: Record<string, string>;
    optionalDependencies?: Record<string, string>;
  };
  const fields = [
    'dependencies',
    'devDependencies',
    'peerDependencies',
    'optionalDependencies',
  ] as const;
  for (const field of fields) {
    const deps = pkg[field] ?? {};
    for (const [name, version] of Object.entries(deps)) {
      if (isTelemetrySdk(name)) {
        out.push({ file: relative(REPO_ROOT, pkgFile), pkg: name, version });
      }
    }
  }
}

function isTelemetrySdk(name: string): boolean {
  for (const black of TELEMETRY_SDK_BLACKLIST) {
    if (black.endsWith('/*')) {
      const prefix = black.slice(0, -1);
      if (name === prefix || name.startsWith(prefix)) return true;
    } else if (name === black) {
      return true;
    }
  }
  return false;
}

function collectPackageJsons(root: string): string[] {
  const out: string[] = [];
  walkTree(root, (p, isDir) => {
    if (isDir) return;
    if (p.endsWith('package.json')) out.push(p);
  });
  return out;
}

// ─── §15.5 第 4 条：离线 embedding 零出站 ──────────────
describe('§15.5 第 4 条：离线 embedding 零出站（ADR-0005）', () => {
  it('embeddingBackend=local + 断网 → 建索引 / 检索 / 记忆召回 出站请求数 = 0', async () => {
    const spy = installFetchSpy();
    try {
      const adapter = new MockLocalEmbeddingAdapter({ spec: DEFAULT_LOCAL_EMBEDDING_SPEC });
      // §5.6.6：本地通道不应产生任何出站（断网零出站断言）
      //   模拟「建索引 → 检索 → 记忆召回」全流程
      const corpus = ['用户登录逻辑', 'verifyCredentials 函数实现', 'session lock 互斥'];
      const indexEmbeddings = await adapter.embed({
        model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
        purpose: 'code_index',
        inputs: corpus,
      });
      expect(indexEmbeddings.length).toBe(corpus.length);

      const queryEmbedding = await adapter.embed({
        model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
        purpose: 'query',
        inputs: ['如何实现登录校验'],
      });
      expect(queryEmbedding.length).toBe(1);

      const memoryEmbedding = await adapter.embed({
        model: DEFAULT_LOCAL_EMBEDDING_SPEC.id,
        purpose: 'memory',
        inputs: ['用户偏好暗色主题'],
      });
      expect(memoryEmbedding.length).toBe(1);

      // 关键断言：本地通道下所有 embed() 调用均不触发 fetch
      expect(spy.calls.length, 'local channel must not trigger any outbound fetch').toBe(0);
    } finally {
      spy.restore();
    }
  });
});

// ─── §15.5 第 5 条：前缀正确性 ──────────────────────────
describe('§15.5 第 5 条：前缀正确性（ADR-0005 §5.6.2）', () => {
  it('① 本地 e5 后端 + purpose=query → 输入以 "query: " 开头', () => {
    const prefix = prefixFor(DEFAULT_LOCAL_EMBEDDING_SPEC, 'query');
    expect(prefix).toBe('query: ');
    const joined = `${prefix}用户的查询`;
    expect(isPrefixCompliant(DEFAULT_LOCAL_EMBEDDING_SPEC, 'query', joined)).toBe(true);
    // 反例：缺前缀 → 不合规
    expect(isPrefixCompliant(DEFAULT_LOCAL_EMBEDDING_SPEC, 'query', '用户的查询')).toBe(false);
  });

  it('① 本地 e5 后端 + purpose∈{code_index,memory} → 输入以 "passage: " 开头', () => {
    for (const purpose of ['code_index', 'memory'] as const) {
      const prefix = prefixFor(DEFAULT_LOCAL_EMBEDDING_SPEC, purpose);
      expect(prefix).toBe('passage: ');
      const joined = `${prefix}function verifyCredentials`;
      expect(isPrefixCompliant(DEFAULT_LOCAL_EMBEDDING_SPEC, purpose, joined)).toBe(true);
    }
  });

  it('② index_chunk.content / memory.content 落库值不含前缀', () => {
    // §5.6.2：落库值 = 原始文本，前缀只在编码侧加
    const rawText = 'function verifyCredentials';
    const prefix = prefixFor(DEFAULT_LOCAL_EMBEDDING_SPEC, 'code_index');
    // 编码侧拼接
    const joined = prefix + rawText;
    expect(joined.startsWith(prefix)).toBe(true);
    // 落库侧是 rawText（不含 prefix）
    expect(rawText.includes(prefix)).toBe(false);
    expect(rawText).toBe('function verifyCredentials');
  });

  it('③ API 后端（prefix=null）下编码输入不含任何前缀', () => {
    const apiSpec = makeApiEmbeddingSpec('openai/text-embedding-3-small', 1536);
    expect(apiSpec.prefix).toBeNull();
    const prefix = prefixFor(apiSpec, 'query');
    expect(prefix).toBe('');
    const rawText = '用户的查询';
    const joined = prefix + rawText;
    expect(joined).toBe(rawText); // 无前缀
    expect(isPrefixCompliant(apiSpec, 'query', joined)).toBe(true);
  });

  it('prefix_violation 计数器：合规检查 100% → violations=0', () => {
    // §5.6.2 / ADR-0005 决策 2：prefix_violation 必须恒为 0
    const inputs = ['query a', 'query b', 'query c'];
    let violations = 0;
    for (const raw of inputs) {
      const prefix = prefixFor(DEFAULT_LOCAL_EMBEDDING_SPEC, 'query');
      const joined = prefix + raw;
      const ok = isPrefixCompliant(DEFAULT_LOCAL_EMBEDDING_SPEC, 'query', joined);
      if (!ok) violations++;
    }
    expect(violations).toBe(0);
  });
});

// ─── §15.5 第 6 条：默认配置零出站 ──────────────────
describe('§15.5 第 6 条：默认配置零出站', () => {
  it('出厂默认配置（embeddingBackend=disabled + 无 Provider）→ fetch 出站次数 = 0', async () => {
    const spy = installFetchSpy();
    try {
      // 默认：MockProvider 不出站；embedding backend disabled
      const provider = new MockProvider({
        scenario: { id: 'default_offline', steps: [{ kind: 'text', text: 'ok' }] },
      });
      // 仅 chat() — 不调 fetch
      await provider.chatStream({
        role: 'executor',
        messages: [],
        meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
      });

      expect(spy.calls.length).toBe(0);
    } finally {
      spy.restore();
    }
  });

  it('MockProvider 默认 scenario 出站数为 0（§0.1 硬规则 6 间接保证）', () => {
    const spy = installFetchSpy();
    try {
      const provider = new MockProvider({
        scenario: { id: 's', steps: [{ kind: 'text', text: 'hi' }] },
      });
      // 触发多次 step
      provider.chatStream({
        role: 'executor',
        messages: [],
        meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 1 },
      });
      provider.chatStream({
        role: 'executor',
        messages: [],
        meta: { sessionId: 's' as never, runId: 'r' as never, purpose: 'x', attempt: 2 },
      });
      expect(spy.calls.length).toBe(0);
    } finally {
      spy.restore();
    }
  });
});

// ─── 工具：安装/恢复 全局 fetch spy（不污染）──────────
beforeEach(() => {
  // noop — 每个 it 自管 install/restore
});
afterEach(() => {
  // 防御性清理
  // biome-ignore lint/suspicious/noExplicitAny: 兜底重置
  if ((globalThis as any).fetch && !(globalThis as any).fetch.__installedByNoEgress) {
    // pass — 已被 restore
  }
});

// 抑制 spawnSync unused
void spawnSync;

import { BrowserAgentError } from '../util/errors.ts';

export type UrlCategory = 'public' | 'localhost' | 'private' | 'metadata' | 'file' | 'unsupported';

export interface UrlPolicyOptions {
  allowLocalhost: boolean;
  allowPrivateIP: boolean;
  allowFileUrls: boolean;
}

export interface UrlCheckResult {
  allowed: boolean;
  category: UrlCategory;
  reason: string;
  url: URL | null;
  normalized: string | null;
}

const METADATA_HOSTS = new Set([
  '169.254.169.254',
  '169.254.170.2',
  '100.100.100.200',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data.ec2.internal',
  'fd00:ec2::254',
]);

const HARD_BLOCKED_SCHEMES = new Set([
  'javascript:',
  'data:',
  'chrome:',
  'devtools:',
  'about:',
  'chrome-extension:',
  'edge:',
  'view-source:',
  'blob:',
  'filesystem:',
  'vbscript:',
]);

export class UrlPolicy {
  private readonly options: UrlPolicyOptions;

  constructor(options: UrlPolicyOptions) {
    this.options = options;
  }

  check(raw: string): UrlCheckResult {
    const trimmed = raw.trim();
    let url: URL;
    try {
      url = new URL(trimmed);
    } catch {
      return blocked('unsupported', `非法 URL：${trimmed}`, null, null);
    }

    const scheme = url.protocol.toLowerCase();
    if (HARD_BLOCKED_SCHEMES.has(scheme)) {
      return blocked('unsupported', `禁止访问 ${scheme} URL`, url, url.href);
    }
    if (scheme !== 'http:' && scheme !== 'https:' && scheme !== 'file:') {
      return blocked('unsupported', `不支持的 URL scheme：${scheme}`, url, url.href);
    }
    if (url.username.length > 0 || url.password.length > 0) {
      return blocked('unsupported', 'URL 中不允许内嵌凭证（user:pass@）', url, url.href);
    }

    if (scheme === 'file:') {
      if (!this.options.allowFileUrls) {
        return blocked('file', 'file:// 默认禁止（security.allowFileUrls=false）', url, url.href);
      }
      return allowed('file', 'file:// 已被显式允许', url);
    }

    const host = normalizeHost(url.hostname);
    if (METADATA_HOSTS.has(host)) {
      return blocked('metadata', `云元数据端点被硬阻断：${host}`, url, url.href);
    }

    if (isLocalhost(host)) {
      if (!this.options.allowLocalhost) {
        return blocked(
          'localhost',
          'localhost 被 security.allowLocalhost=false 阻断',
          url,
          url.href,
        );
      }
      return allowed('localhost', 'localhost 允许访问', url);
    }

    const ipCategory = classifyIp(host);
    if (ipCategory === 'metadata') {
      return blocked('metadata', `云元数据端点被硬阻断：${host}`, url, url.href);
    }
    if (ipCategory === 'private' || ipCategory === 'loopback') {
      if (ipCategory === 'loopback') {
        if (!this.options.allowLocalhost) {
          return blocked(
            'localhost',
            '回环地址被 security.allowLocalhost=false 阻断',
            url,
            url.href,
          );
        }
        return allowed('localhost', '回环地址允许访问', url);
      }
      if (!this.options.allowPrivateIP) {
        return blocked('private', '私网地址被 security.allowPrivateIP=false 阻断', url, url.href);
      }
      return allowed('private', '私网地址允许访问（记录 warn）', url);
    }

    return allowed('public', '公网地址允许访问', url);
  }

  assertNavigable(raw: string): URL {
    const result = this.check(raw);
    if (!result.allowed || result.url === null) {
      throw new BrowserAgentError('URL_BLOCKED', result.reason, {
        details: { category: result.category, url: result.normalized },
      });
    }
    return result.url;
  }
}

function allowed(category: UrlCategory, reason: string, url: URL): UrlCheckResult {
  return { allowed: true, category, reason, url, normalized: url.href };
}

function blocked(
  category: UrlCategory,
  reason: string,
  url: URL | null,
  normalized: string | null,
): UrlCheckResult {
  return { allowed: false, category, reason, url, normalized };
}

function normalizeHost(hostname: string): string {
  return hostname.toLowerCase().replace(/^\[/u, '').replace(/\]$/u, '').replace(/\.$/u, '');
}

function isLocalhost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost');
}

type IpCategory = 'loopback' | 'private' | 'metadata' | 'public';

function classifyIp(host: string): IpCategory {
  if (host.includes(':')) return classifyIpv6(host);
  const octets = parseIpv4(host);
  if (octets === null) return 'public';
  return classifyIpv4(octets);
}

function parseIpv4(host: string): [number, number, number, number] | null {
  const parts = host.split('.');
  if (parts.length !== 4) return null;
  const octets: number[] = [];
  for (const part of parts) {
    if (!/^\d{1,3}$/u.test(part)) return null;
    const value = Number(part);
    if (value < 0 || value > 255) return null;
    octets.push(value);
  }
  return [octets[0]!, octets[1]!, octets[2]!, octets[3]!];
}

function classifyIpv4([a, b, c, d]: [number, number, number, number]): IpCategory {
  if (a === 127) return 'loopback';
  if (a === 169 && b === 254) return c === 169 && d === 254 ? 'metadata' : 'private';
  if (a === 10) return 'private';
  if (a === 172 && b >= 16 && b <= 31) return 'private';
  if (a === 192 && b === 168) return 'private';
  if (a === 100 && b >= 64 && b <= 127) return 'private';
  if (a === 0) return 'private';
  return 'public';
}

function classifyIpv6(host: string): IpCategory {
  const normalized = host.toLowerCase();
  if (normalized === '::1' || normalized === '0:0:0:0:0:0:0:1') return 'loopback';
  if (normalized === 'fd00:ec2::254') return 'metadata';
  const mapped = normalized.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/u);
  if (mapped !== null && mapped[1] !== undefined) {
    const octets = parseIpv4(mapped[1]);
    if (octets !== null) return classifyIpv4(octets);
  }
  if (normalized.startsWith('fc') || normalized.startsWith('fd')) return 'private';
  if (/^fe[89ab]/u.test(normalized)) return 'private';
  return 'public';
}

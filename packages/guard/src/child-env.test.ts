import { existsSync, statSync } from 'node:fs';
import { join, normalize } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  buildChildEnv,
  createIsolatedHome,
  DEFAULT_ALLOWED_ENV,
  isolatedHomeEnv,
  looksLikeSecretName,
} from './child-env.ts';

const SOURCE: NodeJS.ProcessEnv = {
  PATH: '/usr/bin:/bin',
  HOME: '/home/dev',
  USERPROFILE: 'C:\\Users\\dev',
  APPDATA: 'C:\\Users\\dev\\AppData\\Roaming',
  SYSTEMROOT: 'C:\\Windows',
  LANG: 'zh_CN.UTF-8',
  // ── 必须被挡住的 ──
  OPENAI_API_KEY: 'sk-live',
  AWS_SECRET_ACCESS_KEY: 'aws-secret',
  GITHUB_TOKEN: 'ghp_xxx',
  DATABASE_URL: 'postgres://u:p@host/db',
  DB_PASSWORD: 'hunter2',
  NODE_OPTIONS: '--require ./evil.js',
  LD_PRELOAD: '/tmp/evil.so',
  // ── 必须保留的非敏感变量 ──
  PWD: '/home/dev/project',
};

describe('looksLikeSecretName', () => {
  it('识别常见密钥命名', () => {
    for (const name of [
      'OPENAI_API_KEY',
      'AWS_SECRET_ACCESS_KEY',
      'GITHUB_TOKEN',
      'DB_PASSWORD',
      'MY_SECRET',
      'NPM_TOKEN',
      'SSH_PRIVATE_KEY',
    ]) {
      expect(looksLikeSecretName(name), name).toBe(true);
    }
  });

  it('不误伤普通变量', () => {
    for (const name of ['PATH', 'HOME', 'PWD', 'LANG', 'GIT_AUTHOR_NAME', 'SYSTEMROOT']) {
      expect(looksLikeSecretName(name), name).toBe(false);
    }
  });

  it('覆盖值里带凭据但不含 SECRET 字样的连接串变量', () => {
    expect(looksLikeSecretName('DATABASE_URL')).toBe(true);
    expect(looksLikeSecretName('MONGODB_URI')).toBe(true);
    expect(looksLikeSecretName('SENTRY_DSN')).toBe(true);
  });
});

describe('buildChildEnv', () => {
  it('只透传白名单内的变量', () => {
    const { env } = buildChildEnv({ source: SOURCE });
    expect(env['PATH']).toBe('/usr/bin:/bin');
    expect(env['SYSTEMROOT']).toBe('C:\\Windows');
    expect(env['LANG']).toBe('zh_CN.UTF-8');
    // 白名单外的非密钥变量也不透传
    expect(env['PWD']).toBeUndefined();
  });

  it('剥离密钥类变量并记录变量名（不含值）', () => {
    const { env, stripped } = buildChildEnv({ source: SOURCE });
    expect(env['OPENAI_API_KEY']).toBeUndefined();
    expect(env['AWS_SECRET_ACCESS_KEY']).toBeUndefined();
    expect(env['GITHUB_TOKEN']).toBeUndefined();
    expect(env['DATABASE_URL']).toBeUndefined();
    expect(env['DB_PASSWORD']).toBeUndefined();
    expect(stripped).toEqual(
      expect.arrayContaining([
        'OPENAI_API_KEY',
        'AWS_SECRET_ACCESS_KEY',
        'GITHUB_TOKEN',
        'DATABASE_URL',
        'DB_PASSWORD',
      ]),
    );
    // 只记录名字，不泄漏值
    expect(JSON.stringify(stripped)).not.toContain('sk-live');
  });

  it('挡掉可注入代码的变量（即使它们不在白名单里也应显式验证）', () => {
    const { env } = buildChildEnv({ source: SOURCE });
    expect(env['NODE_OPTIONS']).toBeUndefined();
    expect(env['LD_PRELOAD']).toBeUndefined();
  });

  it('allow 可额外放行非敏感变量', () => {
    const { env } = buildChildEnv({ source: SOURCE, allow: ['PWD'] });
    expect(env['PWD']).toBe('/home/dev/project');
  });

  it('allow 不能绕过密钥剥离', () => {
    const { env, stripped } = buildChildEnv({ source: SOURCE, allow: ['GITHUB_TOKEN'] });
    expect(env['GITHUB_TOKEN']).toBeUndefined();
    expect(stripped).toContain('GITHUB_TOKEN');
  });

  it('allowSecrets 是显式逃生口', () => {
    const { env, stripped } = buildChildEnv({
      source: SOURCE,
      allow: ['GITHUB_TOKEN'],
      allowSecrets: ['GITHUB_TOKEN'],
    });
    expect(env['GITHUB_TOKEN']).toBe('ghp_xxx');
    expect(stripped).not.toContain('GITHUB_TOKEN');
  });

  it('extra 在白名单之后合并且可覆盖', () => {
    const { env } = buildChildEnv({
      source: SOURCE,
      extra: { PORT: '3000', LANG: 'en_US.UTF-8', EMPTY: undefined },
    });
    expect(env['PORT']).toBe('3000');
    expect(env['LANG']).toBe('en_US.UTF-8');
    expect(env['EMPTY']).toBeUndefined();
  });

  it('默认不透传任何隔离目录', () => {
    const result = buildChildEnv({ source: SOURCE });
    expect(result.isolatedHome).toBeNull();
    expect(result.env['HOME']).toBe('/home/dev');
  });

  it('启用隔离 HOME 时覆盖用户目录与 npm / git 配置路径', () => {
    const result = buildChildEnv({ source: SOURCE, isolatedHome: '/tmp/iso-home' });
    expect(result.isolatedHome).toBe('/tmp/iso-home');
    expect(result.env['HOME']).toBe('/tmp/iso-home');
    expect(result.env['USERPROFILE']).toBe('/tmp/iso-home');
    expect(result.env['APPDATA']).toContain('iso-home');
    // 关键：不能读到用户级 registry token
    expect(result.env['npm_config_userconfig']).toContain('iso-home');
    expect(result.env['npm_config_userconfig']).not.toContain('/home/dev');
    expect(result.env['GIT_CONFIG_GLOBAL']).toContain('iso-home');
  });

  it('隔离 HOME 下仍共享包缓存（否则 L1 每次都要全量下载）', () => {
    const result = buildChildEnv({
      source: SOURCE,
      isolatedHome: '/tmp/iso-home',
      sharedCacheRoot: '/home/dev',
    });
    expect(normalize(result.env['npm_config_cache'] ?? '')).toBe(
      normalize(join('/home/dev', '.npm')),
    );
    expect(result.env['npm_config_cache']).not.toContain('iso-home');
  });
});

describe('isolatedHomeEnv', () => {
  it('所有临时目录都指向隔离目录', () => {
    const env = isolatedHomeEnv('/tmp/iso-home');
    for (const key of ['TMPDIR', 'TEMP', 'TMP']) {
      expect(env[key], key).toContain('iso-home');
    }
  });
});

describe('createIsolatedHome', () => {
  it('创建完整目录骨架并能清理', () => {
    const iso = createIsolatedHome('shanhai-test-');
    try {
      expect(existsSync(iso.path)).toBe(true);
      expect(statSync(iso.path).isDirectory()).toBe(true);
      expect(existsSync(`${iso.path}/tmp`)).toBe(true);
    } finally {
      iso.dispose();
    }
    expect(existsSync(iso.path)).toBe(false);
  });

  it('重复 dispose 不抛错', () => {
    const iso = createIsolatedHome('shanhai-test-');
    iso.dispose();
    expect(() => iso.dispose()).not.toThrow();
  });
});

describe('DEFAULT_ALLOWED_ENV', () => {
  it('不含任何密钥类变量名', () => {
    for (const name of DEFAULT_ALLOWED_ENV) {
      expect(looksLikeSecretName(name), name).toBe(false);
    }
  });
});

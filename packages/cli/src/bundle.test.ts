// §19 M5-14 — export-bundle 单测（v1.43）
//   覆盖：
//     1) 数据目录无任何文件时：bundle 仍生成（仅含 bundle-meta.json）
//     2) 包含 config.json / sessions/*.json / traces.jsonl / logs/x.jsonl
//     3) 显式排除 secrets.json / secret.key
//     4) OPENAI_API_KEY / apiKey 字段被替换为 REDACTED（§15.5 隐私）
//     5) tar 文件 gzip header 校验（magic 0x1f 0x8b）
//     6) sha256 非空 64 字符

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { runExportBundle } from './bundle.ts';

describe('shanhai export-bundle（§19 M5-14）', () => {
  let dataDir: string;
  let outDir: string;
  let prevEnv: Record<string, string | undefined>;

  beforeEach(() => {
    const base = mkdtempSync(join(tmpdir(), 'shanhai-bundle-'));
    dataDir = join(base, 'data');
    outDir = join(base, 'out');
    mkdirSync(dataDir, { recursive: true });
    mkdirSync(outDir, { recursive: true });
    prevEnv = {};
    for (const k of ['OPENAI_API_KEY', 'OPENAI_BASE_URL', 'OPENAI_MODEL']) {
      prevEnv[k] = process.env[k];
      delete process.env[k];
    }
  });

  afterEach(() => {
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(dataDir, { recursive: true, force: true });
    try {
      rmSync(outDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  });

  it('空 dataDir → bundle 仍生成（含 bundle-meta.json）', async () => {
    const { report, exitCode } = await runExportBundle({ dataDir, outDir });
    expect(exitCode).toBe(0);
    expect(report.includedFiles).toBe(1); // 仅 bundle-meta.json
    expect(report.sha256Hex).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('含 config.json + sessions/*.json + traces.jsonl + logs/x.jsonl → 全部包含', async () => {
    writeFileSync(
      join(dataDir, 'config.json'),
      '{"activeProfile":"default","profiles":{"default":{"provider":"mock","baseUrl":"x","apiKey":null,"model":"gpt","dataDir":null}}}',
      'utf-8',
    );
    const sessionsDir = join(dataDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(sessionsDir, 's1.json'), '{"runId":"r1"}', 'utf-8');
    writeFileSync(join(sessionsDir, 's2.json'), '{"runId":"r2"}', 'utf-8');
    writeFileSync(join(dataDir, 'traces.jsonl'), '{"ts":1}\n', 'utf-8');
    const logsDir = join(dataDir, 'logs');
    mkdirSync(logsDir, { recursive: true });
    writeFileSync(join(logsDir, 'app.log'), 'log line 1\nlog line 2\n', 'utf-8');

    const { report, exitCode } = await runExportBundle({ dataDir, outDir });
    expect(exitCode).toBe(0);
    // config + s1 + s2 + traces + log + bundle-meta = 6
    expect(report.includedFiles).toBe(6);
    expect(report.bytes).toBeGreaterThan(0);
  });

  it('secrets.json / secret.key 被排除（§11.6 / §15.5）', async () => {
    const sessionsDir = join(dataDir, 'sessions');
    mkdirSync(sessionsDir, { recursive: true });
    writeFileSync(join(sessionsDir, 'secrets.json'), '{"should":"never appear"}', 'utf-8');
    writeFileSync(join(sessionsDir, 'secret.key'), 'fake-key', 'utf-8');
    writeFileSync(join(sessionsDir, 's1.json'), '{"runId":"r1"}', 'utf-8');

    const { report } = await runExportBundle({ dataDir, outDir });
    // s1.json + bundle-meta.json = 2（secrets.json + secret.key 被排除）
    expect(report.includedFiles).toBe(2);

    // 反向验证：解 gzip → 扫 tar 文本 → 文件名清单
    const gz = readFileSync(report.outPath);
    const tarText = gunzipSync(gz).toString('utf-8');
    expect(tarText).toContain('sessions/s1.json');
    expect(tarText).not.toContain('secrets.json');
    expect(tarText).not.toContain('secret.key');
    expect(tarText).toContain('bundle-meta.json');
  });

  it('OPENAI_API_KEY 字符串被 REDACTED', async () => {
    writeFileSync(
      join(dataDir, 'config.json'),
      '{"activeProfile":"default","profiles":{"default":{"provider":"openai_compatible","baseUrl":"https://api.openai.com","apiKey":"sk-test-abc-123-xyz","model":"gpt","dataDir":null}}}',
      'utf-8',
    );

    const { report } = await runExportBundle({ dataDir, outDir });
    const gz = readFileSync(report.outPath);
    const tar = gunzipSync(gz).toString('utf-8');
    expect(tar).toContain('REDACTED');
    expect(tar).not.toContain('sk-test-abc-123-xyz');
    // JSON 路径用 "apiKey": "..." 形态，正则抓的是 "apiKey"，所以 redactedFields 含 apiKey
    expect(report.redactedFields).toContain('apiKey');
  });

  it('bundle 输出是 gzip 格式（magic 0x1f 0x8b）', async () => {
    const { report } = await runExportBundle({ dataDir, outDir });
    const gz = readFileSync(report.outPath);
    expect(gz[0]).toBe(0x1f);
    expect(gz[1]).toBe(0x8b);
  });

  it('outDir 自动创建', async () => {
    const fresh = join(outDir, 'nested');
    const { report } = await runExportBundle({ dataDir, outDir: fresh });
    expect(report.outPath.startsWith(fresh)).toBe(true);
  });
});

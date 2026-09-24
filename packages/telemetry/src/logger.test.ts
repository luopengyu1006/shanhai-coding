import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { Logger } from './logger.ts';

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), 'shanhai-log-'));
}

describe('Logger', () => {
  it('writes JSONL with redact applied to secret-like fields', () => {
    const dir = tempDir();
    try {
      const filePath = join(dir, 'shanhai-test.log');
      const log = new Logger({ filePath, redactKeys: [], retentionDays: 14, minLevel: 'debug' });
      log.info('hello', { apiKey: 'sk-secret', count: 1 });
      log.warn('careful', { token: 'abc' });
      const content = readFileSync(filePath, 'utf-8');
      const lines = content.trim().split('\n');
      expect(lines.length).toBe(2);
      expect(content).toContain('[REDACTED]');
      expect(content).not.toContain('sk-secret');
      expect(content).not.toContain('"token":"abc"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('respects minLevel filter', () => {
    const dir = tempDir();
    try {
      const filePath = join(dir, 'shanhai-test.log');
      const log = new Logger({ filePath, redactKeys: [], retentionDays: 14, minLevel: 'warn' });
      log.debug('d');
      log.info('i');
      log.warn('w');
      log.error('e');
      const lines = readFileSync(filePath, 'utf-8').trim().split('\n');
      expect(lines.length).toBe(2);
      expect(lines[0]).toContain('"level":"warn"');
      expect(lines[1]).toContain('"level":"error"');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('gc removes files older than retention window', () => {
    const dir = tempDir();
    try {
      const oldFile = join(dir, 'shanhai-2020-01-01.log');
      const recentFile = join(dir, 'shanhai-2099-01-01.log');
      const fs = require('node:fs') as typeof import('node:fs');
      fs.writeFileSync(oldFile, 'old');
      fs.writeFileSync(recentFile, 'new');
      fs.utimesSync(oldFile, new Date('2020-01-02'), new Date('2020-01-02'));
      const log = new Logger({
        filePath: join(dir, 'shanhai-current.log'),
        redactKeys: [],
        retentionDays: 30,
      });
      const removed = log.gc();
      expect(removed).toBeGreaterThanOrEqual(1);
      expect(existsSync(oldFile)).toBe(false);
      expect(existsSync(recentFile)).toBe(true);
      void readdirSync;
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

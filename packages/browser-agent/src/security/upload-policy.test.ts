import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { isBrowserAgentError } from '../util/errors.ts';
import { UploadPolicy } from './upload-policy.ts';

describe('UploadPolicy', () => {
  let root: string;
  let allowedDir: string;
  let outsideDir: string;
  let insideFile: string;
  let outsideFile: string;

  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'codel-upload-'));
    allowedDir = join(root, 'allowed');
    outsideDir = join(root, 'outside');
    await mkdir(allowedDir, { recursive: true });
    await mkdir(outsideDir, { recursive: true });
    insideFile = join(allowedDir, 'report.pdf');
    outsideFile = join(outsideDir, 'secret.txt');
    await writeFile(insideFile, 'ok', 'utf8');
    await writeFile(outsideFile, 'no', 'utf8');
  });

  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  it('denies everything when no directory is configured', () => {
    const policy = new UploadPolicy([]);
    expect(policy.enabled).toBe(false);
    try {
      policy.assertAllowed([insideFile]);
      expect.unreachable('should throw');
    } catch (error) {
      expect(isBrowserAgentError(error) && error.code).toBe('UPLOAD_BLOCKED');
    }
  });

  it('allows files inside the whitelist', () => {
    const policy = new UploadPolicy([allowedDir]);
    expect(() => policy.assertAllowed([insideFile])).not.toThrow();
  });

  it('denies files outside the whitelist with actionable details', () => {
    const policy = new UploadPolicy([allowedDir]);
    try {
      policy.assertAllowed([outsideFile]);
      expect.unreachable('should throw');
    } catch (error) {
      expect(isBrowserAgentError(error) && error.code).toBe('UPLOAD_BLOCKED');
      if (isBrowserAgentError(error)) {
        const violations = error.details?.['violations'] as Array<{ file: string; reason: string }>;
        expect(violations.length).toBe(1);
        expect(violations[0]?.reason).toContain('allowedUploadDirs');
      }
    }
  });

  it('denies nonexistent files and empty lists', () => {
    const policy = new UploadPolicy([allowedDir]);
    expect(() => policy.assertAllowed([join(allowedDir, 'missing.pdf')])).toThrow();
    expect(() => policy.assertAllowed([])).toThrow();
  });

  it('matching is case-insensitive on win32 only', () => {
    if (process.platform !== 'win32') return;
    const policy = new UploadPolicy([allowedDir.toUpperCase()]);
    expect(() => policy.assertAllowed([insideFile])).not.toThrow();
  });
});

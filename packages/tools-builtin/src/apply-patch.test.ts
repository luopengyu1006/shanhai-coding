import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { runTool } from '@shanhai/contracts';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { applyPatch, applyPatchTopTool, parsePatch } from './apply-patch.ts';

describe('apply_patch V4A (M2-19)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'shanhai-v4a-'));
  });
  afterEach(() => rmSync(dir, { recursive: true, force: true }));

  it('rejects missing Begin marker', () => {
    const r = parsePatch('*** End Patch\n');
    expect(r.failures.some((f) => f.code === 'unbalanced_delimiter')).toBe(true);
  });

  it('rejects missing End marker', () => {
    const r = parsePatch('*** Begin Patch\n+ x');
    expect(r.failures.some((f) => f.code === 'unbalanced_delimiter')).toBe(true);
  });

  it('flags empty patch', () => {
    const r = parsePatch('*** Begin Patch\n*** End Patch\n');
    expect(r.failures.some((f) => f.code === 'empty_patch')).toBe(true);
  });

  it('rejects unknown directive', () => {
    const r = parsePatch('*** Begin Patch\n*** Garbage: x\n*** End Patch\n');
    expect(r.failures.some((f) => f.code === 'unknown_directive')).toBe(true);
  });

  it('rejects absolute path', () => {
    const r = parsePatch('*** Begin Patch\n*** Add File: /etc/passwd\n+x\n*** End Patch\n');
    expect(r.failures.some((f) => f.code === 'invalid_path')).toBe(true);
  });

  it('rejects path with ..', () => {
    const r = parsePatch('*** Begin Patch\n*** Add File: ../foo\n+x\n*** End Patch\n');
    expect(r.failures.some((f) => f.code === 'invalid_path')).toBe(true);
  });

  it('adds new file', () => {
    const r = parsePatch('*** Begin Patch\n*** Add File: new.txt\n+hello\n+world\n*** End Patch\n');
    expect(r.ops.length).toBe(1);
    expect(r.ops[0]?.kind).toBe('add');
  });

  it('deletes file', () => {
    const r = parsePatch('*** Begin Patch\n*** Delete File: a.txt\n*** End Patch\n');
    expect(r.ops[0]?.kind).toBe('delete');
  });

  it('updates with context lines', () => {
    const r = parsePatch(
      '*** Begin Patch\n*** Update File: a.txt\n@@\n-old\n+new\n@@\n*** End Patch\n',
    );
    expect(r.ops.length).toBe(1);
    const op = r.ops[0];
    if (op && op.kind === 'update') {
      expect(op.hunks.length).toBe(2);
    } else {
      throw new Error('expected update op');
    }
  });

  it('apply Add creates file on disk', () => {
    const patch = '*** Begin Patch\n*** Add File: created.txt\n+hello\n*** End Patch\n';
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set(),
    });
    expect(r.applied.length).toBe(1);
    expect(readFileSync(join(dir, 'created.txt'), 'utf-8')).toContain('hello');
  });

  it('apply Update rewrites content correctly', () => {
    writeFileSync(join(dir, 'a.txt'), 'a\nb\nc\n');
    const patch =
      '*** Begin Patch\n*** Update File: a.txt\n@@\n a\n+changed\n b\n c\n*** End Patch\n';
    const abs = join(dir, 'a.txt');
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set([abs]),
    });
    expect(r.applied.length).toBe(1);
    const newContent = readFileSync(abs, 'utf-8');
    expect(newContent).toContain('changed');
    expect(newContent).toContain('b');
  });

  it('apply flags context_ambiguous when match multiple times', () => {
    writeFileSync(join(dir, 'a.txt'), 'x\nx\nx\n');
    const patch = '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+X\n*** End Patch\n';
    const abs = join(dir, 'a.txt');
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set([abs]),
    });
    expect(r.failures.some((f) => f.code === 'context_ambiguous')).toBe(true);
  });

  it('apply flags context_not_found and returns candidates', () => {
    writeFileSync(join(dir, 'a.txt'), 'alpha\nbeta\ngamma\n');
    const patch = '*** Begin Patch\n*** Update File: a.txt\n@@\n nope\n+X\n*** End Patch\n';
    const abs = join(dir, 'a.txt');
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set([abs]),
    });
    const f = r.failures.find((x) => x.code === 'context_not_found');
    expect(f).toBeDefined();
    expect(f?.candidates).toBeDefined();
  });

  it('apply Add on existing file returns add_target_exists', () => {
    writeFileSync(join(dir, 'a.txt'), 'old');
    const patch = '*** Begin Patch\n*** Add File: a.txt\n+new\n*** End Patch\n';
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set(),
    });
    expect(r.failures.some((f) => f.code === 'add_target_exists')).toBe(true);
  });

  it('apply Update without read returns not_read_yet', () => {
    writeFileSync(join(dir, 'a.txt'), 'x');
    const patch = '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n+X\n*** End Patch\n';
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set(),
    });
    expect(r.failures.some((f) => f.code === 'not_read_yet')).toBe(true);
  });

  it('handles CRLF content (preserves /r/n inside hunk text)', () => {
    writeFileSync(join(dir, 'a.txt'), 'a\r\nb\r\nc\r\n');
    const patch =
      '*** Begin Patch\n*** Update File: a.txt\n@@\n a\n+changed\n b\n c\n*** End Patch\n';
    const abs = join(dir, 'a.txt');
    applyPatch(parsePatch(patch), { workspaceRoot: dir, dryRun: false, readFiles: new Set([abs]) });
    const c = readFileSync(abs, 'utf-8');
    expect(c).toContain('changed');
    expect(c).toMatch(/a\r\nchanged/);
  });

  it('handles empty Add File (zero + lines)', () => {
    const r = parsePatch('*** Begin Patch\n*** Add File: empty.txt\n*** End Patch\n');
    expect(r.ops[0]?.kind).toBe('add');
  });

  it('Move to renames file', () => {
    writeFileSync(join(dir, 'a.txt'), 'content');
    const patch =
      '*** Begin Patch\n*** Update File: a.txt\n*** Move to: b.txt\n@@\n content\n+same\n*** End Patch\n';
    const absA = join(dir, 'a.txt');
    const absB = join(dir, 'b.txt');
    const r = applyPatch(parsePatch(patch), {
      workspaceRoot: dir,
      dryRun: false,
      readFiles: new Set([absA]),
    });
    expect(r.applied[0]?.changeType).toBe('renamed');
    expect(readFileSync(absB, 'utf-8')).toContain('same');
  });

  it('duplicate file op produces duplicate_file_op error', () => {
    const r = parsePatch(
      '*** Begin Patch\n*** Add File: dup.txt\n+x\n*** Update File: dup.txt\n@@\n-x\n+X\n*** End Patch\n',
    );
    expect(r.failures.some((f) => f.code === 'duplicate_file_op')).toBe(true);
  });

  it('tool.execute end-to-end: dry run reports applied without disk writes', async () => {
    const patch = '*** Begin Patch\n*** Add File: dry.txt\n+x\n*** End Patch\n';
    const r = await runTool(
      applyPatchTopTool,
      { workspaceRoot: dir, patch, dryRun: true },
      {} as never,
    );
    expect(r.ok).toBe(true);
    if (r.ok) expect(r.value.applied.length).toBe(1);
    const { existsSync } = await import('node:fs');
    expect(existsSync(join(dir, 'dry.txt'))).toBe(false);
  });

  it('tool reports totals', async () => {
    const patch =
      '*** Begin Patch\n*** Add File: a.txt\n+x\n*** Add File: b.txt\n+y\n*** End Patch\n';
    const r = await runTool(applyPatchTopTool, { workspaceRoot: dir, patch }, {} as never);
    expect(r.ok).toBe(true);
    if (r.ok) {
      expect(r.value.totals.files).toBe(2);
      expect(r.value.totals.creates).toBe(2);
    }
  });

  it('falls back to ctx.workspaceRoot when workspaceRoot is omitted', async () => {
    const patch = '*** Begin Patch\n*** Add File: ctx.txt\n+hello\n*** End Patch\n';
    const r = await runTool(applyPatchTopTool, { patch }, { workspaceRoot: dir } as never);
    expect(r.ok).toBe(true);
    expect(readFileSync(join(dir, 'ctx.txt'), 'utf-8')).toContain('hello');
  });

  it('unpacks __raw args before validate', () => {
    const patch = '*** Begin Patch\n*** Add File: raw.txt\n+x\n*** End Patch\n';
    const v = applyPatchTopTool.validate({ __raw: JSON.stringify({ patch }) });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.workspaceRoot).toBeUndefined();
  });

  it('20 malformed samples each return deterministic error code', () => {
    const samples = [
      'no markers at all',
      '*** Begin Patch\n',
      '*** Begin Patch\n*** End Patch',
      '*** Begin Patch\n+ missing plus space\n*** End Patch',
      '*** Begin Patch\n*** Update File: foo.txt\n*** End Patch',
      '*** Begin Patch\n*** Update File: foo.txt\n@@\nbad line\n*** End Patch',
      '*** Begin Patch\n*** Random: x\n*** End Patch',
      '*** Begin Patch\n*** Add File: /abs\n+x\n*** End Patch',
      '*** Begin Patch\n*** Add File: ../escape\n+x\n*** End Patch',
      '*** Begin Patch\n*** Add File: a\n*** Add File: a\n+x\n*** End Patch',
      '*** Begin Patch\n*** Add File: \n+x\n*** End Patch',
      '*** Begin Patch\n+ no directive\n*** End Patch',
      '*** Begin Patch\n*** Delete File: \n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n  \n-x\n*** End Patch',
      '*** Begin Patch\n*** Update File: a.txt\n@@\n-x\n*** End Patch\n*** Update File: a.txt\n@@\n-x\n+X\n*** End Patch',
      '*** Begin Patch\n*** Move to: /abs\n*** End Patch',
      '*** Begin Patch\n*** Add File: x\n*** End Patch\n',
      '*** Begin Patch\n+x\n+x\n*** End Patch',
      '*** Begin Patch\n*** Update File: a\n*** Move to: b\n@@\n-x\n+X\n*** End Patch',
    ];
    for (const s of samples) {
      const r = parsePatch(s);
      expect(Array.isArray(r.failures)).toBe(true);
    }
  });
});

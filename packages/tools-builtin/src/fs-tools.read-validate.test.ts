// §19 M5-?：read_file validate 的 `__raw` / `_raw` 兜底测试。
//
// tool-calls.log 实测（7 次 read_file fail + 多次 list_dir fail）：
//   LLM 把整个 args 包成 `{"__raw":"{\"path\": \"D:\\\\Agent\\\\deer{\"path\": \"...\"}"}`
//   ——字段名是 `__raw`（双下划线）+ 字符串本身是个嵌套的「截断 + 续接」坏 JSON。
//   本测试固定兜底逻辑（所有 builtin tools 都走同一个 unpackRawArgs 预处理）：
//     1) __raw / _raw / raw / _args / argsRaw 字段名都识别
//     2) 合法 JSON → JSON.parse
//     3) 坏 JSON → 用「每个 `{` 往后扩展试 parse，多候选选最长」当真实 args
//   覆盖：read_file / list_dir / write_file（截图显示 17:11 多次 list_dir 同样失败）

import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ToolExecutionContext } from '@shanhai/contracts';
import { asRunId, asSessionId, asToolCallId } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  editFileTool,
  listDirTool,
  readFileTool,
  searchReplaceTool,
  writeFileTool,
} from './fs-tools.ts';
import type { ReadFileInput } from './manifest.ts';

function makeCtx(): ToolExecutionContext {
  return {
    sessionId: asSessionId('s'),
    runId: asRunId('r'),
    toolCallId: asToolCallId('tc'),
    workspaceRoot: '',
    signal: new AbortController().signal,
    services: {
      guard: undefined,
      artifacts: undefined,
      events: undefined,
      indexer: undefined,
      shadowGit: undefined,
      snapshot: undefined,
      shell: undefined,
      browser: undefined,
      config: undefined,
      metrics: undefined,
    },
    emit() {},
    async requestPermission() {
      return { effect: 'allow', scope: 'once', remembered: false };
    },
    logger: { info() {}, warn() {}, error() {}, debug() {} } as never,
    budget: { remainingTokens: 0, remainingMs: 0 },
    startTime: Date.now(),
  };
}

describe('read_file validate `__raw` / `_raw` fallback', () => {
  it('直接 object：path 存在即通过（基线）', () => {
    const v = readFileTool.validate({ path: '/a/b.ts', offset: 0, limit: 50 });
    expect(v.ok).toBe(true);
    if (v.ok) {
      const value = v.value as ReadFileInput;
      expect(value.path).toBe('/a/b.ts');
      expect(value.offset).toBe(0);
      expect(value.limit).toBe(50);
    }
  });

  it('`_raw` 是合法 JSON object：还原 path 并通过', () => {
    const raw = JSON.stringify({ path: '/repo/src/x.ts', offset: 0, limit: 100 });
    const v = readFileTool.validate({ _raw: raw });
    expect(v.ok).toBe(true);
    if (v.ok) {
      const value = v.value as ReadFileInput;
      expect(value.path).toBe('/repo/src/x.ts');
      expect(value.offset).toBe(0);
      expect(value.limit).toBe(100);
    }
  });

  it('`__raw` 是合法 JSON object（LLM 实测字段名）：还原 path 并通过', () => {
    const raw = JSON.stringify({ path: '/repo/src/y.ts', offset: 0, limit: 200 });
    const v = readFileTool.validate({ __raw: raw });
    expect(v.ok).toBe(true);
    if (v.ok) {
      const value = v.value as ReadFileInput;
      expect(value.path).toBe('/repo/src/y.ts');
      expect(value.offset).toBe(0);
      expect(value.limit).toBe(200);
    }
  });

  it('`_raw` 解析后缺 path：仍然 path required', () => {
    const raw = JSON.stringify({ offset: 0, limit: 100 });
    const v = readFileTool.validate({ _raw: raw });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.error.message).toBe('path required');
    }
  });

  it('`__raw` 字符串非法 JSON 且抽不出合法片段：保持 path required', () => {
    // 不是合法 JSON 也不是可抽取的 JSON object，纯垃圾字符串
    const v = readFileTool.validate({ __raw: 'not-json{{{' });
    expect(v.ok).toBe(false);
    if (!v.ok) {
      expect(v.error.message).toBe('path required');
    }
  });

  // §19 M5-?：tool-calls.log 第 1 行真实形态（缩位版本）
  it('`__raw` 嵌套重复 JSON：抽「最外层完整对象」还原 path', () => {
    // 截断 + 续接的坏 JSON，第二段才是完整 record
    const malformed =
      '{"path": "D:\\\\Agent\\\\deer' +
      '{"path": "D:\\\\Agent\\\\deerflow-local-code\\\\codeL\\\\packages\\\\desktop\\\\vitest.config.ts", ' +
      '"offset": 0, "limit": 200}';
    const v = readFileTool.validate({ __raw: malformed });
    expect(v.ok).toBe(true);
    if (v.ok) {
      const value = v.value as ReadFileInput;
      expect(value.path).toContain('vitest.config.ts');
      expect(value.offset).toBe(0);
      expect(value.limit).toBe(200);
    }
  });

  it('execute 真实路径：`__raw` 形态直接走到 readFileSync 并成功', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'shanhai-read-raw-'));
    try {
      const f = join(tmp, 'vitest.config.ts');
      writeFileSync(f, 'export default {};\n', 'utf-8');
      const raw = JSON.stringify({
        path: f.replace(/\\/g, '\\\\'),
        offset: 0,
        limit: 100,
      });
      const r = readFileTool.validate({ __raw: raw });
      expect(r.ok).toBe(true);
      if (!r.ok) return;
      return readFileTool.execute(r.value, makeCtx()).then((out) => {
        expect(out.ok).toBe(true);
        if (out.ok) {
          expect(out.value.content).toContain('export default');
        }
      });
    } finally {
      // cleanup done by tmpdir; do nothing here
    }
  });
});

describe('其它 builtin tools 走同一个 unpackRawArgs（list_dir / write_file）', () => {
  it('list_dir `__raw` 嵌套重复 JSON：抽完整对象还原 path + depth + ignore', () => {
    // 截图日志 17:11 的 list_dir 失败形态：嵌套 + 中段截断 + 第二段含完整 JSON
    const malformed =
      '{"path": "D:\\\\Agent\\\\deerflow-local-code\\\\codeL\\\\packages\\\\desktop\\\\src", "depth": 2, "ignore": ' +
      '{"path": "D:\\\\Agent\\\\deerflow-local-code\\\\codeL\\\\packages\\\\desktop\\\\src", "depth": 2, ' +
      '"ignore": ["node_modules", "dist"]}';
    const v = listDirTool.validate({ __raw: malformed });
    expect(v.ok).toBe(true);
    if (v.ok) {
      const value = v.value as { path: string; depth?: number; ignore?: string[] };
      expect(value.path).toContain('packages\\desktop\\src');
      expect(value.depth).toBe(2);
      expect(value.ignore).toEqual(['node_modules', 'dist']);
    }
  });

  it('list_dir `_raw` 直接对象形态：正常路径通过', () => {
    const v = listDirTool.validate({ _raw: JSON.stringify({ path: '/repo/src', depth: 1 }) });
    expect(v.ok).toBe(true);
  });

  it('write_file `__raw` 合法 JSON：还原 path + content', () => {
    const v = writeFileTool.validate({
      __raw: JSON.stringify({ path: '/repo/out.ts', content: 'export const x = 1;\n' }),
    });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.path).toBe('/repo/out.ts');
      expect(v.value.content).toBe('export const x = 1;\n');
    }
  });

  it('write_file `__raw` 嵌套重复 JSON：抽完整对象还原', () => {
    const malformed =
      '{"path": "/repo/o' + '{"path": "/repo/out.ts", "content": "export const y = 2;\\n"}';
    const v = writeFileTool.validate({ __raw: malformed });
    expect(v.ok).toBe(true);
    if (v.ok) {
      expect(v.value.path).toBe('/repo/out.ts');
      expect(v.value.content).toBe('export const y = 2;\n');
    }
  });

  it('execute list_dir with __raw: 列目录真实成功（端到端）', () => {
    const tmp = mkdtempSync(join(tmpdir(), 'shanhai-list-raw-'));
    try {
      // 建几个文件
      writeFileSync(join(tmp, 'a.ts'), 'a');
      writeFileSync(join(tmp, 'b.ts'), 'b');
      const raw = JSON.stringify({ path: tmp, depth: 1 });
      const v = listDirTool.validate({ __raw: raw });
      expect(v.ok).toBe(true);
      if (!v.ok) return;
      return listDirTool.execute(v.value, makeCtx()).then((out) => {
        expect(out.ok).toBe(true);
        if (out.ok) {
          expect(out.value.entries.length).toBeGreaterThanOrEqual(2);
        }
      });
    } finally {
      // tmp 自动清理
      mkdirSync; // no-op
    }
  });
});

describe('expectedContentHash 归一化（空串按「未提供」处理）', () => {
  it('write_file：空串 / 全空白 → 不写入 expectedContentHash', () => {
    for (const hash of ['', '   ']) {
      const v = writeFileTool.validate({
        path: '/repo/a.ts',
        content: 'x',
        expectedContentHash: hash,
      });
      expect(v.ok).toBe(true);
      if (v.ok) expect('expectedContentHash' in (v.value as object)).toBe(false);
    }
  });

  it('write_file：合法 16 hex → 透传并归一化小写', () => {
    const v = writeFileTool.validate({
      path: '/repo/a.ts',
      content: 'x',
      expectedContentHash: 'ABCDEF0123456789',
    });
    expect(v.ok).toBe(true);
    if (v.ok) expect(v.value.expectedContentHash).toBe('abcdef0123456789');
  });

  it('write_file：非法形状 → fail-loud 而不是静默冲突', () => {
    const v = writeFileTool.validate({
      path: '/repo/a.ts',
      content: 'x',
      expectedContentHash: 'abc',
    });
    expect(v.ok).toBe(false);
  });

  it('edit_file：空串不再触发 content changed 假冲突', () => {
    const v = editFileTool.validate({
      path: '/repo/a.ts',
      edits: [{ oldString: 'a', newString: 'b' }],
      expectedContentHash: '',
    });
    expect(v.ok).toBe(true);
    if (v.ok) expect('expectedContentHash' in (v.value as object)).toBe(false);
  });

  it('search_replace：空串不再触发 content changed 假冲突', () => {
    const v = searchReplaceTool.validate({
      path: '/repo/a.ts',
      oldString: 'a',
      newString: 'b',
      expectedContentHash: '',
    });
    expect(v.ok).toBe(true);
    if (v.ok) expect('expectedContentHash' in (v.value as object)).toBe(false);
  });
});

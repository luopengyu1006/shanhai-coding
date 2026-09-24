#!/usr/bin/env node
import { execSync } from 'node:child_process';
/**
 * 替换所有 tools-builtin 测试文件中 `xxxTool.run(input, ctx)` → `runTool(xxxTool, input, ctx)`
 * 替换模式: 标识符.run( → runTool(标识符,
 *
 * 只替换 .ts 文件
 */
import { readFileSync, writeFileSync } from 'node:fs';

const root = 'packages/tools-builtin/src';
const files = execSync(
  `powershell -Command "Get-ChildItem -Path '${root}' -Filter '*.test.ts' -Recurse | Select-Object -ExpandProperty FullName"`,
  { encoding: 'utf8' },
)
  .split('\n')
  .map((s) => s.trim())
  .filter(Boolean);

let _totalReplacements = 0;
for (const file of files) {
  const original = readFileSync(file, 'utf8');
  // 匹配: identifier.run( → runTool(identifier,
  // identifier 形如 [a-zA-Z_$][a-zA-Z0-9_$]*
  const replaced = original.replace(/(\b[a-zA-Z_$][a-zA-Z0-9_$]*)\.run\(/g, (_match, ident) => {
    if (ident === 'runTool') return _match;
    return `runTool(${ident}, `;
  });
  if (replaced !== original) {
    writeFileSync(file, replaced);
    const count = (original.match(/(\b[a-zA-Z_$][a-zA-Z0-9_$]*)\.run\(/g) ?? []).length;
    _totalReplacements += count;
  }
}

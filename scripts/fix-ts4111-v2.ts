#!/usr/bin/env node
import { execSync } from 'node:child_process';
/**
 * 更全面地修复 TS4111：对所有 `as Record<string, unknown>` 之后的变量做 .prop → ['prop'] 替换。
 * 不区分分号或换行。
 */
import { readFileSync, writeFileSync } from 'node:fs';

const root = 'packages/tools-builtin/src';
const files = execSync(
  `powershell -Command "Get-ChildItem -Path '${root}' -Filter '*.ts' -Recurse | Where-Object { $_.Name -notmatch '\\\\.test\\\\.ts$' } | Select-Object -ExpandProperty FullName"`,
  { encoding: 'utf8' },
)
  .split('\n')
  .map((s) => s.trim())
  .filter(Boolean);

let _totalReplacements = 0;
for (const file of files) {
  const original = readFileSync(file, 'utf8');
  let updated = original;

  // 找出所有形如 `const xxx = something as Record<string, unknown>` 的变量名
  const matches = [
    ...updated.matchAll(
      /const\s+([a-zA-Z_$][a-zA-Z0-9_$]*)\s*=\s*[^;]+as\s+Record<string,\s*unknown>/g,
    ),
  ];
  const varNames = new Set(matches.map((m) => m[1]));

  // 还有 `as Record<string, unknown>` 临时 inline cast 也做处理（变量名推断）
  // 例如：const i = input as Record<string, unknown> | null
  const inlineMatches = [
    ...updated.matchAll(/\(\s*([a-zA-Z_$][a-zA-Z0-9_$]*)\s+as\s+Record<string,\s*unknown>/g),
  ];
  for (const _m of inlineMatches) {
    // 不处理 `(...).prop` 因为已经 cast 后类型变了
  }

  for (const v of varNames) {
    // 替换 `v.foo` 为 `v['foo']`
    const re = new RegExp(`\\b${v}\\.([a-zA-Z_$][a-zA-Z0-9_$]*)`, 'g');
    updated = updated.replace(re, (_full, prop) => `${v}['${prop}']`);
  }

  if (updated !== original) {
    writeFileSync(file, updated);
    _totalReplacements += varNames.size;
  }
}

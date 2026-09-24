#!/usr/bin/env node
import { execSync } from 'node:child_process';
/**
 * 修复 TS4111 错误：将所有 `obj.foo` 形式的 Record<string, unknown> 访问改为 `obj['foo']`
 * 不修改其他属性访问（包括正常接口的属性）。
 *
 * 启发式：
 *   - 在 `as Record<string, unknown>` 之后紧接着的访问大概率是索引访问
 *   - 对于函数体内的访问点也做替换
 *
 * 简化策略：对已知会有 `Record<string, unknown>` 模式的工具源文件整体替换。
 *   仅对 .ts 源文件（非 .test.ts）做替换。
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
  // 在 `as Record<string, unknown>` 后，对所有 `.identifier` 替换为 `['identifier']`
  // 仅限紧随 `as Record<string, unknown>` 之后的语句
  let updated = original;

  // 1) 替换 `i.foo` 模式（i 是 Record<string, unknown> 变量）
  // 找出所有 `as Record<string, unknown>` 后跟 `const i = ` 的引用，对 `i.<ident>` 替换
  updated = updated.replace(
    /\b([a-zA-Z_$][a-zA-Z0-9_$]*)\s+as\s+Record<string,\s*unknown>\s*([;,)\]])/g,
    (_match, ident) => `${ident} as Record<string, unknown>`,
  );

  // 2) 简单：找所有 `const i = input as Record<string, unknown>;` 之后的 `i.xxx` 替换为 `i['xxx']`
  // 替换整个文件中所有的 `const i = ...as Record<string, unknown>` 之后该 i. 开头的访问
  // 简化：直接对 `as Record<string, unknown>` 之前出现的变量名做全局替换
  const matches = [
    ...updated.matchAll(/([a-zA-Z_$][a-zA-Z0-9_$]*)\s+as\s+Record<string,\s*unknown>/g),
  ];
  const varNames = new Set(matches.map((m) => m[1]));

  for (const v of varNames) {
    // 替换 `v.foo` 为 `v['foo']`，但保留已知的非 Record 字段（如 v.foo 已知的接口字段）
    // 安全做法：只对 v.xxx 形式做替换（xxx 是 identifier）
    const re = new RegExp(`\\b${v}\\.([a-zA-Z_$][a-zA-Z0-9_$]*)`, 'g');
    updated = updated.replace(re, (_full, prop) => `${v}['${prop}']`);
  }

  if (updated !== original) {
    writeFileSync(file, updated);
    const count = (original.match(/as Record<string, unknown>/g) ?? []).length;
    _totalReplacements += count;
  }
}

#!/usr/bin/env node
import { execSync } from 'node:child_process';
/**
 * 修复 exactOptionalPropertyTypes 问题：
 * 对于每个 `return ok({ ..., field: xxx as string | undefined, ... })`，
 * 改为 `return ok({ ..., ...(field !== undefined ? { field } : {}), ... })`。
 *
 * 这需要逐个文件做，因为每个 validate 的结构都不一样。
 *
 * 简化方案：只对源码文件中的 validate 函数做处理，且只对 `as ... | undefined` 的字段做条件展开。
 */
import { readFileSync, writeFileSync } from 'node:fs';

const root = 'packages/tools-builtin/src';
const files = execSync(
  `powershell -Command "Get-ChildItem -Path '${root}' -Filter '*.ts' -Recurse | Where-Object { $_.Name -notmatch '\\\\.test\\\\.ts$' -and $_.Name -ne 'registry.ts' -and $_.Name -ne 'manifest.ts' } | Select-Object -ExpandProperty FullName"`,
  { encoding: 'utf8' },
)
  .split('\n')
  .map((s) => s.trim())
  .filter(Boolean);

let _totalReplacements = 0;
for (const file of files) {
  const original = readFileSync(file, 'utf8');
  let updated = original;

  // 模式：替换 `field: X as TYPE | undefined` 为 `...(field !== undefined ? { field: X as TYPE } : {})`
  // 但因为字段值是 `i['foo']` 形式，需要单独处理
  // 简化：用更通用的模式
  // 把 `field: X,` 其中 X 是 `... as TYPE | undefined` 转换为条件展开

  // 找到 validate 的 return ok({...}) 块
  const _validateReturnMatch = updated.match(/return\s+ok\(\{\s*([\s\S]+?)\s*\}\);\s*\},/);
  // 不够通用；改用逐行处理
  // 找到 ok({...}) 块，把每个 `field: X as TYPE | undefined` 行替换

  // 用 regex 替换 `field: SOMETHING as TYPE | undefined,`
  // 为 `...(SOMETHING !== undefined ? { field: SOMETHING as TYPE } : {}),`
  const regex = /(\w+):\s*(.+?)\s+as\s+([\w<>[\] |,]+)\s+\|\s*undefined,/g;
  updated = updated.replace(regex, (_match, field, expr, type) => {
    const safeExpr = expr.trim();
    return `...(${safeExpr} !== undefined ? { ${field}: ${safeExpr} as ${type} } : {}),`;
  });

  if (updated !== original) {
    writeFileSync(file, updated);
    const count = (original.match(/as [\w<>[\] |,]+\s+\|\s+undefined/g) ?? []).length;
    _totalReplacements += count;
  }
}

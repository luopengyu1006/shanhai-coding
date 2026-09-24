#!/usr/bin/env node
import { execSync } from 'node:child_process';
/**
 * 给所有测试文件添加 runTool import（如果还没有）。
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

for (const file of files) {
  const original = readFileSync(file, 'utf8');
  if (!original.includes('runTool(') || original.includes('import { runTool }')) continue;
  // 在 contracts import 中追加 runTool
  const updated = original.replace(
    /import\s+\{([^}]+)\}\s+from\s+['"]@shanhai\/contracts['"]/,
    (match, imports) => {
      if (imports.includes('runTool')) return match;
      const trimmed = imports.trim();
      return `import { ${trimmed}, runTool } from '@shanhai/contracts'`;
    },
  );
  if (updated !== original) {
    writeFileSync(file, updated);
  }
}

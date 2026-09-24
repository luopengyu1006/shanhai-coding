import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const repoRoot = process.cwd();

function walk(dir, files = []) {
  for (const entry of readdirSync(dir)) {
    const full = join(dir, entry);
    const stat = statSync(full);
    if (stat.isDirectory()) {
      if (entry === 'node_modules' || entry === 'dist' || entry === '.git') continue;
      walk(full, files);
    } else if (entry.endsWith('.ts') || entry.endsWith('.tsx')) {
      files.push(full);
    }
  }
  return files;
}

const allFiles = [...walk(join(repoRoot, 'packages')), ...walk(join(repoRoot, 'apps'))];

let _count = 0;
for (const file of allFiles) {
  const src = readFileSync(file, 'utf-8');
  // Replace from './foo.js' with from './foo'
  // But only for relative imports, not packages
  const newSrc = src.replace(/from\s+(['"])(\.{1,2}\/[^'"]+?)\.js\1/g, (_match, quote, path) => {
    _count++;
    return `from ${quote}${path}${quote}`;
  });
  if (newSrc !== src) {
    writeFileSync(file, newSrc, 'utf-8');
  }
}

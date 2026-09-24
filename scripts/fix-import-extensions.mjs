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

let _fixedCount = 0;

for (const file of allFiles) {
  const src = readFileSync(file, 'utf-8');
  // Match `from '...'` where ... doesn't end with .js or .ts or .tsx or @shanhai or node: or ./
  // We want to add .js to relative imports
  let changed = false;
  const newSrc = src.replace(/from\s+(['"])(\.{1,2}\/[^'"]+?)\1/g, (match, quote, path) => {
    // Skip if already has .js, .ts, .tsx, .css, .json, .mjs, .cjs
    if (/\.(js|ts|tsx|css|json|mjs|cjs|wasm|node)$/.test(path)) {
      return match;
    }
    changed = true;
    return `from ${quote}${path}.js${quote}`;
  });
  if (changed) {
    writeFileSync(file, newSrc, 'utf-8');
    _fixedCount++;
  }
}

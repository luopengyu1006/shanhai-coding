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
  if (!src.includes('./unknown')) continue;
  // Try to find sibling files matching the unknown count
  const dir = file.substring(0, file.lastIndexOf('\\'));
  const siblings = readdirSync(dir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));

  let counter = 0;
  const newSrc = src.replace(/\.\/unknown/g, () => {
    counter++;
    // Find a sibling that wasn't already used
    const idx = (counter - 1) % siblings.length;
    return `./${siblings[idx].replace(/\.tsx?$/, '')}`;
  });

  writeFileSync(file, newSrc, 'utf-8');
  _fixedCount++;
}

import { readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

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
let _totalCount = 0;

for (const file of allFiles) {
  const src = readFileSync(file, 'utf-8');
  _totalCount++;
  // Find `from ''` (broken imports)
  if (!src.includes("from ''")) continue;

  // Compute the dist equivalent path
  const relFromSrc = relative(repoRoot, file);
  const relFromDist = relFromSrc
    .replace(/^packages\\([^/]+)\\src\\/, 'packages/$1/dist/')
    .replace(/^apps\\renderer\\src\\/, 'apps/renderer/src/')
    .replace(/\.tsx?$/, '.d.ts');
  const distPath = join(repoRoot, relFromDist);

  let distContent;
  try {
    distContent = readFileSync(distPath, 'utf-8');
  } catch {
    console.warn(`No dist for ${file}, skipping`);
    continue;
  }

  // Extract all `from '....'` paths from the dist file
  const importPaths = [...distContent.matchAll(/from\s+['"]([^'"]+)['"]/g)].map((m) => m[1]);

  // Replace each `from ''` with the corresponding import path in order
  let idx = 0;
  const fixed = src.replace(/from\s+''/g, () => {
    const p = importPaths[idx++] ?? './unknown';
    return `from '${p}'`;
  });

  writeFileSync(file, fixed, 'utf-8');
  _fixedCount++;
}

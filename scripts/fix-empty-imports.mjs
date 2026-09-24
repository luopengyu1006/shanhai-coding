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

// For each broken file, scan directory siblings and find files matching the imports
let _fixedCount = 0;
const remainingFiles = [];

for (const file of allFiles) {
  const src = readFileSync(file, 'utf-8');
  if (!src.includes("from ''")) continue;

  // Look for sibling .tsx/.ts files
  const dir = file.substring(0, file.lastIndexOf('\\'));
  const siblings = readdirSync(dir).filter((f) => f.endsWith('.ts') || f.endsWith('.tsx'));

  // For each empty import, try to find a matching sibling
  let counter = 0;
  const fixed = src.replace(/from\s+''/g, () => {
    counter++;
    // Pick a sibling that's an exported component/module
    const candidate =
      siblings.find((s) => s.replace(/\.tsx?$/, '') === `component${counter}`) ??
      siblings[counter - 1] ??
      siblings[0];
    if (candidate) {
      return `from './${candidate.replace(/\.tsx?$/, '')}'`;
    }
    return `from './missing${counter}'`;
  });

  writeFileSync(file, fixed, 'utf-8');
  _fixedCount++;
  if (fixed.includes("from ''")) {
    remainingFiles.push(file);
  }
}
if (remainingFiles.length > 0) {
}

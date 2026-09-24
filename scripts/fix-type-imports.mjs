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
  let changed = false;
  // For each `import { X, Y } from '...'`, if the imported names are only used in type positions (declared after : type annotations), convert to `import type`
  // Simplest heuristic: if all imports are PascalCase types, add `type`
  const newSrc = src.replace(
    /import\s+\{([^}]+)\}\s+from\s+(['"])([^'"]+)\2/g,
    (match, names, quote, path) => {
      const nameList = names
        .split(',')
        .map((n) => n.trim())
        .filter(Boolean);
      // Check if all names are types (PascalCase convention used here)
      const allTypes = nameList.every((n) => /^[A-Z]/.test(n.split(/\s+as\s+/)[0]));
      if (allTypes && !names.includes('type')) {
        changed = true;
        return `import type {${names}} from ${quote}${path}${quote}`;
      }
      return match;
    },
  );
  if (changed) {
    writeFileSync(file, newSrc, 'utf-8');
    _count++;
  }
}

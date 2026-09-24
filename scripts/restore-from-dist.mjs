import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';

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
const failures = [];

for (const file of allFiles) {
  const src = readFileSync(file, 'utf-8');
  // Only process files that look broken (have empty imports or 'unknown' imports)
  if (!src.includes("from ''") && !src.includes('./unknown') && !src.includes('./missing'))
    continue;

  // Compute the corresponding dist .d.ts path
  const rel = relative(repoRoot, file).replace(/\\/g, '/');
  let distRel;
  if (rel.startsWith('packages/')) {
    // packages/foo/src/x.ts -> packages/foo/dist/x.d.ts
    distRel = rel
      .replace(/^packages\/([^/]+)\/src\//, 'packages/$1/dist/')
      .replace(/\.tsx?$/, '.d.ts');
  } else if (rel.startsWith('apps/renderer/src/')) {
    // renderer has no dist; skip
    continue;
  } else {
    continue;
  }

  const distPath = join(repoRoot, distRel);
  if (!existsSync(distPath)) {
    failures.push(file);
    continue;
  }

  const distContent = readFileSync(distPath, 'utf-8');

  // Get all `export ... from '...'` from dist (in order)
  const distImportRe = /(?:export\s+.*?\s+from|import\s+)\s+(['"])([^'"]+)\1/g;
  const distImports = [];
  let m;
  while ((m = distImportRe.exec(distContent)) !== null) {
    const p = m[2];
    // Convert .ts path to relative source path
    if (p.endsWith('.ts') || p.endsWith('.tsx')) {
      // It's a .ts path; convert to relative source
      const fromDir = dirname(distPath);
      let absPath = join(fromDir, p);
      // Normalize: strip .ts
      absPath = absPath.replace(/\.tsx?$/, '');
      // Compute relative to source file
      const sourceDir = dirname(file);
      const relPath = relative(sourceDir, absPath).replace(/\\/g, '/');
      // Strip .ts extension from .js (we're switching to .js style)
      distImports.push(`./${relPath}`);
    } else {
      distImports.push(p);
    }
  }

  // Replace each broken import in source with corresponding dist import
  let idx = 0;
  const newSrc = src
    .replace(/from\s+''/g, () => {
      const p = distImports[idx++];
      return p ? `from '${p}'` : `from ''`;
    })
    .replace(/from\s+['"]\.\/unknown['"]/g, () => {
      const p = distImports[idx++];
      return p ? `from '${p}'` : `from ''`;
    })
    .replace(/from\s+['"]\.\/missing\d+['"]/g, () => {
      const p = distImports[idx++];
      return p ? `from '${p}'` : `from ''`;
    });

  if (newSrc !== src) {
    writeFileSync(file, newSrc, 'utf-8');
    _fixedCount++;
  }
}
if (failures.length > 0) {
  failures.slice(0, 10).forEach((_f) => {});
}

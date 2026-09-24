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

// Read dist .d.ts to find exported names per file
function getExportsFromDist(distPath) {
  if (!existsSync(distPath)) return new Set();
  const content = readFileSync(distPath, 'utf-8');
  const exports = new Set();
  // Match: export (declare|interface|type|const|function|...) X
  const re =
    /export\s+(?:declare\s+)?(?:interface|type|const|function|class|enum|abstract\s+class|namespace)\s+(\w+)/g;
  let m;
  while ((m = re.exec(content)) !== null) {
    exports.add(m[1]);
  }
  // Match: export { A, B, C }
  const re2 = /export\s*\{([^}]+)\}/g;
  while ((m = re2.exec(content)) !== null) {
    m[1].split(',').forEach((n) => {
      const name = n
        .trim()
        .split(/\s+as\s+/)[0]
        .trim();
      if (name) exports.add(name);
    });
  }
  // Match: export * from ... (we'll add from source if needed)
  return exports;
}

// Compute the dist path for a source file
function srcToDist(srcPath) {
  const rel = relative(repoRoot, srcPath).replace(/\\/g, '/');
  if (rel.startsWith('packages/')) {
    return `${repoRoot}/${rel.replace(/^packages\/([^/]+)\/src\//, 'packages/$1/dist/').replace(/\.tsx?$/, '.d.ts')}`;
  }
  return null;
}

// For a given source file, find the correct relative path to import a name from
function findImportPath(srcFile, name) {
  const sourceDir = dirname(srcFile);
  // Search all files in the package that export `name`
  const pkgRoot = sourceDir.match(/packages[/\\][^/\\]+/)?.[0];
  if (!pkgRoot) return null;
  const fullPkgRoot = join(repoRoot, pkgRoot);
  const allPkgFiles = walk(fullPkgRoot);

  for (const file of allPkgFiles) {
    const distPath = srcToDist(file);
    if (!distPath || !existsSync(distPath)) continue;
    const exports = getExportsFromDist(distPath);
    if (exports.has(name)) {
      // Found! Compute relative path
      const rel = relative(dirname(srcFile), file)
        .replace(/\\/g, '/')
        .replace(/\.tsx?$/, '');
      return `./${rel}`;
    }
  }
  return null;
}

const allFiles = [...walk(join(repoRoot, 'packages')), ...walk(join(repoRoot, 'apps'))];

let _fixed = 0;
let _totalErrors = 0;

for (const file of allFiles) {
  const src = readFileSync(file, 'utf-8');
  let newSrc = src;
  let fileChanged = false;

  // Fix all `import { X, Y, Z } from 'path'` where X/Y/Z don't exist in path
  const importRe = /import\s+(?:type\s+)?\{([^}]+)\}\s+from\s+(['"])([^'"]+)\2/g;
  let m;
  while ((m = importRe.exec(src)) !== null) {
    const names = m[1]
      .split(',')
      .map((n) => n.trim())
      .filter(Boolean);
    const importPath = m[3];

    // Skip non-relative or shanhai imports
    if (!importPath.startsWith('.')) continue;

    // Resolve the actual file
    let resolvedFile = join(dirname(file), importPath);
    // Try with .ts, .tsx
    for (const ext of ['.ts', '.tsx', '/index.ts', '/index.tsx']) {
      if (existsSync(resolvedFile + ext)) {
        resolvedFile = resolvedFile + ext;
        break;
      }
      if (
        existsSync(resolvedFile + ext.replace('.ts', '.d.ts')) ||
        existsSync(resolvedFile + ext.replace('.tsx', '.d.ts'))
      ) {
        resolvedFile = resolvedFile + ext;
        break;
      }
    }
    if (!resolvedFile.endsWith('.ts') && !resolvedFile.endsWith('.tsx')) continue;

    const distPath = srcToDist(resolvedFile);
    if (!distPath) continue;
    const actualExports = getExportsFromDist(distPath);

    const missing = [];
    for (const name of names) {
      const cleanName = name.split(/\s+as\s+/)[0].trim();
      if (!actualExports.has(cleanName)) {
        missing.push(name);
      }
    }

    if (missing.length > 0) {
      _totalErrors += missing.length;
      // For each missing name, try to find the right import path
      const correctImports = new Map(); // path -> [names]
      for (const name of missing) {
        const cleanName = name.split(/\s+as\s+/)[0].trim();
        const correctPath = findImportPath(file, cleanName);
        if (correctPath) {
          if (!correctImports.has(correctPath)) correctImports.set(correctPath, []);
          correctImports.get(correctPath).push(name);
        }
      }

      if (correctImports.size > 0) {
        // Build replacement
        const oldImport = m[0];
        let newImportBlock = '';
        for (const [path, ns] of correctImports) {
          newImportBlock += `import { ${ns.join(', ')} } from '${path}.ts';\n`;
        }
        newSrc = newSrc.replace(oldImport, newImportBlock.trimEnd());
        fileChanged = true;
      }
    }
  }

  if (fileChanged) {
    writeFileSync(file, newSrc, 'utf-8');
    _fixed++;
  }
}

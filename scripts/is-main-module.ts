import { resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const CASE_INSENSITIVE_PLATFORMS = new Set(['win32', 'darwin']);

function normalizeSeparators(p: string): string {
  return p.replaceAll('\\', '/');
}

function samePath(a: string, b: string, platform: string): boolean {
  const na = normalizeSeparators(a);
  const nb = normalizeSeparators(b);
  if (na === nb) return true;
  if (!CASE_INSENSITIVE_PLATFORMS.has(platform)) return false;
  return na.toLowerCase() === nb.toLowerCase();
}

export function isMainModule(
  importMetaUrl: string,
  argv1: string | undefined,
  platform: string = process.platform,
): boolean {
  if (argv1 === undefined || argv1 === '') return false;
  let selfPath: string;
  try {
    selfPath = fileURLToPath(importMetaUrl);
  } catch {
    return false;
  }
  let entryPath: string;
  try {
    entryPath = resolve(argv1);
  } catch {
    return false;
  }
  if (samePath(selfPath, entryPath, platform)) return true;
  // 正确性论证：Windows 下 `file://${argv1}` 会产出 `file://D:\a\b.ts`，
  // 既非合法 file URL 也永不等于 `import.meta.url`，导致入口块被静默跳过。
  // 故必须双向归一化后再比：argv1 → 绝对路径 → file URL，与 import.meta.url 对齐。
  try {
    return importMetaUrl === pathToFileURL(entryPath).href;
  } catch {
    return false;
  }
}

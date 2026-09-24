import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { describe, expect, it } from 'vitest';
import { isMainModule } from './is-main-module';

const IS_WIN = process.platform === 'win32';
const SELF_PATH = join(process.cwd(), 'scripts', 'is-main-module.ts');
const OTHER_PATH = join(process.cwd(), 'scripts', 'ci-guard.ts');
const SELF_URL = pathToFileURL(SELF_PATH).href;

describe('isMainModule · 宿主原生路径（任意平台均确定性）', () => {
  it('匹配自身入口', () => {
    expect(isMainModule(SELF_URL, SELF_PATH)).toBe(true);
  });

  it('相对 argv1 按 cwd 解析后同样匹配', () => {
    expect(isMainModule(SELF_URL, join('scripts', 'is-main-module.ts'))).toBe(true);
  });

  it('不同文件不匹配', () => {
    expect(isMainModule(SELF_URL, OTHER_PATH)).toBe(false);
  });

  it('同目录下的前缀相似文件不匹配', () => {
    expect(isMainModule(SELF_URL, `${SELF_PATH}.bak`)).toBe(false);
  });
});

describe('isMainModule · 退化输入', () => {
  it('argv1 为 undefined 返回 false', () => {
    expect(isMainModule(SELF_URL, undefined)).toBe(false);
  });

  it('argv1 为空串返回 false', () => {
    expect(isMainModule(SELF_URL, '')).toBe(false);
  });

  it('import.meta.url 非 file URL 时返回 false 而不抛错', () => {
    expect(isMainModule('not-a-valid-url', SELF_PATH)).toBe(false);
  });

  it('import.meta.url 为空串返回 false', () => {
    expect(isMainModule('', SELF_PATH)).toBe(false);
  });
});

// 本用例是宿主无关的：它只比较字符串，直接钉死旧写法的缺陷本身。
// 旧写法为 `import.meta.url === 'file://' + process.argv[1]`，
// 在 Windows 上右侧是 `file://D:\a\b.ts`（既非合法 file URL，也永不等于左侧）。
describe('回归 · 旧写法（file:// 直接拼 argv1）在 Windows 路径形态下恒为假', () => {
  const windowsArgv1 = 'D:\\Agent\\repo\\scripts\\check-boundaries.ts';
  const windowsImportMetaUrl = 'file:///D:/Agent/repo/scripts/check-boundaries.ts';

  it('两侧永不相等 → 入口块被静默跳过 → 门禁假绿', () => {
    expect(windowsImportMetaUrl === `file://${windowsArgv1}`).toBe(false);
  });

  it('同一形态下 isMainModule 判定为真（win32 宿主）', () => {
    if (!IS_WIN) return;
    expect(isMainModule(windowsImportMetaUrl, windowsArgv1, 'win32')).toBe(true);
  });

  it('盘符大小写不同亦判定为真（win32 宿主）', () => {
    if (!IS_WIN) return;
    expect(isMainModule(windowsImportMetaUrl, windowsArgv1.toLowerCase(), 'win32')).toBe(true);
  });
});

describe.runIf(!IS_WIN)('isMainModule · POSIX 路径形态（非 Windows 宿主）', () => {
  const posixUrl = 'file:///repo/scripts/check-boundaries.ts';

  it('匹配同一脚本', () => {
    expect(isMainModule(posixUrl, '/repo/scripts/check-boundaries.ts', 'linux')).toBe(true);
  });

  it('不同脚本不匹配', () => {
    expect(isMainModule(posixUrl, '/repo/scripts/ci-guard.ts', 'linux')).toBe(false);
  });

  it('Windows 形态的 argv1 在 linux 下不匹配', () => {
    expect(isMainModule(posixUrl, 'D:\\repo\\scripts\\check-boundaries.ts', 'linux')).toBe(false);
  });

  it('macOS 大小写不敏感', () => {
    expect(isMainModule('file:///Repo/scripts/x.ts', '/repo/scripts/x.ts', 'darwin')).toBe(true);
  });

  it('linux 大小写敏感', () => {
    expect(isMainModule('file:///Repo/scripts/x.ts', '/repo/scripts/x.ts', 'linux')).toBe(false);
  });
});

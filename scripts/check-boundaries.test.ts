import { describe, expect, it } from 'vitest';
import { checkBoundaries } from './check-boundaries.js';

// QQ-0005 裁决（2026-09-24）：本轮只让门禁「说真话」，不修 telemetry ↔ kernel 的真循环。
// 故本文件由「零违规」断言改为**棘轮**断言：已知违规锁定为基线，新增违规立即失败，
// 修复后基线数下降亦视为通过（但须同步删减下方清单，否则第 3 个用例会提醒）。
const KNOWN_VIOLATIONS: readonly string[] = [
  "import | retrieval | forbidden import '@shanhai/providers'; allowed: [contracts, storage]",
  "import | telemetry | forbidden import '@shanhai/kernel'; allowed: [contracts]",
  "import | telemetry | forbidden import '@shanhai/providers'; allowed: [contracts]",
  "import | telemetry | forbidden import '@shanhai/storage'; allowed: [contracts]",
  "import | telemetry | forbidden import '@shanhai/tools-builtin'; allowed: [contracts]",
  "ts-ref | telemetry | tsconfig.json missing reference '../kernel' (imported but not declared in references)",
  "ts-ref | telemetry | tsconfig.json missing reference '../providers' (imported but not declared in references)",
  "ts-ref | telemetry | tsconfig.json missing reference '../storage' (imported but not declared in references)",
  "ts-ref | telemetry | tsconfig.json missing reference '../tools-builtin' (imported but not declared in references)",
  "pkg-dep | telemetry | package.json missing dependency '@shanhai/kernel' (imported but not declared)",
  "pkg-dep | telemetry | package.json missing dependency '@shanhai/providers' (imported but not declared)",
  "pkg-dep | telemetry | package.json missing dependency '@shanhai/storage' (imported but not declared)",
  "pkg-dep | telemetry | package.json missing dependency '@shanhai/tools-builtin' (imported but not declared)",
];

function actual(): string[] {
  return checkBoundaries().map((v) => `${v.kind} | ${v.pkg} | ${v.message}`);
}

describe('check-boundaries', () => {
  it('不出现 §3.2 白名单之外的新违规', () => {
    const known = new Set(KNOWN_VIOLATIONS);
    expect(actual().filter((v) => !known.has(v))).toEqual([]);
  });

  it('违规总数只减不增（棘轮）', () => {
    expect(actual().length).toBeLessThanOrEqual(KNOWN_VIOLATIONS.length);
  });

  it('基线清单不含已修好的陈旧条目（修完须同步删减）', () => {
    const live = new Set(actual());
    expect(KNOWN_VIOLATIONS.filter((v) => !live.has(v))).toEqual([]);
  });

  it('renderer 依赖 contracts 之外任何内部包即为严重缺陷（§3.2）', () => {
    expect(actual().filter((v) => v.includes(' | renderer | '))).toEqual([]);
  });
});

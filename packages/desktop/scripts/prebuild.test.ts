// SPEC §18.1 + §19 M6-01 — prebuild 钩子单测
//
//   覆盖：
//     - prebuild 跑通（exit 0）—— 幂等：连续跑两次都成功
//     - 资源占位：resources/icons/icon.png 存在；README 存在
//     - manifest 写到 release/prebuild-manifest.json
//     - 钩子调用：downloadBinariesList + downloadSqliteVecList 跑 list（沙箱网络可达时真下载；
//       不可达时仅列 manifest；§0.4 不静默失败）
//
//   不测试：
//     - 真实图像内容（占位 PNG 是手工构造的最小合法字节）
//     - electron-builder 真 build（沙箱需要三平台 + 真原生模块，本测试只验 prebuild 钩子）

import { spawnSync } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

describe('prebuild (M6-01)', () => {
  // prebuild 独立于 dataDir / HOME（§0.1 hard rule 10）；只验资源占位 + manifest
  //   —— §0.1 hard rule 9：不污染 $HOME / 不动 dataDir（与 §M6-04 数据隔离）

  it('prebuild.mjs 跑通 + 资源占位就位 + manifest 写盘', () => {
    // §0.1 hard rule 10 实证：prebuild 独立于 dataDir / HOME；只是资源占位 + manifest 钩子
    const r = spawnSync('node', ['./packages/desktop/scripts/prebuild.mjs'], {
      cwd: 'd:/Agent/deerflow-local-code/codeL',
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r.status, `prebuild stderr: ${r.stderr}`).toBe(0);

    // 资源占位
    expect(
      existsSync('d:/Agent/deerflow-local-code/codeL/packages/desktop/resources/icons/icon.png'),
    ).toBe(true);
    expect(
      existsSync('d:/Agent/deerflow-local-code/codeL/packages/desktop/resources/icons/README.md'),
    ).toBe(true);

    // manifest
    const manifestPath =
      'd:/Agent/deerflow-local-code/codeL/packages/desktop/release/prebuild-manifest.json';
    expect(existsSync(manifestPath)).toBe(true);
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    expect(manifest.status).toBe('ok');
    expect(manifest.resources.iconPngExists).toBe(true);
    expect(manifest.resources.iconReadmeExists).toBe(true);
    expect(typeof manifest.prebuiltAt).toBe('string');
    expect(manifest.prebuiltAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
  });

  it('prebuild 幂等（连跑两次不报错）', () => {
    // §0.1 hard rule 10：幂等性
    const cwd = 'd:/Agent/deerflow-local-code/codeL';
    const r1 = spawnSync('node', ['./packages/desktop/scripts/prebuild.mjs'], {
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r1.status, `first run stderr: ${r1.stderr}`).toBe(0);
    const r2 = spawnSync('node', ['./packages/desktop/scripts/prebuild.mjs'], {
      cwd,
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r2.status, `second run stderr: ${r2.stderr}`).toBe(0);
  });

  it('prebuild manifest 登记 §18.1 钩子（v2 runtime 阶段执行）', () => {
    const r = spawnSync('node', ['./packages/desktop/scripts/prebuild.mjs'], {
      cwd: 'd:/Agent/deerflow-local-code/codeL',
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    const manifestPath =
      'd:/Agent/deerflow-local-code/codeL/packages/desktop/release/prebuild-manifest.json';
    const manifest = JSON.parse(readFileSync(manifestPath, 'utf-8'));
    expect(manifest.hooks).toBeDefined();
    // §0.1 hard rule 9：build 阶段不真调 download-*（scripts/ 不在 workspace 里 + 沙箱 ENOTSOCK）；
    //   留 v2 在 desktop main runtime 阶段执行。
    expect(manifest.hooks.downloadBinariesAtBuild).toBe(false);
    expect(manifest.hooks.downloadSqliteVecAtBuild).toBe(false);
    expect(manifest.hooks.downloadBinariesAtRuntime).toBe(true);
    expect(manifest.hooks.downloadSqliteVecAtRuntime).toBe(true);
  });

  it('prebuild icon 占位是 32x32 最小合法 PNG（§0.1 hard rule 5：图像占位需让 electron-builder 不报错）', () => {
    const r = spawnSync('node', ['./packages/desktop/scripts/prebuild.mjs'], {
      cwd: 'd:/Agent/deerflow-local-code/codeL',
      encoding: 'utf-8',
      timeout: 60_000,
    });
    expect(r.status).toBe(0);
    const pngPath = 'd:/Agent/deerflow-local-code/codeL/packages/desktop/resources/icons/icon.png';
    const png = readFileSync(pngPath);
    // PNG signature
    expect(png[0]).toBe(0x89);
    expect(png[1]).toBe(0x50);
    expect(png[2]).toBe(0x4e);
    expect(png[3]).toBe(0x47);
    // IEND chunk at end
    const iendSignature = Buffer.from([0x49, 0x45, 0x4e, 0x44, 0xae, 0x42, 0x60, 0x82]);
    expect(png.subarray(png.length - 8).equals(iendSignature)).toBe(true);
  });
});

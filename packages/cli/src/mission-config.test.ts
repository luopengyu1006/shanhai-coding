// W4 mission 层：配置解析单测

import { mkdir, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { DEFAULT_MISSION_CONFIG, loadMissionConfig, MissionConfigError } from './mission-config.ts';

async function makeCwd(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'shanhai-mission-config-'));
}

async function writeConfig(cwd: string, content: string): Promise<void> {
  await mkdir(join(cwd, '.shanhai', 'mission'), { recursive: true });
  await writeFile(join(cwd, '.shanhai', 'mission', 'config.json'), content, 'utf8');
}

describe('mission config', () => {
  it('缺省文件 → humanGate=true、预算不限、模型回退', async () => {
    const cwd = await makeCwd();
    expect(await loadMissionConfig(cwd)).toEqual(DEFAULT_MISSION_CONFIG);
  });

  it('完整配置可解析', async () => {
    const cwd = await makeCwd();
    await writeConfig(
      cwd,
      JSON.stringify({
        humanGate: false,
        budget: { maxTokensPerTask: 1000, maxUsdPerTask: 0.5, maxWallSecPerTask: 60 },
        models: { planner: 'p', executor: 'e', repair: 'r' },
      }),
    );
    expect(await loadMissionConfig(cwd)).toEqual({
      humanGate: false,
      budget: { maxTokensPerTask: 1000, maxUsdPerTask: 0.5, maxWallSecPerTask: 60 },
      models: { planner: 'p', executor: 'e', repair: 'r' },
      phaseGates: {},
      guard: { protectManifests: true, extraFrozenPaths: [] },
    });
  });

  it('guard 配置可关闭清单保护并追加冻结路径', async () => {
    const cwd = await makeCwd();
    await writeConfig(
      cwd,
      JSON.stringify({ guard: { protectManifests: false, extraFrozenPaths: ['src/core'] } }),
    );
    const config = await loadMissionConfig(cwd);
    expect(config.guard).toEqual({
      protectManifests: false,
      extraFrozenPaths: ['src/core'],
    });
  });

  it('非法 JSON / 负预算 / 非法模型名 → 明确报错', async () => {
    const cwd = await makeCwd();
    await writeConfig(cwd, '{oops');
    await expect(loadMissionConfig(cwd)).rejects.toBeInstanceOf(MissionConfigError);

    await writeConfig(cwd, JSON.stringify({ budget: { maxTokensPerTask: -1 } }));
    await expect(loadMissionConfig(cwd)).rejects.toMatchObject({ code: 'E_MISSION_CONFIG' });

    await writeConfig(cwd, JSON.stringify({ models: { executor: 42 } }));
    await expect(loadMissionConfig(cwd)).rejects.toBeInstanceOf(MissionConfigError);
  });
});

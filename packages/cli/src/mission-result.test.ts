// P0 契约：mission 结果信封与错误码映射。

import { existsSync } from 'node:fs';
import { mkdtemp, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  buildErrorResult,
  missionErrorExit,
  toMissionError,
  writeMissionResult,
} from './mission-result.ts';
import { MissionRunError } from './mission-run.ts';

const tempDirs: string[] = [];

afterEach(() => {
  tempDirs.length = 0;
});

async function makeTmp(): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'shanhai-mission-result-'));
  tempDirs.push(dir);
  return dir;
}

describe('mission result contract', () => {
  it('maps mission error codes to stable exit codes', () => {
    expect(missionErrorExit('E_MISSION_APPROVAL_REQUIRED')).toBe(3);
    expect(missionErrorExit('E_MISSION_NO_PROVIDER')).toBe(10);
    expect(missionErrorExit('E_MISSION_SPEC_INVALID')).toBe(10);
    expect(missionErrorExit('E_MISSION_BASELINE_INVALID')).toBe(10);
    expect(missionErrorExit('E_MISSION_USAGE')).toBe(2);
    expect(missionErrorExit('E_MISSION_STATE_EXISTS')).toBe(2);
    expect(missionErrorExit('E_MISSION_STATE_BLOCKED')).toBe(1);
    expect(missionErrorExit('E_UNKNOWN')).toBe(1);
  });

  it('normalizes typed and untyped errors', () => {
    expect(toMissionError(new MissionRunError('E_MISSION_X', 'boom'))).toEqual({
      code: 'E_MISSION_X',
      message: 'boom',
    });
    expect(toMissionError(new Error('plain'))).toEqual({
      code: 'E_MISSION_RUN',
      message: 'plain',
    });
  });

  it('builds an error envelope without a state', () => {
    const result = buildErrorResult({
      taskId: 'T1.1',
      workspace: '/tmp/ws',
      error: new MissionRunError('E_MISSION_NO_PROVIDER', 'missing provider'),
      state: null,
    });

    expect(result.schemaVersion).toBe('1');
    expect(result.missionProtocol).toBe(1);
    expect(result.final).toBe('error');
    expect(result.status).toBe('failed');
    expect(result.ok).toBe(false);
    expect(result.error).toEqual({ code: 'E_MISSION_NO_PROVIDER', message: 'missing provider' });
  });

  it('writes result.json but keeps dry-run side-effect free', async () => {
    const dir = await makeTmp();
    const result = buildErrorResult({
      taskId: 'T1.1',
      workspace: '/tmp/ws',
      error: new Error('boom'),
      state: null,
    });

    await writeMissionResult(
      { cwd: dir, taskId: 'T1.1', evidenceDir: 'evidence', dryRun: true },
      result,
    );
    expect(existsSync(join(dir, 'evidence', 'result.json'))).toBe(false);

    await writeMissionResult(
      { cwd: dir, taskId: 'T1.1', evidenceDir: 'evidence', dryRun: false },
      result,
    );
    const payload = JSON.parse(await readFile(join(dir, 'evidence', 'result.json'), 'utf8')) as {
      taskId: string;
      final: string;
    };
    expect(payload.taskId).toBe('T1.1');
    expect(payload.final).toBe('error');
  });
});

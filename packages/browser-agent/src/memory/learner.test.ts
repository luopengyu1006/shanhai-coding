import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { fingerprintOf, semanticSignature } from '../perception/fingerprint.ts';
import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import { urlPatternOf } from '../util/hash.ts';
import { createLogger } from '../util/logger.ts';
import {
  classifyOperation,
  isDestructiveOperation,
  isSensitiveOperation,
  MemoryLearner,
} from './learner.ts';
import { MemoryStore } from './store.ts';
import { emptyMemory } from './types.ts';

function node(name: string, role = 'button', id = 1): ProbeNode {
  return {
    id,
    kind: 'interactive',
    role,
    name,
    tag: role === 'button' ? 'button' : 'input',
    path: `#n${id}`,
    bbox: { x: 0, y: 0, width: 10, height: 10 },
    actionable: true,
    reason: null,
    coveredBy: null,
    viewport: 'full',
    attrs: {},
  };
}

function probeOf(nodes: ProbeNode[]): ProbeResult {
  return {
    version: 3,
    url: 'https://app.example.com/app',
    origin: 'https://app.example.com',
    title: 'App',
    viewport: { width: 1280, height: 800, scrollX: 0, scrollY: 0 },
    nodes,
    frames: [],
    ts: 1,
  };
}

describe('classifyOperation', () => {
  it('marks irreversible actions as destructive', () => {
    expect(classifyOperation(node('Delete account'))).toBe('destructive');
    expect(classifyOperation(node('Pay now'))).toBe('destructive');
    expect(classifyOperation(node('下单'))).toBe('destructive');
    expect(classifyOperation(node('发送'))).toBe('destructive');
    expect(classifyOperation(node('退出登录'))).toBe('destructive');
  });

  it('marks reversible state changes as sensitive', () => {
    expect(classifyOperation(node('Sign in'))).toBe('sensitive');
    expect(classifyOperation(node('Submit'))).toBe('sensitive');
    expect(classifyOperation(node('Save draft'))).toBe('sensitive');
    expect(classifyOperation(node('登录'))).toBe('sensitive');
    expect(classifyOperation(node('保存'))).toBe('sensitive');
    expect(classifyOperation(node('提交'))).toBe('sensitive');
  });

  it('destructive wins over sensitive', () => {
    expect(classifyOperation(node('Delete and save'))).toBe('destructive');
  });

  it('does not match english keywords inside unrelated words', () => {
    expect(classifyOperation(node('PayPal billing'))).toBeNull();
    expect(classifyOperation(node('Postal code'))).toBeNull();
  });

  it('leaves neutral actions unclassified', () => {
    expect(classifyOperation(node('Home'))).toBeNull();
    expect(isDestructiveOperation(node('Home'))).toBe(false);
    expect(isSensitiveOperation(node('Home'))).toBe(false);
  });
});

describe('MemoryLearner operation marking', () => {
  let dir: string;
  let store: MemoryStore;

  beforeEach(async () => {
    dir = await mkdtemp(join(tmpdir(), 'codel-learner-'));
    store = new MemoryStore({
      dir,
      keepVersions: 1,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });
  });

  afterEach(async () => {
    await rm(dir, { recursive: true, force: true });
  });

  it('records destructive and sensitive flags distinctly', async () => {
    const memory = emptyMemory('https://app.example.com');
    const learner = new MemoryLearner({
      memory,
      store,
      maxStates: 50,
      logger: createLogger({ level: 'error', sink: () => undefined }),
    });
    const probe = probeOf([
      node('Delete account', 'button', 1),
      node('登录', 'button', 2),
      node('Home', 'button', 3),
    ]);
    await learner.observe({
      probe,
      urlPattern: urlPatternOf(probe.url),
      ...(() => {
        const signature = semanticSignature(probe);
        return { signature, fingerprint: fingerprintOf(probe, signature) };
      })(),
      previousStateId: null,
      actionOpId: null,
    });

    const state = Object.values(learner.getMemory().states)[0];
    expect(state).toBeDefined();
    const byName = new Map(state?.operations.map((op) => [op.target.name, op]));
    expect(byName.get('Delete account')?.destructive).toBe(true);
    expect(byName.get('Delete account')?.sensitive).toBeUndefined();
    expect(byName.get('登录')?.sensitive).toBe(true);
    expect(byName.get('登录')?.destructive).toBeUndefined();
    expect(byName.get('Home')?.destructive).toBeUndefined();
    expect(byName.get('Home')?.sensitive).toBeUndefined();
    expect(state?.destructiveOps.length).toBe(1);
  });
});

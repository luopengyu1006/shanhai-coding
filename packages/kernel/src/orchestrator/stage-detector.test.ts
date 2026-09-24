import type { AgentStage, StageEvidence } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import { detectHeuristic, initialState, StageDetector } from './stage-detector.ts';

function mkEvidence(overrides: Partial<StageEvidence> = {}): StageEvidence {
  return {
    source: 'tool_call',
    weight: 1,
    observed: 'test',
    suggestsStage: 'explore',
    intentTags: [],
    toolSignals: {
      hasReadTool: false,
      hasWriteTool: false,
      hasEditTool: false,
      hasTestRun: false,
      hasSearchReplace: false,
    },
    lastTestStatus: 'none',
    taskComplete: false,
    turnIndex: 0,
    switchCount: 0,
    compoundPreference: [],
    ...overrides,
  };
}

describe('StageDetector (M2-06 / ADR-0004)', () => {
  it('heuristic detects explore stage when only read tools used', () => {
    const v = detectHeuristic(
      mkEvidence({
        toolSignals: {
          hasReadTool: true,
          hasWriteTool: false,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
        turnIndex: 2,
      }),
    );
    expect(v.stage).toBe('explore');
  });

  it('heuristic detects implement when write/edit tools used', () => {
    const v = detectHeuristic(
      mkEvidence({
        toolSignals: {
          hasReadTool: false,
          hasWriteTool: true,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
      }),
    );
    expect(v.stage).toBe('implement');
  });

  it('heuristic detects verify when test run + write tool', () => {
    const v = detectHeuristic(
      mkEvidence({
        toolSignals: {
          hasReadTool: false,
          hasWriteTool: true,
          hasEditTool: false,
          hasTestRun: true,
          hasSearchReplace: false,
        },
      }),
    );
    expect(v.stage).toBe('verify');
  });

  it('heuristic detects review when last test passed + only read', () => {
    const v = detectHeuristic(
      mkEvidence({
        toolSignals: {
          hasReadTool: true,
          hasWriteTool: false,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
        lastTestStatus: 'passed',
        intentTags: ['asked_for_review'],
      }),
    );
    expect(v.stage).toBe('review');
  });

  it('stickiness: switch once then stay for stickyTurns', async () => {
    const d = new StageDetector({ mode: 'heuristic', classifierEnabled: false, stickyTurns: 3 });
    let v = await d.detect(
      mkEvidence({
        toolSignals: {
          hasReadTool: false,
          hasWriteTool: true,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
        turnIndex: 0,
      }),
    );
    expect(v.stage).toBe('implement');
    const state1 = d.getState();
    expect(state1.switchCount).toBe(1);

    v = await d.detect(
      mkEvidence({
        toolSignals: {
          hasReadTool: true,
          hasWriteTool: false,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
        turnIndex: 1,
      }),
    );
    expect(v.stage).toBe('implement');
    expect(d.getState().switchCount).toBe(1);

    v = await d.detect(
      mkEvidence({
        toolSignals: {
          hasReadTool: true,
          hasWriteTool: false,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
        turnIndex: 4,
      }),
    );
    expect(v.stage).toBe('explore');
    expect(d.getState().switchCount).toBe(2);
  });

  it('classifier default is disabled, falls back to heuristic', async () => {
    const d = new StageDetector({ mode: 'hybrid', classifierEnabled: false, stickyTurns: 0 });
    const v = await d.detect(
      mkEvidence({
        toolSignals: {
          hasReadTool: false,
          hasWriteTool: true,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
      }),
    );
    expect(v.stage).toBe('implement');
    expect(v.classifierEnabled).toBe(false);
  });

  it('classifier failure locks the run', async () => {
    const d = new StageDetector({
      mode: 'hybrid',
      classifierEnabled: true,
      stickyTurns: 0,
      async classifierFn() {
        throw new Error('classifier_timeout');
      },
    });
    await d.detect(mkEvidence());
    const state = d.getState();
    expect(state.lockedClassifier).toBe(true);
  });

  it('compoundStages can include implement+verify when intentTags set', () => {
    const v = detectHeuristic(
      mkEvidence({
        toolSignals: {
          hasReadTool: false,
          hasWriteTool: true,
          hasEditTool: false,
          hasTestRun: true,
          hasSearchReplace: false,
        },
        compoundPreference: ['implement', 'verify'],
      }),
    );
    expect(v.stage).toBe('verify');
    expect(v.compound).toEqual(['implement', 'verify']);
  });

  it('edit-test-edit loop does not switch stage', async () => {
    const d = new StageDetector({ mode: 'heuristic', classifierEnabled: false, stickyTurns: 5 });
    let v = await d.detect(
      mkEvidence({
        toolSignals: {
          hasReadTool: false,
          hasWriteTool: true,
          hasEditTool: false,
          hasTestRun: false,
          hasSearchReplace: false,
        },
        turnIndex: 0,
      }),
    );
    expect(v.stage).toBe('implement');
    const startSwitchCount = d.getState().switchCount;

    for (let i = 1; i <= 6; i += 1) {
      v = await d.detect(
        mkEvidence({
          toolSignals:
            i % 2 === 0
              ? {
                  hasReadTool: false,
                  hasWriteTool: false,
                  hasEditTool: false,
                  hasTestRun: true,
                  hasSearchReplace: false,
                }
              : {
                  hasReadTool: false,
                  hasWriteTool: true,
                  hasEditTool: false,
                  hasTestRun: false,
                  hasSearchReplace: false,
                },
          turnIndex: i,
        }),
      );
      expect(v.stage).toBe('implement');
    }
    expect(d.getState().switchCount).toBe(startSwitchCount);
  });

  it('initialState defaults to explore', () => {
    expect(initialState().currentStage).toBe('explore');
  });
});

void ({} as AgentStage);

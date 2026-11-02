import { signatureSimilarity, stateIdOf } from '../perception/fingerprint.ts';
import type {
  AppState,
  OperationTemplate,
  PathEdge,
  StateMachineMemory,
  StateMatchInput,
  Transition,
} from './types.ts';

export const DEFAULT_STATE_SIMILARITY = 0.72;

export function findState(memory: StateMachineMemory, input: StateMatchInput): AppState | null {
  const candidates = Object.values(memory.states).filter(
    (state) => state.urlPattern === input.urlPattern,
  );
  if (candidates.length === 0) return null;

  for (const state of candidates) {
    if (state.semanticFingerprint === input.fingerprint) return state;
  }

  const threshold = input.threshold ?? DEFAULT_STATE_SIMILARITY;
  let best: { state: AppState; score: number } | null = null;
  for (const state of candidates) {
    const score = signatureSimilarity(input.signature, state.signature ?? []);
    if (best === null || score > best.score) best = { state, score };
  }
  return best !== null && best.score >= threshold ? best.state : null;
}

export function createState(input: {
  urlPattern: string;
  fingerprint: string;
  signature: string[];
  title: string;
  now?: string;
}): AppState {
  const now = input.now ?? new Date().toISOString();
  return {
    id: stateIdOf(input.urlPattern, input.fingerprint),
    urlPattern: input.urlPattern,
    semanticFingerprint: input.fingerprint,
    signature: input.signature,
    title: input.title,
    operations: [],
    destructiveOps: [],
    firstSeenAt: now,
    lastSeenAt: now,
  };
}

export function upsertState(memory: StateMachineMemory, state: AppState): AppState {
  const existing = memory.states[state.id];
  if (existing === undefined) {
    memory.states[state.id] = state;
    return state;
  }
  existing.lastSeenAt = state.lastSeenAt;
  if (state.title !== undefined) existing.title = state.title;
  if (state.signature !== undefined) existing.signature = state.signature;
  return existing;
}

export function mergeOperations(state: AppState, operations: readonly OperationTemplate[]): void {
  for (const operation of operations) {
    const index = state.operations.findIndex((item) => item.opId === operation.opId);
    if (index === -1) {
      state.operations.push(operation);
      continue;
    }
    const existing = state.operations[index];
    if (existing === undefined) continue;
    // 只刷新定位信息；preconditions / secretRef 等语义字段保持首次学习值。
    existing.target = operation.target;
    if (operation.destructive === true) existing.destructive = true;
  }
}

export function markDestructive(state: AppState, opId: string): void {
  if (!state.destructiveOps.includes(opId)) state.destructiveOps.push(opId);
  const operation = state.operations.find((item) => item.opId === opId);
  if (operation !== undefined) operation.destructive = true;
}

export function recordTransition(
  memory: StateMachineMemory,
  from: string,
  opId: string,
  to: string,
  now = new Date().toISOString(),
): Transition {
  const existing = memory.transitions.find(
    (transition) => transition.from === from && transition.opId === opId && transition.to === to,
  );
  if (existing !== undefined) {
    existing.observedCount += 1;
    existing.lastObservedAt = now;
    return existing;
  }
  const transition: Transition = {
    from,
    opId,
    to,
    observedCount: 1,
    lastObservedAt: now,
  };
  memory.transitions.push(transition);
  return transition;
}

export function findOperation(
  memory: StateMachineMemory,
  opId: string,
  stateId?: string,
): { state: AppState; operation: OperationTemplate } | null {
  const states =
    stateId === undefined
      ? Object.values(memory.states)
      : [memory.states[stateId]].filter((state): state is AppState => state !== undefined);

  for (const state of states) {
    const operation = state.operations.find((item) => item.opId === opId);
    if (operation !== undefined) return { state, operation };
  }
  return null;
}

export function transitionsFrom(memory: StateMachineMemory, stateId: string): Transition[] {
  return memory.transitions.filter((transition) => transition.from === stateId);
}

/** BFS 最短路径；忽略自环，避免 0 步循环。 */
export function findPath(
  memory: StateMachineMemory,
  from: string,
  to: string,
  maxDepth = 10,
): PathEdge[] | null {
  if (from === to) return [];
  const visited = new Set<string>([from]);
  let frontier: Array<{ state: string; path: PathEdge[] }> = [{ state: from, path: [] }];

  for (let depth = 0; depth < maxDepth; depth += 1) {
    if (frontier.length === 0) return null;
    const next: Array<{ state: string; path: PathEdge[] }> = [];
    for (const item of frontier) {
      for (const transition of memory.transitions) {
        if (transition.from !== item.state) continue;
        if (visited.has(transition.to)) continue;
        const path = [
          ...item.path,
          { from: transition.from, opId: transition.opId, to: transition.to },
        ];
        if (transition.to === to) return path;
        visited.add(transition.to);
        next.push({ state: transition.to, path });
      }
    }
    frontier = next;
  }
  return null;
}

export function removeState(memory: StateMachineMemory, stateId: string): void {
  delete memory.states[stateId];
  memory.transitions = memory.transitions.filter(
    (transition) => transition.from !== stateId && transition.to !== stateId,
  );
}

/** 状态数超限时淘汰「最久未访问且无入边」的状态；不动入口/有入边的状态。 */
export function enforceStateLimit(memory: StateMachineMemory, maxStates: number): number {
  const ids = Object.keys(memory.states);
  if (ids.length <= maxStates) return 0;
  const incoming = new Set(memory.transitions.map((transition) => transition.to));
  const removable = ids
    .filter((id) => !incoming.has(id))
    .sort((a, b) => memory.states[a]!.lastSeenAt.localeCompare(memory.states[b]!.lastSeenAt));
  let removed = 0;
  for (const id of removable) {
    if (Object.keys(memory.states).length <= maxStates) break;
    removeState(memory, id);
    removed += 1;
  }
  return removed;
}

export function describeMemory(memory: StateMachineMemory): string {
  const states = Object.values(memory.states);
  const lines = [
    `origin=${memory.origin} version=${memory.version} partial=${memory.partial}`,
    `states=${states.length} transitions=${memory.transitions.length} updatedAt=${memory.updatedAt}`,
  ];
  for (const state of states.slice(0, 50)) {
    lines.push(
      `- ${state.id} ops=${state.operations.length} destructive=${state.destructiveOps.length} url=${state.urlPattern}`,
    );
  }
  if (states.length > 50) lines.push(`... ${states.length - 50} more states`);
  return lines.join('\n');
}

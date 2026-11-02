import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import { slugify } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';
import {
  createState,
  enforceStateLimit,
  findState,
  markDestructive,
  mergeOperations,
  recordTransition,
  upsertState,
} from './graph.ts';
import type { MemoryStore } from './store.ts';
import type { AppState, OperationTemplate, StateMachineMemory, Transition } from './types.ts';

export interface ObserveInput {
  probe: ProbeResult;
  urlPattern: string;
  fingerprint: string;
  signature: string[];
  previousStateId: string | null;
  actionOpId: string | null;
}

export interface ObserveResult {
  state: AppState;
  created: boolean;
  transition: Transition | null;
  saved: boolean;
}

export interface LearnerOptions {
  memory: StateMachineMemory;
  store: MemoryStore;
  maxStates: number;
  logger: Logger;
}

const DESTRUCTIVE_KEYWORDS = [
  'delete',
  'remove',
  'destroy',
  'pay',
  'purchase',
  'buy',
  'checkout',
  'place order',
  'submit',
  'send',
  'publish',
  'post',
  'confirm',
  'reset',
  'unsubscribe',
  'sign out',
  'log out',
  'login',
  'sign in',
  'save',
  'delete account',
  '注销',
  '删除',
  '移除',
  '支付',
  '付款',
  '购买',
  '下单',
  '提交',
  '发送',
  '发布',
  '确认',
  '重置',
  '退订',
  '退出',
  '登录',
  '保存',
];

export function isDestructiveOperation(node: ProbeNode): boolean {
  const haystack = `${node.name} ${node.role}`.toLowerCase();
  return DESTRUCTIVE_KEYWORDS.some((keyword) => haystack.includes(keyword));
}

/**
 * 被动学习：每次导航/动作后，把「当前状态 + 可执行操作 + 状态转移」写入记忆。
 * 这比「首次访问做全站 BFS」风险低得多：不主动点任何不可逆操作，知识来自真实任务路径。
 */
export class MemoryLearner {
  private readonly memory: StateMachineMemory;
  private readonly store: MemoryStore;
  private readonly maxStates: number;
  private readonly logger: Logger;

  constructor(options: LearnerOptions) {
    this.memory = options.memory;
    this.store = options.store;
    this.maxStates = options.maxStates;
    this.logger = options.logger.child('learner');
  }

  async observe(input: ObserveInput): Promise<ObserveResult> {
    const matched = findState(this.memory, {
      urlPattern: input.urlPattern,
      fingerprint: input.fingerprint,
      signature: input.signature,
    });

    let state: AppState;
    let created = false;
    if (matched !== null) {
      state = matched;
      state.lastSeenAt = new Date().toISOString();
      if (state.title === undefined && input.probe.title.length > 0)
        state.title = input.probe.title;
    } else {
      const now = new Date().toISOString();
      state = createState({
        urlPattern: input.urlPattern,
        fingerprint: input.fingerprint,
        signature: input.signature,
        title: input.probe.title,
        now,
      });
      upsertState(this.memory, state);
      created = true;
    }

    const operations = buildOperations(input.probe);
    mergeOperations(state, operations.operations);
    for (const opId of operations.destructiveOps) markDestructive(state, opId);

    let transition: Transition | null = null;
    if (
      input.previousStateId !== null &&
      input.actionOpId !== null &&
      input.previousStateId !== state.id
    ) {
      transition = recordTransition(this.memory, input.previousStateId, input.actionOpId, state.id);
    }

    if (created) {
      const removed = enforceStateLimit(this.memory, this.maxStates);
      if (removed > 0) this.logger.debug('evicted states', { removed });
    }

    let saved = false;
    try {
      await this.store.save(this.memory);
      saved = true;
    } catch (error) {
      this.logger.warn('记忆写入失败，本次动作继续', {
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return { state, created, transition, saved };
  }

  getMemory(): StateMachineMemory {
    return this.memory;
  }
}

function buildOperations(probe: ProbeResult): {
  operations: OperationTemplate[];
  destructiveOps: string[];
} {
  const operations: OperationTemplate[] = [];
  const destructiveOps: string[] = [];
  const used = new Map<string, number>();

  for (const node of probe.nodes) {
    if (node.kind !== 'interactive' || !node.actionable) continue;
    if (node.name.length === 0) continue;
    const action = actionForNode(node);
    if (action === null) continue;

    const base = `${slugify(node.role, 24)}.${slugify(node.name, 40)}`;
    const count = (used.get(base) ?? 0) + 1;
    used.set(base, count);
    const opId = count === 1 ? base : `${base}~${count}`;

    const operation: OperationTemplate = {
      opId,
      action,
      target: {
        role: node.role,
        name: node.name,
        fallbackSelectors: [node.path],
      },
      preconditions: [],
    };
    if (isDestructiveOperation(node)) {
      operation.destructive = true;
      destructiveOps.push(opId);
    }
    operations.push(operation);
  }

  return { operations, destructiveOps };
}

function actionForNode(node: ProbeNode): OperationTemplate['action'] | null {
  const role = node.role.toLowerCase();
  if (role === 'textbox' || role === 'searchbox' || role === 'spinbutton') return 'type';
  if (role === 'combobox' || role === 'listbox') return 'select';
  if (role === 'slider') return 'select';
  return 'click';
}

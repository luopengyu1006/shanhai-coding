// W1 mission 层：契约锁
//   「文档被静默改动」是长周期自动化的头号风险：改一行验收命令就能让任务假装完成。
//   这里把锁定小节全文 + 每任务的三元组(deps/交付/验收) 一起哈希，形成可对比的基线。

import { createHash } from 'node:crypto';
import { headingNumber, headingTitle, normalizeForHash } from './markdown.ts';
import type { LockedSection, MissionSpecLock, SpecLockDrift, SpecTask } from './types.ts';

export function hashText(text: string): string {
  return createHash('sha256').update(normalizeForHash(text), 'utf8').digest('hex');
}

/** 任务指纹：依赖集合（排序）+ 交付列 + 验收列 */
export function hashTask(
  task: Pick<SpecTask, 'deps' | 'deliverablesRaw' | 'acceptanceRaw'>,
): string {
  return hashText(
    JSON.stringify({
      deps: [...task.deps].sort(),
      deliverables: task.deliverablesRaw.trim(),
      acceptance: task.acceptanceRaw.trim(),
    }),
  );
}

function headingLevel(line: string): number {
  const m = /^(#{1,6})\s+/.exec(line.trim());
  return m?.[1]?.length ?? 0;
}

export interface LockSectionsResult {
  sections: LockedSection[];
  missing: string[];
}

/**
 * 抽取并哈希指定小节。
 *   小节区间 = 命中标题 → 下一个层级 <= 自身层级的标题之前。
 *   覆盖 "## 5." 内含 "### 5.1" 的情形。
 */
export function lockSections(lines: readonly string[], ids: readonly string[]): LockSectionsResult {
  const sections: LockedSection[] = [];
  const missing: string[] = [];
  for (const id of ids) {
    const start = lines.findIndex((l) => headingNumber(l) === id && headingLevel(l) <= 2);
    if (start < 0) {
      missing.push(id);
      continue;
    }
    const startLevel = headingLevel(lines[start] ?? '');
    let end = lines.length;
    for (let i = start + 1; i < lines.length; i += 1) {
      const line = lines[i] ?? '';
      const level = headingLevel(line);
      if (level > 0 && level <= startLevel) {
        end = i;
        break;
      }
    }
    const body = lines.slice(start, end).join('\n');
    sections.push({
      id,
      title: headingTitle(lines[start] ?? ''),
      hash: hashText(body),
    });
  }
  return { sections, missing };
}

export interface SpecLockInput {
  specText: string;
  specFile: string;
  version: string;
  lines: readonly string[];
  decisionsText?: string;
  decisionsFile?: string;
  changelogText?: string;
  changelogFile?: string;
  lockedSectionIds: readonly string[];
  tasks: readonly SpecTask[];
}

export interface BuildSpecLockResult {
  lock: MissionSpecLock;
  missingSections: string[];
}

export function buildSpecLock(input: SpecLockInput): BuildSpecLockResult {
  const { sections, missing } = lockSections(input.lines, input.lockedSectionIds);
  const taskHashes: Record<string, string> = {};
  for (const task of input.tasks) {
    taskHashes[task.id] = hashTask(task);
  }
  const lock: MissionSpecLock = {
    schemaVersion: '1',
    spec: {
      file: input.specFile,
      version: input.version,
      hash: hashText(input.specText),
      sections,
    },
    decisions:
      input.decisionsText !== undefined && input.decisionsFile !== undefined
        ? { file: input.decisionsFile, hash: hashText(input.decisionsText) }
        : null,
    changelog:
      input.changelogText !== undefined && input.changelogFile !== undefined
        ? { file: input.changelogFile, hash: hashText(input.changelogText) }
        : null,
    tasks: taskHashes,
  };
  return { lock, missingSections: missing };
}

/** 对比两份契约锁，定位「哪些小节 / 哪些任务的验收被改了」 */
export function diffSpecLock(previous: MissionSpecLock, next: MissionSpecLock): SpecLockDrift {
  const prevSections = new Map(previous.spec.sections.map((s) => [s.id, s.hash]));
  const nextSections = new Map(next.spec.sections.map((s) => [s.id, s.hash]));
  const changedSections: string[] = [];
  const addedSections: string[] = [];
  const removedSections: string[] = [];
  for (const [id, hash] of nextSections) {
    const old = prevSections.get(id);
    if (old === undefined) addedSections.push(id);
    else if (old !== hash) changedSections.push(id);
  }
  for (const id of prevSections.keys()) {
    if (!nextSections.has(id)) removedSections.push(id);
  }

  const prevTasks = new Map(Object.entries(previous.tasks));
  const nextTasks = new Map(Object.entries(next.tasks));
  const changedTasks: string[] = [];
  const addedTasks: string[] = [];
  const removedTasks: string[] = [];
  for (const [id, hash] of nextTasks) {
    const old = prevTasks.get(id);
    if (old === undefined) addedTasks.push(id);
    else if (old !== hash) changedTasks.push(id);
  }
  for (const id of prevTasks.keys()) {
    if (!nextTasks.has(id)) removedTasks.push(id);
  }

  const specHashChanged = previous.spec.hash !== next.spec.hash;
  const hasDrift =
    specHashChanged ||
    changedSections.length > 0 ||
    addedSections.length > 0 ||
    removedSections.length > 0 ||
    changedTasks.length > 0 ||
    addedTasks.length > 0 ||
    removedTasks.length > 0;

  return {
    hasDrift,
    specHashChanged,
    sectionChanges: {
      changed: changedSections.sort(),
      added: addedSections.sort(),
      removed: removedSections.sort(),
    },
    taskChanges: {
      changed: changedTasks.sort(),
      added: addedTasks.sort(),
      removed: removedTasks.sort(),
    },
  };
}

/** 宽松校验外部 spec.lock.json；结构不符返回 null（调用方给可读错误） */
export function parseSpecLockJson(text: string): MissionSpecLock | null {
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  if (value['schemaVersion'] !== '1') return null;
  const spec = value['spec'];
  if (!isRecord(spec)) return null;
  if (
    typeof spec['file'] !== 'string' ||
    typeof spec['version'] !== 'string' ||
    typeof spec['hash'] !== 'string'
  ) {
    return null;
  }
  const rawSections = spec['sections'];
  if (!Array.isArray(rawSections)) return null;
  const sections: LockedSection[] = [];
  for (const s of rawSections) {
    if (!isRecord(s)) return null;
    if (
      typeof s['id'] !== 'string' ||
      typeof s['title'] !== 'string' ||
      typeof s['hash'] !== 'string'
    ) {
      return null;
    }
    sections.push({ id: s['id'], title: s['title'], hash: s['hash'] });
  }
  const rawTasks = value['tasks'];
  if (!isRecord(rawTasks)) return null;
  const tasks: Record<string, string> = {};
  for (const [k, v] of Object.entries(rawTasks)) {
    if (typeof v !== 'string') return null;
    tasks[k] = v;
  }
  return {
    schemaVersion: '1',
    spec: {
      file: spec['file'],
      version: spec['version'],
      hash: spec['hash'],
      sections,
    },
    decisions: parseFileRef(value['decisions']),
    changelog: parseFileRef(value['changelog']),
    tasks,
  };
}

function parseFileRef(value: unknown): { file: string; hash: string } | null {
  if (!isRecord(value)) return null;
  const file = value['file'];
  const hash = value['hash'];
  if (typeof file !== 'string' || typeof hash !== 'string') return null;
  return { file, hash };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

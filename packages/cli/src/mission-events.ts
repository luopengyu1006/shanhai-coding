// P1 mission 层：过程事件（attempt/门禁/批次进度）
//   text  → 写 stderr 的人类可读进度；ndjson → 写 stdout 的逐行事件；
//   最终结构化结果仍由 emit() 输出，二者互不干扰。

export interface MissionEvent {
  kind: string;
  ts: string;
  taskId: string | null;
  data: Record<string, unknown>;
}

export type MissionEventListener = (event: MissionEvent) => void;
export type MissionEventMode = 'text' | 'ndjson' | 'silent';

export function emitMissionEvent(
  listener: MissionEventListener | undefined,
  kind: string,
  taskId: string | null,
  data: Record<string, unknown> = {},
): void {
  if (listener === undefined) return;
  listener({ kind, ts: new Date().toISOString(), taskId, data });
}

export function createMissionEventSink(
  mode: MissionEventMode,
  write: (line: string) => void,
): MissionEventListener {
  return (event) => {
    const line = formatMissionEvent(event, mode);
    if (line !== null) write(line);
  };
}

/** 事件 → 一行文本；silent/未知事件返回 null */
export function formatMissionEvent(event: MissionEvent, mode: MissionEventMode): string | null {
  if (mode === 'silent') return null;
  if (mode === 'ndjson') return JSON.stringify(event);
  return formatText(event);
}

function formatText(event: MissionEvent): string | null {
  const id = event.taskId ?? '';
  const d = event.data;
  switch (event.kind) {
    case 'mission.run.started':
      return `[${id}] start (resumed=${bool(d['resumed'])}, attempts=${num(d['attemptStart'])}, humanGate=${onOff(d['humanGate'])})`;
    case 'mission.attempt.started':
      return `[${id}] attempt ${num(d['attempt'])} start${str(d['model']) !== '' ? ` (model=${str(d['model'])})` : ''}`;
    case 'mission.attempt.finished': {
      const outcome = str(d['outcome']);
      const failed = strArray(d['failedCommands']);
      const usage = `${(num(d['wallMs']) / 1000).toFixed(1)}s · ${num(d['tokens'])} tok · $${num(d['costUsd']).toFixed(4)}`;
      return `[${id}] attempt ${num(d['attempt'])} ${outcome}${failed.length > 0 ? ` (${failed.join(', ')})` : ''} · ${usage}`;
    }
    case 'mission.guard.violation':
      return `[${id}] guard: ${strArray(d['codes']).join(', ')} → ${strArray(d['paths']).join(', ')}`;
    case 'mission.phase_gate.finished': {
      const gate = str(d['status']);
      const failed = strArray(d['failedCommands']);
      return `[${id}] phase gate ${str(d['phase'])}: ${gate}${failed.length > 0 ? ` (${failed.join(', ')})` : ''}`;
    }
    case 'mission.stopped':
    case 'mission.run.stopped': // 兼容旧事件名
      return `[${id}] stopped: ${str(d['final'])}${str(d['pendingKind']) !== '' ? ` (${str(d['pendingKind'])})` : ''}`;
    case 'mission.run.finished':
      return `[${id}] finished: ${str(d['final'])} · ${num(d['tokens'])} tok · $${num(d['costUsd']).toFixed(4)}`;
    case 'mission.batch.started':
      return `batch start (phase ${str(d['phase']) || '*'}, parallel ${num(d['parallel'])}, remaining ${num(d['remaining'])})`;
    case 'mission.batch.task':
      return `batch task ${id}: ${str(d['final'])}${str(d['message']) !== '' ? ` — ${str(d['message'])}` : ''}`;
    case 'mission.batch.finished':
      return `batch finish: ${str(d['status'])} (${num(d['completed'])}/${num(d['total'])})`;
    default:
      return `${event.kind}${id !== '' ? ` [${id}]` : ''}`;
  }
}

function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

function num(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) ? value : 0;
}

function bool(value: unknown): boolean {
  return value === true;
}

function onOff(value: unknown): string {
  return value === true ? 'on' : 'off';
}

function strArray(value: unknown): string[] {
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === 'string');
}

// §remote-v1 — 飞书文本命令解析（纯函数）。
//
//   规则：首行以 '/' 开头视为命令；其余一律视为任务文本。
//   未知命令返回 { kind:'unknown' }，由 service 回帮助卡（不静默忽略）。

export type RemoteRuleScope = 'session' | 'project' | 'global';

export type RemoteIntent =
  | { kind: 'help' }
  | { kind: 'new' }
  /** /new <项目别名> [任务]：直接在新项目开一个新会话（可带首条任务） */
  | { kind: 'newTask'; alias: string; text: string }
  | { kind: 'pending' }
  | { kind: 'sessions' }
  | { kind: 'use'; alias: string }
  | { kind: 'switch'; target: string }
  | { kind: 'stop' }
  | { kind: 'steer'; text: string }
  | { kind: 'history'; limit: number }
  | { kind: 'rules' }
  | { kind: 'ruleAdd'; scope: RemoteRuleScope; effect: 'allow' | 'deny'; toolName: string }
  | { kind: 'ruleRemove'; id: string }
  | { kind: 'send'; path: string }
  | { kind: 'unknown'; command: string; raw: string }
  | { kind: 'task'; text: string };

type ParsedIntent = Exclude<RemoteIntent, { kind: 'task' }>;

function parseRule(arg: string, raw: string): ParsedIntent {
  const parts = arg.split(/\s+/).filter((s) => s.length > 0);
  const action = (parts[0] ?? '').toLowerCase();
  if (action === 'rm' || action === 'remove' || action === 'del') {
    const id = parts[1] ?? '';
    return id.length > 0 ? { kind: 'ruleRemove', id } : { kind: 'unknown', command: '/rule', raw };
  }
  if (action === 'add') {
    const scope = (parts[1] ?? '').toLowerCase();
    const effect = (parts[2] ?? '').toLowerCase();
    const toolName = parts.slice(3).join(' ');
    if (
      (scope === 'session' || scope === 'project' || scope === 'global') &&
      (effect === 'allow' || effect === 'deny') &&
      toolName.length > 0
    ) {
      return { kind: 'ruleAdd', scope, effect, toolName };
    }
  }
  return { kind: 'unknown', command: '/rule', raw };
}

function parseNew(arg: string): ParsedIntent {
  const trimmed = arg.trim();
  if (trimmed.length === 0) return { kind: 'new' };
  const space = trimmed.search(/\s/);
  const alias = (space >= 0 ? trimmed.slice(0, space) : trimmed).trim();
  const text = space >= 0 ? trimmed.slice(space).trim() : '';
  if (alias.length === 0) return { kind: 'new' };
  return { kind: 'newTask', alias, text };
}

const COMMANDS: Record<string, (arg: string, raw: string) => ParsedIntent> = {
  '/help': () => ({ kind: 'help' }),
  help: () => ({ kind: 'help' }),
  '/new': (arg) => parseNew(arg),
  new: (arg) => parseNew(arg),
  '/pending': () => ({ kind: 'pending' }),
  pending: () => ({ kind: 'pending' }),
  '/sessions': () => ({ kind: 'sessions' }),
  sessions: () => ({ kind: 'sessions' }),
  '/stop': () => ({ kind: 'stop' }),
  stop: () => ({ kind: 'stop' }),
  '/use': (arg, raw) =>
    arg.length > 0 ? { kind: 'use', alias: arg } : { kind: 'unknown', command: '/use', raw },
  '/switch': (arg, raw) =>
    arg.length > 0 ? { kind: 'switch', target: arg } : { kind: 'unknown', command: '/switch', raw },
  '/steer': (arg, raw) =>
    arg.length > 0 ? { kind: 'steer', text: arg } : { kind: 'unknown', command: '/steer', raw },
  '/history': (arg) => {
    const n = Number.parseInt(arg, 10);
    return { kind: 'history', limit: Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 40 };
  },
  history: (arg) => {
    const n = Number.parseInt(arg, 10);
    return { kind: 'history', limit: Number.isFinite(n) && n > 0 ? Math.min(n, 200) : 40 };
  },
  '/rules': () => ({ kind: 'rules' }),
  rules: () => ({ kind: 'rules' }),
  '/rule': (arg, raw) => parseRule(arg, raw),
  '/send': (arg, raw) =>
    arg.length > 0 ? { kind: 'send', path: arg } : { kind: 'unknown', command: '/send', raw },
  '/file': (arg, raw) =>
    arg.length > 0 ? { kind: 'send', path: arg } : { kind: 'unknown', command: '/file', raw },
};

export function parseRemoteIntent(text: string): RemoteIntent {
  const raw = text.trim();
  if (raw.length === 0) return { kind: 'task', text: '' };
  if (!raw.startsWith('/')) {
    // 兼容「help / stop」这类无斜杠短命令（仅当整条消息就是命令词）
    const lower = raw.toLowerCase();
    if (lower === 'help' || lower === 'stop' || lower === 'pending' || lower === 'sessions') {
      const fn = COMMANDS[lower];
      if (fn) return fn('', raw);
    }
    return { kind: 'task', text: raw };
  }
  const firstSpace = raw.search(/\s/);
  const head = (firstSpace >= 0 ? raw.slice(0, firstSpace) : raw).toLowerCase();
  const arg = firstSpace >= 0 ? raw.slice(firstSpace).trim() : '';
  const fn = COMMANDS[head];
  if (!fn) return { kind: 'unknown', command: head, raw };
  return fn(arg, raw);
}

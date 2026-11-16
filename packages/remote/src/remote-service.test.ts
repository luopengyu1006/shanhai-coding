import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { RemoteRepository } from '@shanhai/storage';
import { describe, expect, it } from 'vitest';
import { splitThinking } from './markdown.ts';
import { RemoteService } from './remote-service.ts';
import type {
  FeishuCard,
  FeishuInboundAction,
  FeishuInboundMessage,
  RemoteAskPending,
  RemoteFeishuSettings,
  RemoteRuntimePort,
} from './types.ts';

const SETTINGS: RemoteFeishuSettings = {
  enabled: true,
  appId: 'cli_test',
  appSecret: 'secret',
  allowedOpenIds: ['ou_user'],
  projects: [{ alias: 'codel', label: 'codeL', workspaceRoot: 'D:/codeL' }],
  defaultProject: 'codel',
  askUserTimeoutMs: 24 * 60 * 60 * 1000,
  permissionTimeoutMs: 30 * 60 * 1000,
  progressUpdateMs: 5_000,
  allowSessionScope: true,
  groupMode: 'topic',
  historyExportFormat: 'markdown',
  sessionSyncChatId: null,
  streamMode: 'summary',
  allowBroadScope: false,
  deliverMedia: true,
};

const MESSAGE: FeishuInboundMessage = {
  eventId: 'msg:1',
  messageId: 'om_1',
  chatId: 'chat_1',
  chatType: 'p2p',
  threadKey: 'chat_1',
  text: '修一下登录页',
  sender: { openId: 'ou_user' },
  createdAt: new Date().toISOString(),
};

class FakeRepo {
  readonly sessions = new Map<string, Record<string, unknown>>();
  readonly threads = new Map<string, Record<string, unknown>>();
  readonly pendings = new Map<string, Record<string, unknown>>();
  readonly seen = new Set<string>();

  markSeen(eventId: string): boolean {
    if (this.seen.has(eventId)) return false;
    this.seen.add(eventId);
    return true;
  }
  upsertSession(input: Record<string, unknown> & { sessionId: string }): void {
    this.sessions.set(input.sessionId, input);
  }
  getSession(sessionId: string): Record<string, unknown> | null {
    return this.sessions.get(sessionId) ?? null;
  }
  listSessions(): Array<Record<string, unknown>> {
    return [...this.sessions.values()];
  }
  listAllSessions(): Array<Record<string, unknown>> {
    return [...this.sessions.values()];
  }
  setThread(input: Record<string, unknown> & { chatId: string; threadKey: string }): void {
    this.threads.set(`${input.chatId}:${input.threadKey}`, input);
  }
  getThread(chatId: string, threadKey: string): Record<string, unknown> | null {
    return this.threads.get(`${chatId}:${threadKey}`) ?? null;
  }
  listThreads(): Array<Record<string, unknown>> {
    return [...this.threads.values()];
  }
  upsertPending(input: Record<string, unknown> & { requestId: string }): void {
    this.pendings.set(input.requestId, { ...input, resolution: null });
  }
  getPending(requestId: string): Record<string, unknown> | null {
    return this.pendings.get(requestId) ?? null;
  }
  listPending(): Array<Record<string, unknown>> {
    return [...this.pendings.values()];
  }
  markPending(input: { requestId: string; state: string }): boolean {
    const row = this.pendings.get(input.requestId);
    if (row) row['state'] = input.state;
    return true;
  }
  pruneSeen(): number {
    return 0;
  }
}

class FakeRuntime implements RemoteRuntimePort {
  sent: Array<{ sessionId: string; text: string; mode: string }> = [];
  answered: Array<{ requestId: string; answers: Record<string, string> }> = [];
  decided: Array<{ requestId: string; decision: string; reason?: string }> = [];
  askPending: RemoteAskPending[] = [];
  created = 0;
  sessions: Array<{
    id: string;
    title: string;
    status: string;
    workspaceRoot: string;
    updatedAt: string;
    activeRunId: string | null;
  }> = [];

  createSession(): { sessionId: string } {
    this.created += 1;
    return { sessionId: `s-${this.created}` };
  }
  sessionExists(): boolean {
    return true;
  }
  sessionTitle(): string {
    return '测试会话';
  }
  workspaceRoot = 'D:/codeL';
  workspaceOf(): string {
    return this.workspaceRoot;
  }
  async send(sessionId: string, text: string, mode: 'auto' | 'steer') {
    this.sent.push({ sessionId, text, mode });
    return { runId: 'r-1', queued: false, steered: mode === 'steer' };
  }
  async interrupt(): Promise<boolean> {
    return true;
  }
  activeRunId(): string | null {
    return null;
  }
  subscribeSession(): () => void {
    return () => undefined;
  }
  listSessions(limit?: number) {
    return this.sessions.slice(0, limit ?? 40);
  }
  loadEvents() {
    return [];
  }
  listAskPending(sessionId?: string) {
    return sessionId === undefined
      ? this.askPending
      : this.askPending.filter((p) => p.sessionId === sessionId);
  }
  async answerAsk(input: { requestId: string; answers: Record<string, string> }) {
    this.answered.push({ requestId: input.requestId, answers: input.answers });
    this.askPending = [];
    return true;
  }
  async cancelAsk(): Promise<boolean> {
    return true;
  }
  listPermissionPending() {
    return [];
  }
  decidePermission(input: { requestId: string; decision: string; reason?: string }): boolean {
    this.decided.push({
      requestId: input.requestId,
      decision: input.decision,
      ...(input.reason !== undefined ? { reason: input.reason } : {}),
    });
    return true;
  }
}

class FakeApi {
  cards: Array<{ chatId: string; card: FeishuCard }> = [];
  texts: Array<{ chatId: string; text: string }> = [];
  patches: Array<{ messageId: string; card: FeishuCard }> = [];

  files: Array<{ chatId: string; fileName: string; content: string }> = [];
  images: Array<{ chatId: string; fileName: string; content: Uint8Array }> = [];
  medias: Array<{ chatId: string; fileName: string; content: Uint8Array }> = [];
  failImage = false;
  failMedia = false;

  async sendImage(input: {
    chatId: string;
    fileName: string;
    content: Uint8Array;
  }): Promise<{ messageId: string }> {
    if (this.failImage) throw new Error('image upload failed');
    this.images.push({ chatId: input.chatId, fileName: input.fileName, content: input.content });
    return { messageId: `om_image_${this.images.length}` };
  }
  async sendMedia(input: {
    chatId: string;
    fileName: string;
    content: Uint8Array;
  }): Promise<{ messageId: string }> {
    if (this.failMedia) throw new Error('media upload failed');
    this.medias.push({ chatId: input.chatId, fileName: input.fileName, content: input.content });
    return { messageId: `om_media_${this.medias.length}` };
  }

  async sendCard(input: { chatId: string; card: FeishuCard }) {
    this.cards.push({ chatId: input.chatId, card: input.card });
    return { messageId: `om_card_${this.cards.length}` };
  }
  async sendText(input: { chatId: string; text: string }) {
    this.texts.push({ chatId: input.chatId, text: input.text });
    return { messageId: 'om_text' };
  }
  async updateCard(input: { messageId: string; card: FeishuCard }) {
    this.patches.push(input);
  }
  async uploadFile(input: { chatId: string; fileName: string; content: string | Uint8Array }) {
    this.files.push({
      chatId: input.chatId,
      fileName: input.fileName,
      content:
        typeof input.content === 'string'
          ? input.content
          : Buffer.from(input.content).toString('utf-8'),
    });
    return { messageId: 'om_file' };
  }
}

function makeService(overrides: Partial<RemoteFeishuSettings> = {}) {
  const repo = new FakeRepo();
  const runtime = new FakeRuntime();
  const api = new FakeApi();
  const service = new RemoteService({
    settings: { ...SETTINGS, ...overrides },
    repo: repo as unknown as RemoteRepository,
    runtime,
    api,
    transport: {
      async start() {},
      async stop() {},
      status: () => ({ connected: true, lastError: null }),
    },
    dataDir: mkdtempSync(join(tmpdir(), 'shanhai-remote-test-')),
    logger: () => undefined,
  });
  return { service, repo, runtime, api };
}

function makeMediaWorkspace(): string {
  const root = mkdtempSync(join(tmpdir(), 'shanhai-remote-media-'));
  mkdirSync(join(root, 'image-out'), { recursive: true });
  mkdirSync(join(root, 'video-out'), { recursive: true });
  writeFileSync(join(root, 'image-out', 'a.png'), Buffer.from([0x89, 0x50, 0x4e, 0x47]));
  writeFileSync(join(root, 'video-out', 'v.mp4'), Buffer.from([0, 0, 0, 0x18, 0x66, 0x74, 0x79]));
  return root;
}

/** 把一段 assistant 正文送进 run 事件链（message.completed → run.completed）。 */
function emitRun(service: RemoteService, text: string): void {
  const raw = service as unknown as {
    appendLine: (sessionId: string, line: string) => void;
    onRuntimeEvent: (sessionId: string, event: unknown) => void;
  };
  raw.appendLine('s-1', '▶ 开始运行');
  raw.onRuntimeEvent('s-1', {
    kind: 'message.completed',
    runId: 'r-1',
    message: { parts: [{ type: 'text', text }] },
  });
  raw.onRuntimeEvent('s-1', {
    kind: 'run.completed',
    runId: 'r-1',
    status: 'completed',
    usage: { promptTokens: 1, completionTokens: 2, costUsd: 0 },
  });
}

describe('splitThinking', () => {
  it('剥离正文里的思考块，只留回答', () => {
    expect(splitThinking('<thinking>推理</thinking>回答')).toEqual({
      text: '回答',
      thinking: '推理',
    });
    expect(splitThinking('普通回答').text).toBe('普通回答');
  });
});

describe('RemoteService', () => {
  it('未绑定话题的文本消息 → 发启动卡', async () => {
    const { service, api, runtime } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage(MESSAGE);
    expect(runtime.sent).toHaveLength(0);
    expect(JSON.stringify(api.cards[0]?.card)).toContain('launcher.submit');
  });

  it('非白名单用户被忽略，但会收到 open_id 提示', async () => {
    const { service, api } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage({ ...MESSAGE, sender: { openId: 'ou_other' } });
    expect(api.cards).toHaveLength(0);
    expect(api.texts[0]?.text).toContain('ou_other');
  });

  it('卡片回答 ask_user → 调 answerAsk 并回「已提交」卡片', async () => {
    const { service, repo, runtime } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    runtime.askPending = [
      {
        requestId: 'h-1',
        sessionId: 's-1',
        runId: 'r-1',
        createdAt: new Date().toISOString(),
        timeoutAt: null,
        questions: [
          {
            header: '包管理器',
            question: '选哪个？',
            multiSelect: false,
            options: [{ label: 'pnpm', description: '快' }],
          },
        ],
      },
    ];
    const svc = service as unknown as {
      onCardAction: (a: FeishuInboundAction) => Promise<{ toast?: { content: string } }>;
    };
    const res = await svc.onCardAction({
      eventId: 'act:1',
      messageId: 'om_ask',
      chatId: 'chat_1',
      chatType: 'p2p',
      threadKey: 'chat_1',
      sender: { openId: 'ou_user' },
      value: { k: 'ask.answer', requestId: 'h-1', q: 0, labels: 'pnpm' },
      formValue: {},
    });
    expect(runtime.answered[0]?.answers).toEqual({ '0': 'pnpm' });
    expect(res.toast?.content).toBe('已提交');
  });

  it('launcher 提交 → 创建会话并发送首条消息', async () => {
    const { service, runtime, api } = makeService();
    const svc = service as unknown as {
      onCardAction: (a: FeishuInboundAction) => Promise<{ toast?: { content: string } }>;
    };
    const res = await svc.onCardAction({
      eventId: 'act:2',
      messageId: 'om_launcher',
      chatId: 'chat_1',
      chatType: 'p2p',
      threadKey: 'chat_1',
      sender: { openId: 'ou_user' },
      value: { k: 'launcher.submit' },
      formValue: { project: 'codel', task: '修登录页' },
    });
    expect(res.toast?.content).toBe('已开始');
    expect(runtime.created).toBe(1);
    expect(runtime.sent[0]?.text).toBe('修登录页');
    expect(api.cards.length).toBe(0);
  });

  it('重复投递同一消息不会重复处理', async () => {
    const { service, api } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage(MESSAGE);
    await svc.onMessage(MESSAGE);
    expect(api.cards).toHaveLength(1);
  });

  it('桌面会话 → 自动建话题并绑定（sessionSyncChatId）', async () => {
    const { service, api, repo } = makeService({ sessionSyncChatId: 'chat_sync' });
    (service as unknown as { running: boolean }).running = true;
    const ok = await service.notifySessionCreated({
      sessionId: 's-desktop',
      workspaceRoot: 'D:/codeL',
      title: '桌面会话',
    });
    expect(ok).toBe(true);
    expect(JSON.stringify(api.cards[0]?.card)).toContain('s-desktop');
    const thread = repo.getThread('chat_sync', 'om_card_1');
    expect(thread?.['sessionId']).toBe('s-desktop');
  });

  it('未配置同步群 → 不建话题', async () => {
    const { service, api } = makeService();
    (service as unknown as { running: boolean }).running = true;
    const ok = await service.notifySessionCreated({
      sessionId: 's-desktop',
      workspaceRoot: 'D:/codeL',
      title: '桌面会话',
    });
    expect(ok).toBe(false);
    expect(api.cards).toHaveLength(0);
  });

  it('未配置同步群 → 用学到的单聊 chat_id 同步会话', async () => {
    const { service, api, repo } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage(MESSAGE);
    api.cards.length = 0;
    (service as unknown as { running: boolean }).running = true;
    const ok = await service.notifySessionCreated({
      sessionId: 's-desktop',
      workspaceRoot: 'D:/codeL',
      title: '桌面会话',
    });
    expect(ok).toBe(true);
    expect(api.cards[0]?.chatId).toBe('chat_1');
    expect(repo.getThread('chat_1', 'chat_1')?.['sessionId']).toBe('s-desktop');
  });

  it('/new <别名> <任务>：换项目开新会话并重绑当前对话', async () => {
    const { service, repo, runtime } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage({ ...MESSAGE, eventId: 'msg:new', text: '/new codel 修登录页' });
    expect(runtime.created).toBe(1);
    expect(runtime.sent).toHaveLength(1);
    expect(runtime.sent[0]?.text).toBe('修登录页');
    expect(repo.getThread('chat_1', 'chat_1')?.['sessionId']).toBe('s-1');
  });

  it('/new 不带别名 → 用默认项目，整段当任务', async () => {
    const { service, runtime } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage({ ...MESSAGE, eventId: 'msg:new2', text: '/new 做点事' });
    expect(runtime.created).toBe(1);
    expect(runtime.sent[0]?.text).toBe('做点事');
  });

  it('/new 别名命中 → 用该项目的目录', async () => {
    const { service, runtime } = makeService();
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage({ ...MESSAGE, eventId: 'msg:new3', text: '/new codel 修登录页' });
    expect(runtime.created).toBe(1);
    expect(runtime.sent[0]?.text).toBe('修登录页');
  });

  it('单入口：配置同步群后，私聊普通任务只回提示、不建会话', async () => {
    const { service, runtime, api } = makeService({ sessionSyncChatId: 'chat_sync' });
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage(MESSAGE);
    expect(runtime.created).toBe(0);
    expect(api.texts[0]?.text).toContain('同步群');
  });

  it('进度卡不展示工具调用细节', async () => {
    const { service, repo, api } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    const raw = service as unknown as {
      appendLine: (sessionId: string, line: string) => void;
      onRuntimeEvent: (sessionId: string, event: unknown) => void;
    };
    raw.onRuntimeEvent('s-1', {
      kind: 'run.started',
      runId: 'r-1',
    });
    raw.onRuntimeEvent('s-1', {
      kind: 'tool.call.started',
      runId: 'r-1',
      toolCallId: 't-1',
      name: 'bash',
      args: {},
      tier: 'auto',
    });
    await new Promise((resolve) => setTimeout(resolve, 30));
    const all = [
      ...api.cards.map((entry) => JSON.stringify(entry.card)),
      ...api.patches.map((entry) => JSON.stringify(entry.card)),
    ].join('');
    expect(all.length).toBeGreaterThan(0);
    expect(all).not.toContain('bash');
    expect(all).not.toContain('工具调用失败');
  });

  it('run 结束：短结论只发一条结果卡（思考折叠在里面）', async () => {
    const { service, repo, api } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    const raw = service as unknown as {
      appendLine: (sessionId: string, line: string) => void;
      onRuntimeEvent: (sessionId: string, event: unknown) => void;
    };
    raw.appendLine('s-1', '▶ 开始运行');
    raw.onRuntimeEvent('s-1', {
      kind: 'reasoning.delta',
      runId: 'r-1',
      text: '先定位入口文件',
    });
    raw.onRuntimeEvent('s-1', {
      kind: 'message.completed',
      runId: 'r-1',
      message: { parts: [{ type: 'text', text: '## 结论\n改好了' }] },
    });
    raw.onRuntimeEvent('s-1', {
      kind: 'run.completed',
      runId: 'r-1',
      status: 'completed',
      usage: { promptTokens: 1, completionTokens: 2, costUsd: 0 },
    });
    // 同一 run 重复到达 run.completed → 不应再发第二条结果
    raw.onRuntimeEvent('s-1', {
      kind: 'run.completed',
      runId: 'r-1',
      status: 'completed',
      usage: { promptTokens: 1, completionTokens: 2, costUsd: 0 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    const results = api.cards.filter((entry) =>
      JSON.stringify(entry.card).includes('"content":"回答"'),
    );
    expect(results).toHaveLength(1);
    const text = JSON.stringify(results[0]?.card);
    expect(text).toContain('collapsible_panel');
    expect(text).toContain('先定位入口文件');
    expect(text).toContain('## 结论');
    expect(api.files).toHaveLength(0);
  });

  it('run 结束：超长结论只发一个 .md 文件（不分多卡片）', async () => {
    const { service, repo, api } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    const raw = service as unknown as {
      appendLine: (sessionId: string, line: string) => void;
      onRuntimeEvent: (sessionId: string, event: unknown) => void;
    };
    raw.appendLine('s-1', '▶ 开始运行');
    raw.onRuntimeEvent('s-1', {
      kind: 'reasoning.delta',
      runId: 'r-1',
      text: 'THINK-MARK 这段思考不应出现在飞书文件里',
    });
    raw.onRuntimeEvent('s-1', {
      kind: 'message.completed',
      runId: 'r-1',
      message: {
        parts: [
          {
            type: 'text',
            text: `${'内容'.repeat(2_000)}END-MARK`,
          },
        ],
      },
    });
    raw.onRuntimeEvent('s-1', {
      kind: 'run.completed',
      runId: 'r-1',
      status: 'completed',
      usage: { promptTokens: 1, completionTokens: 2, costUsd: 0 },
    });
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(api.files).toHaveLength(1);
    expect(api.files[0]?.fileName.endsWith('.md')).toBe(true);
    expect(api.files[0]?.content).toContain('END-MARK');
    // 思考过程（reasoning.delta）不进飞书文件
    expect(api.files[0]?.content).not.toContain('THINK-MARK');
    expect(
      api.cards.filter((entry) => JSON.stringify(entry.card).includes('"content":"回答"')),
    ).toHaveLength(0);
  });

  it('审批：拒绝可带原因、可全局允许', async () => {
    const { service, runtime } = makeService({ allowBroadScope: true });
    const svc = service as unknown as {
      onCardAction: (a: FeishuInboundAction) => Promise<{ toast?: { content: string } }>;
    };
    await svc.onCardAction({
      eventId: 'act:deny',
      messageId: 'om_perm',
      chatId: 'chat_1',
      chatType: 'p2p',
      threadKey: 'chat_1',
      sender: { openId: 'ou_user' },
      value: { k: 'perm.decide', requestId: 'p-1', decision: 'deny' },
      formValue: { reason: '命令范围太大' },
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.decided[0]).toEqual({
      requestId: 'p-1',
      decision: 'deny',
      reason: '命令范围太大',
    });
    await svc.onCardAction({
      eventId: 'act:global',
      messageId: 'om_perm',
      chatId: 'chat_1',
      chatType: 'p2p',
      threadKey: 'chat_1',
      sender: { openId: 'ou_user' },
      value: { k: 'perm.decide', requestId: 'p-2', decision: 'allow_global' },
      formValue: {},
    });
    await new Promise((resolve) => setImmediate(resolve));
    expect(runtime.decided[1]?.decision).toBe('allow_global');
  });

  it('审批：重复点击同一请求幂等回放，不重复决策也不报错', async () => {
    const { service, runtime } = makeService({ allowBroadScope: true });
    const svc = service as unknown as {
      onCardAction: (a: FeishuInboundAction) => Promise<{ toast?: { content: string } }>;
    };
    const action: FeishuInboundAction = {
      eventId: 'act:once',
      messageId: 'om_perm',
      chatId: 'chat_1',
      chatType: 'p2p',
      threadKey: 'chat_1',
      sender: { openId: 'ou_user' },
      value: { k: 'perm.decide', requestId: 'p-9', decision: 'allow' },
      formValue: {},
    };
    const first = await svc.onCardAction(action);
    const second = await svc.onCardAction({ ...action, eventId: 'act:once-again' });
    await new Promise((resolve) => setImmediate(resolve));
    expect(first.toast?.content).toBe('已允许（本次）');
    expect(second.toast?.content).toBe('已允许（本次）');
    expect(runtime.decided).toHaveLength(1);
  });

  it('/sessions 列出同项目的桌面会话', async () => {
    const { service, runtime, api } = makeService();
    runtime.sessions = [
      {
        id: 's-desktop',
        title: '桌面里的会话',
        status: 'idle',
        workspaceRoot: 'D:/codeL',
        updatedAt: new Date().toISOString(),
        activeRunId: null,
      },
      {
        id: 's-other',
        title: '别的项目',
        status: 'idle',
        workspaceRoot: 'D:/other',
        updatedAt: new Date().toISOString(),
        activeRunId: null,
      },
    ];
    const svc = service as unknown as {
      onMessage: (m: FeishuInboundMessage) => Promise<void>;
    };
    await svc.onMessage({ ...MESSAGE, eventId: 'msg:sessions', text: '/sessions' });
    const json = JSON.stringify(api.cards[0]?.card);
    expect(json).toContain('s-desktop');
    expect(json).not.toContain('s-other');
  });

  it('run 结束：resource 图片 fence → 发图片消息，卡片里不再出现代码块', async () => {
    const { service, repo, api, runtime } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    runtime.workspaceRoot = makeMediaWorkspace();
    emitRun(
      service,
      [
        '图片已生成。',
        '',
        '```resource',
        'kind: image',
        'path: image-out/a.png',
        'title: 图一',
        '```',
      ].join('\n'),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(api.images).toHaveLength(1);
    expect(api.images[0]?.fileName).toBe('a.png');
    expect(api.medias).toHaveLength(0);
    const allCards = api.cards.map((entry) => JSON.stringify(entry.card)).join('\n');
    expect(allCards).toContain('图片已生成。');
    expect(allCards).not.toContain('```resource');
    expect(allCards).not.toContain('path: image-out/a.png');
  });

  it('run 结束：视频 fence → 发 media 消息', async () => {
    const { service, repo, api, runtime } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    runtime.workspaceRoot = makeMediaWorkspace();
    emitRun(
      service,
      [
        '视频已生成。',
        '',
        '```resource',
        'kind: video',
        'path: video-out/v.mp4',
        'title: 视频一',
        '```',
      ].join('\n'),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(api.medias).toHaveLength(1);
    expect(api.medias[0]?.fileName).toBe('v.mp4');
    expect(api.images).toHaveLength(0);
  });

  it('图片消息失败 → 自动降级为文件消息，不影响结果卡', async () => {
    const { service, repo, api, runtime } = makeService();
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    runtime.workspaceRoot = makeMediaWorkspace();
    api.failImage = true;
    emitRun(
      service,
      ['降级测试。', '', '```resource', 'kind: image', 'path: image-out/a.png', '```'].join('\n'),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(api.images).toHaveLength(0);
    expect(api.files.some((entry) => entry.fileName === 'a.png')).toBe(true);
    expect(api.cards.map((entry) => JSON.stringify(entry.card)).join('')).toContain('降级测试。');
  });

  it('deliverMedia=false → 保持改造前行为（只发卡片，fence 原样保留）', async () => {
    const { service, repo, api, runtime } = makeService({ deliverMedia: false });
    repo.sessions.set('s-1', { sessionId: 's-1', chatId: 'chat_1', threadKey: 'chat_1' });
    runtime.workspaceRoot = makeMediaWorkspace();
    emitRun(
      service,
      ['关闭开关。', '', '```resource', 'kind: image', 'path: image-out/a.png', '```'].join('\n'),
    );
    await new Promise((resolve) => setTimeout(resolve, 30));

    expect(api.images).toHaveLength(0);
    expect(api.files).toHaveLength(0);
    const allCards = api.cards.map((entry) => JSON.stringify(entry.card)).join('\n');
    expect(allCards).toContain('```resource');
  });
});

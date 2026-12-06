// §remote-v1 — 飞书远程控制服务（核心编排）。
//
//   职责：
//     1) 入站：消息 → 启动卡 / 直接发任务 / 命令；卡片回调 → 答案 / 审批 / 待办
//     2) 出站：run 事件 → 进度卡（原地更新、节流）+ ask_user / permission / mission 卡片
//     3) 待办：启动与每 60s 对账一次，卡片状态与 SQLite 真相保持一致
//     4) 历史：/history 或按钮导出 Markdown 文件到会话
//
//   §0.1 hard rule 10：所有飞书 API / 卡片更新失败都只记日志，不影响 run 主链路。

import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { basename, extname, join, relative, resolve, sep } from 'node:path';
import { type AgentEvent, newUuidV7 } from '@shanhai/contracts';
import type { RemotePendingRecord, RemoteRepository } from '@shanhai/storage';
import {
  buildAskCard,
  buildCardTransferredCard,
  buildEntryCard,
  buildHelpCard,
  buildLauncherCard,
  buildMissionCard,
  buildNoticeCard,
  buildPendingCenterCard,
  buildPermissionCard,
  buildProgressCard,
  buildResultCard,
  buildRulesCard,
  buildSessionsCard,
  buildSessionTopicCard,
  clip,
} from './cards.ts';
import { parseRemoteIntent, type RemoteRuleScope } from './intents.ts';
import { RemoteLease } from './lease.ts';
import { buildSessionMarkdown, splitThinking } from './markdown.ts';
import {
  type CollectMediaResult,
  collectMediaDeliverables,
  type MediaDeliverable,
} from './outbound-media.ts';
import { readUiState, writeUiState } from './settings.ts';
import type {
  FeishuActionResponse,
  FeishuApiPort,
  FeishuAttachment,
  FeishuCard,
  FeishuInboundAction,
  FeishuInboundMessage,
  FeishuTransportPort,
  RemoteAskPending,
  RemoteFeishuSettings,
  RemoteLogger,
  RemoteMissionPending,
  RemoteMissionPort,
  RemotePermissionPending,
  RemoteProjectConfig,
  RemoteRuntimePort,
  RemoteServiceStatus,
  RemoteSessionInfo,
} from './types.ts';

const PLATFORM = 'feishu';

interface ProgressState {
  messageId: string;
  chatId: string;
  threadKey: string;
  replyTo?: string;
  lines: string[];
  lastPatchAt: number;
  finalText: string;
  /** 流式摘要缓冲（最近一段生成内容；streamMode=off 时不写入） */
  streamText: string;
  /** 流式摘要缓冲（最近一段思考内容；streamMode=off 时不写入） */
  streamThinking: string;
  /** 本轮 run 的完整思考内容（run 结束时随结果一起给出） */
  finalThinking: string;
  /** §remote-user-input：最近一条用户输入文本（卡片上展示，让用户确认「我发的话被收到了」） */
  lastUserInput: string;
  /** §remote-queue：排队中的消息条数 */
  queuedCount: number;
  status: string;
  running: boolean;
  timer: NodeJS.Timeout | null;
}

const MAX_UPLOAD_BYTES = 20 * 1024 * 1024;
const MAX_STREAM_CHARS = 4_000;
const MAX_THINKING_CHARS = 4_000;
/** 完整思考最多留这么多字（防止超长推理把内存/文件撑爆） */
const MAX_THINKING_TOTAL = 20_000;
/** 结果卡能装下的正文 / 思考上限；超过就改发 .md 文件（保证只有一条消息） */
const RESULT_CARD_MAX_CHARS = 3_500;
const RESULT_CARD_THINKING_MAX = 3_500;

export interface RemoteServiceDeps {
  settings: RemoteFeishuSettings;
  repo: RemoteRepository;
  runtime: RemoteRuntimePort;
  api: FeishuApiPort;
  transport: FeishuTransportPort;
  dataDir: string;
  mission?: RemoteMissionPort;
  logger?: RemoteLogger;
  now?: () => string;
  /** 上下文占用（当前 / 上限 tokens）；与桌面右栏同一数据源。 */
  contextUsage?: (sessionId: string) => { used: number; total: number } | null;
}

export class RemoteService {
  private readonly deps: RemoteServiceDeps;
  private readonly lease: RemoteLease;
  private readonly logger: RemoteLogger;
  private readonly now: () => string;
  private readonly progress = new Map<string, ProgressState>();
  private readonly partialAnswers = new Map<string, Record<string, string>>();
  private readonly lastMessageByThread = new Map<string, string>();
  /** §remote-tool-name：toolCallId → 工具名（completed 事件不带 name，需从 started 查） */
  private readonly toolNames = new Map<string, string>();
  /** §remote-user-input：新会话的首条用户输入（ProgressState 尚未创建时暂存于此，
   *   首次 ensureProgressState 时取走，保证第一张进度卡就展示「你刚发的内容」）。 */
  private readonly pendingUserInput = new Map<string, string>();
  /** 已处理的审批 requestId → 结果文案（飞书回调重试时幂等回放） */
  private readonly resolvedPermissions = new Map<string, string>();
  private readonly launcherMessage = new Map<string, string>();
  private readonly subscriptions = new Map<string, () => void>();
  private readonly ensureInFlight = new Set<string>();
  /** 每会话最后一次已下发结果的 runId（防止同一 run 重复投递） */
  private readonly deliveredRun = new Map<string, string>();
  private p2pChats: Record<string, string> | null = null;
  private reconcileTimer: NodeJS.Timeout | null = null;
  private running = false;
  private lastError: string | null = null;

  constructor(deps: RemoteServiceDeps) {
    this.deps = deps;
    this.lease = new RemoteLease(deps.dataDir);
    this.logger = deps.logger ?? (() => undefined);
    this.now = deps.now ?? (() => new Date().toISOString());
  }

  // ── lifecycle ─────────────────────────────────────────────────────

  async start(): Promise<void> {
    if (this.running) return;
    if (!this.deps.settings.enabled) {
      this.logger('[remote] settings.enabled=false，跳过启动');
      return;
    }
    if (this.deps.settings.appId.length === 0 || this.deps.settings.appSecret.length === 0) {
      throw new Error('飞书远程未配置 appId / appSecret');
    }
    this.lease.acquire();
    try {
      await this.deps.transport.start({
        onMessage: (message) => this.onMessage(message),
        onCardAction: (action) => this.onCardAction(action),
      });
    } catch (e) {
      this.lease.release();
      this.lastError = (e as Error).message;
      throw e;
    }
    this.running = true;
    this.lastError = this.deps.transport.status().lastError;
    this.resubscribeAll();
    // §remote-entry-card：同步群维护一条常驻「新建会话」入口（重启原地更新，不刷屏）
    const syncChat = this.deps.settings.sessionSyncChatId;
    if (syncChat !== null && syncChat.length > 0) {
      void this.sendEntryCard(syncChat).catch((e: unknown) =>
        this.logger('[remote] 入口卡同步失败', e),
      );
    }
    void this.reconcile();
    this.reconcileTimer = setInterval(() => {
      void this.reconcile();
    }, 60_000);
    if (typeof this.reconcileTimer.unref === 'function') this.reconcileTimer.unref();
    this.logger('[remote] feishu bridge started');
  }

  async stop(): Promise<void> {
    if (!this.running) {
      this.lease.release();
      return;
    }
    this.running = false;
    if (this.reconcileTimer !== null) {
      clearInterval(this.reconcileTimer);
      this.reconcileTimer = null;
    }
    for (const off of this.subscriptions.values()) {
      try {
        off();
      } catch {
        // §0.1 hard rule 10
      }
    }
    this.subscriptions.clear();
    for (const st of this.progress.values()) {
      if (st.timer !== null) clearTimeout(st.timer);
    }
    this.progress.clear();
    try {
      await this.deps.transport.stop();
    } catch {
      // §0.1 hard rule 10
    }
    this.lease.release();
    this.logger('[remote] feishu bridge stopped');
  }

  /**
   * §remote-sync：桌面端新建会话 → 在「会话同步群」建话题并绑定，之后进度 / 回复都走该话题。
   *   非侵入：调用方（desktop ipc-router）只在创建成功后回调；失败只记日志。
   */
  async notifySessionCreated(input: {
    sessionId: string;
    workspaceRoot: string;
    title: string;
  }): Promise<boolean> {
    if (!this.running) return false;
    // §remote-sync-p2p：优先用「会话同步群」；未配置时退化为与第一个白名单用户的单聊
    //   （单聊 chat_id 从该用户的入站消息里学到，见 rememberP2pChat）。
    const configured = this.deps.settings.sessionSyncChatId;
    const useGroup = configured !== null && configured.length > 0;
    const firstOpenId = this.deps.settings.allowedOpenIds[0] ?? '';
    const chatId = useGroup ? configured : (this.p2pChatOf(firstOpenId) ?? '');
    if (chatId.length === 0) {
      this.logger(
        '[remote] 会话未同步：未配置 sessionSyncChatId，且尚未知道手机单聊 chat_id（请先在手机上给机器人发一条消息，或在设置里填「会话同步群 chat_id」）',
      );
      return false;
    }
    try {
      if (this.deps.repo.getSession(input.sessionId) !== null) return false;
      // §remote-sync-all：桌面端自己建的会话直接同步，不再要求工作区在飞书项目白名单里。
      //   白名单只约束「远程发起」的新会话（启动卡 / /use），不限制桌面会话的展示与续聊。
      //   否则用户每换一个工作目录就要手动加一次项目，新会话在手机上完全看不到。
      const card = buildSessionTopicCard({
        title: input.title,
        workspaceRoot: input.workspaceRoot,
        sessionId: input.sessionId,
      });
      let messageId = '';
      let topicId: string | undefined;
      if (useGroup) {
        try {
          const sent = await this.deps.api.sendCard({ chatId, card, asThread: true });
          messageId = sent.messageId;
          topicId = sent.threadId;
        } catch (e) {
          // 普通群（非话题群）不支持 reply_in_thread → 退化为普通消息。
          //   此时所有卡片只会散落在群消息流里，建议在群设置里开启「话题模式」。
          this.logger('[remote] 建话题失败（同步群可能未开启「话题模式」），已退化为普通消息', e);
          ({ messageId } = await this.deps.api.sendCard({ chatId, card }));
        }
      } else {
        ({ messageId } = await this.deps.api.sendCard({ chatId, card }));
      }
      if (messageId.length === 0) return false;
      // 群话题：根消息 id 即入站消息的 thread_id / root_id；单聊没有话题，thread 键固定为 chat_id
      const threadKey = useGroup ? messageId : chatId;
      this.deps.repo.setThread({
        platform: PLATFORM,
        chatId,
        threadKey,
        sessionId: input.sessionId,
        workspaceRoot: input.workspaceRoot,
        updatedAt: this.now(),
      });
      // §remote-topic-keys：话题群里飞书还会给一个 thread_id（omt_...），入站消息与卡片回调
      //   带的通常是它 —— 再绑一份别名，保证「在话题里发消息」能路由回这个会话。
      if (useGroup && topicId !== undefined && topicId.length > 0 && topicId !== threadKey) {
        this.deps.repo.setThread({
          platform: PLATFORM,
          chatId,
          threadKey: topicId,
          sessionId: input.sessionId,
          workspaceRoot: input.workspaceRoot,
          updatedAt: this.now(),
        });
        this.lastMessageByThread.set(threadId(chatId, topicId), messageId);
      }
      this.deps.repo.upsertSession({
        sessionId: input.sessionId,
        platform: PLATFORM,
        chatId,
        threadKey,
        workspaceRoot: input.workspaceRoot,
        title: input.title,
        createdAt: this.now(),
      });
      this.lastMessageByThread.set(threadId(chatId, threadKey), messageId);
      this.subscribe(input.sessionId);
      this.logger(
        `[remote] desktop session ${input.sessionId} synced to ${useGroup ? 'topic' : 'p2p'} ${messageId}`,
      );
      return true;
    } catch (e) {
      this.logger('[remote] notifySessionCreated failed', e);
      return false;
    }
  }

  status(): RemoteServiceStatus {
    const transport = this.deps.transport.status();
    let boundSessions = 0;
    try {
      boundSessions = this.deps.repo.listAllSessions(PLATFORM).length;
    } catch {
      boundSessions = 0;
    }
    let pending = 0;
    try {
      pending = this.deps.repo.listPending({ platform: PLATFORM, state: 'open' }).length;
    } catch {
      pending = 0;
    }
    return {
      running: this.running,
      connected: transport.connected,
      lastError: transport.lastError ?? this.lastError,
      allowedUsers: this.deps.settings.allowedOpenIds.length,
      projects: this.deps.settings.projects.length,
      boundSessions,
      pending,
    };
  }

  // ── inbound: 消息 ──────────────────────────────────────────────────

  private async onMessage(message: FeishuInboundMessage): Promise<void> {
    try {
      const text = message.text.trim();
      // §remote-diag：先记入站日志（含白名单不匹配的场景），打包版靠 remote.log 排查
      this.logger(
        `[remote] inbound chat=${message.chatId} type=${message.chatType} user=${message.sender.openId} text=${clip(text, 80)}`,
      );
      if (message.chatType === 'p2p') this.rememberP2pChat(message.sender.openId, message.chatId);
      if (!this.deps.repo.markSeen(message.eventId, PLATFORM, this.now())) return;
      this.lastMessageByThread.set(threadId(message.chatId, message.threadKey), message.messageId);
      if (!this.isAllowed(message.sender.openId)) {
        const allowed = this.deps.settings.allowedOpenIds;
        this.logger(
          `[remote] 拒绝：open_id=${message.sender.openId} 不在白名单 [${allowed.join(', ')}]`,
        );
        await this.replyText(
          message,
          `你不在允许名单，无法执行任务。\nopen_id：${message.sender.openId}\n请把它加入电脑端「设置 → 飞书 · 远程控制 → 允许使用者」后点「重启桥」。`,
        );
        return;
      }
      // /where 在群模式检查之前：groupMode=off 时也要能查到群 chat_id（配置同步群用）
      if (text === '/where' || text === 'where') {
        await this.replyText(
          message,
          `chat_id: ${message.chatId}\nthread: ${message.threadKey}\n类型: ${message.chatType}`,
        );
        return;
      }
      // 会话同步群是用户显式配置的群 → 即使 groupMode=off 也放行
      const isSyncChat = this.deps.settings.sessionSyncChatId === message.chatId;
      if (message.chatType === 'group' && this.deps.settings.groupMode === 'off' && !isSyncChat) {
        await this.replyText(message, '当前远程只支持单聊；群聊请在话题中 @我（或改用单聊）。');
        return;
      }
      const attachments = message.attachments ?? [];
      if (text.length === 0 && attachments.length === 0) {
        await this.replyText(message, '收到空消息。直接发一句任务描述，或发 /help 查看命令。');
        return;
      }
      if (attachments.length > 0) {
        // 附件优先：保存到会话工作区并把路径交给模型（文本作为附带需求）
        await this.handleAttachments(message, attachments, text);
        return;
      }
      const intent = parseRemoteIntent(text);
      switch (intent.kind) {
        case 'help':
          await this.sendCard(message, buildHelpCard());
          return;
        case 'new':
          await this.sendEntryCard(this.entryCardChatId(message));
          return;
        case 'newTask': {
          const target = this.resolveNewTarget(intent.alias, intent.text);
          if (target === null) {
            await this.replyText(message, this.projectListHint());
            return;
          }
          if (this.isP2pCommandsOnly(message)) {
            await this.newSessionInGroup(message, target.project.alias, target.task);
            return;
          }
          await this.newSessionInProject(message, target.project.alias, target.task);
          return;
        }
        case 'pending':
          await this.sendCard(message, this.buildPendingCenter());
          return;
        case 'sessions':
          await this.sendCard(message, this.buildSessions(message));
          return;
        case 'use':
          await this.useProject(message, intent.alias);
          return;
        case 'switch':
          await this.switchSession(message, intent.target);
          return;
        case 'stop':
          await this.stopCurrent(message);
          return;
        case 'steer':
          await this.steerCurrent(message, intent.text);
          return;
        case 'history':
          await this.exportCurrent(message, intent.limit);
          return;
        case 'rules':
          await this.sendRules(message);
          return;
        case 'ruleAdd':
          await this.addRuleFromCommand(message, intent.scope, intent.effect, intent.toolName);
          return;
        case 'ruleRemove':
          await this.removeRuleFromCommand(message, intent.id);
          return;
        case 'send':
          await this.sendWorkspaceFile(message, intent.path);
          return;
        case 'unknown':
          await this.replyText(message, `未知命令 ${intent.command}。发 /help 查看可用命令。`);
          return;
        case 'task':
          if (this.isP2pCommandsOnly(message)) {
            await this.replyText(
              message,
              '当前已启用「单入口」：任务请在同步群的会话话题里发起（那边会实时同步进度）。\n私聊仅保留命令，例如 /new <项目别名> <任务>、/sessions、/stop、/help。',
            );
            return;
          }
          await this.handleTask(message, intent.text);
          return;
      }
    } catch (e) {
      this.logger('[remote] onMessage failed', e);
    }
  }

  private async handleTask(message: FeishuInboundMessage, text: string): Promise<void> {
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    if (thread?.sessionId !== null && thread?.sessionId !== undefined) {
      if (!this.deps.runtime.sessionExists(thread.sessionId)) {
        // 会话被删除：保留 workspace，下一条消息开新会话
        this.deps.repo.setThread({
          platform: PLATFORM,
          chatId: message.chatId,
          threadKey: message.threadKey,
          sessionId: null,
          workspaceRoot: thread.workspaceRoot,
          updatedAt: this.now(),
        });
        await this.startNewSession(message, thread.workspaceRoot, text);
        return;
      }
      const asks = this.deps.runtime.listAskPending(thread.sessionId);
      if (asks.length > 0 && this.deps.runtime.activeRunId(thread.sessionId) === null) {
        await this.answerAskWithText(thread.sessionId, asks, text, message);
        return;
      }
      // §remote-user-input：把用户本次输入写入进度状态，卡片上展示「你刚发的内容」
      const st = this.ensureProgressState(thread.sessionId);
      if (st) {
        st.lastUserInput = text;
        st.replyTo = message.messageId;
        // §remote-card-transfer：已有进度卡时，旧卡标记为「已转移」并清空 messageId，
        //   让下一次 flushProgress 发一张新卡（reply 到用户最新消息），卡片出现在话题底部。
        if (st.messageId.length > 0) {
          const oldMessageId = st.messageId;
          st.messageId = '';
          void this.deps.api
            .updateCard({
              messageId: oldMessageId,
              card: buildCardTransferredCard(),
            })
            .catch((e: unknown) => this.logger('[remote] transfer old card failed', e));
        }
        // 立即发新卡（不等事件）：排队场景下 run 未启动、不会有事件触发 flushProgress
        this.flushProgress(thread.sessionId, true);
      }
      const result = await this.deps.runtime.send(thread.sessionId, text, 'auto');
      if (result.queued) {
        if (st) st.queuedCount = 1;
        await this.replyText(message, '当前任务运行中，已排队；本轮结束后自动执行。');
      } else if (result.steered) {
        await this.replyText(message, '已插入当前任务（下一轮模型调用生效）。');
      }
      return;
    }
    if (thread !== null && thread.workspaceRoot.length > 0) {
      await this.startNewSession(message, thread.workspaceRoot, text);
      return;
    }
    // §remote-topic-entry：同步群（话题群）里「话题外」的消息没有绑定 —— 不再乱猜最近会话，
    //   直接引导进话题，避免多个会话的内容被串到一起。
    if (this.deps.settings.sessionSyncChatId === message.chatId) {
      await this.replyText(
        message,
        `请在对应的会话话题里发消息（桌面端每个会话一个话题）。\n新建会话：/new <项目别名> <任务>\n可用项目：${this.deps.settings.projects.map((p) => p.alias).join(' / ') || '(未配置)'}`,
      );
      return;
    }
    await this.sendLauncher(message);
  }

  /**
   * §remote-p2p-commands — 「单入口」模式：配置了会话同步群后，私聊只做命令入口。
   *   否则同一条任务会在私聊和群两处各生成一套卡片，两边都很乱。
   */
  private isP2pCommandsOnly(message: FeishuInboundMessage): boolean {
    const sync = this.deps.settings.sessionSyncChatId;
    return message.chatType === 'p2p' && sync !== null && sync.length > 0;
  }

  /**
   * 单入口模式下在私聊里 `/new <别名> <任务>`：
   *   会话仍然建在同步群（新的会话话题），私聊只回一条确认。
   */
  private async newSessionInGroup(
    message: FeishuInboundMessage,
    alias: string,
    text: string,
  ): Promise<void> {
    const project = this.deps.settings.projects.find((p) => p.alias === alias);
    if (!project) {
      await this.replyText(message, this.projectListHint(alias));
      return;
    }
    const ok = await this.createSessionInGroup(alias, text);
    await this.replyText(
      message,
      ok
        ? `已在 **${project.label}** 新建会话，并同步到同步群的话题；后续请在群里该话题继续。`
        : '会话已创建，但同步群话题建失败（检查同步群 chat_id 是否有效、机器人是否在群里）。',
    );
  }

  /** 在同步群开一个新会话（新话题）+ 记住最近使用的项目；返回是否成功。 */
  private async createSessionInGroup(alias: string, text: string): Promise<boolean> {
    const project = this.deps.settings.projects.find((p) => p.alias === alias);
    if (project === undefined) return false;
    const title = text.length > 0 ? buildTitle(text) : `飞书会话 ${shortId()}`;
    const { sessionId } = this.deps.runtime.createSession({
      workspaceRoot: project.workspaceRoot,
      title,
    });
    const ok = await this.notifySessionCreated({
      sessionId,
      workspaceRoot: project.workspaceRoot,
      title,
    });
    if (!ok) return false;
    writeUiState(this.deps.dataDir, { lastProjectAlias: project.alias });
    if (text.length > 0) {
      this.pendingUserInput.set(sessionId, text);
      const result = await this.deps.runtime.send(sessionId, text, 'auto');
      this.logger(`[remote] session ${sessionId} started run=${result.runId}`);
    }
    return true;
  }

  private projectListHint(alias?: string): string {
    const list = this.deps.settings.projects.map((p) => p.alias).join(' / ') || '(未配置)';
    return alias === undefined || alias.length === 0
      ? `可用项目：${list}`
      : `没有项目别名 \`${alias}\`。可用：${list}`;
  }

  /**
   * `/new [别名] [任务]` 的解析：首词命中项目别名才当别名，否则整段当任务、用默认项目
   *   （手机上不用记别名）。
   */
  private resolveNewTarget(
    alias: string,
    text: string,
  ): { project: RemoteProjectConfig; task: string } | null {
    const projects = this.deps.settings.projects;
    const byAlias = projects.find((p) => p.alias === alias);
    if (byAlias !== undefined) return { project: byAlias, task: text };
    const fallback =
      projects.find((p) => p.alias === this.deps.settings.defaultProject) ?? projects[0];
    if (fallback === undefined) return null;
    const task = `${alias} ${text}`.trim();
    return { project: fallback, task };
  }

  /** 入口卡发到哪：优先同步群；没配置同步群时发到当前对话。 */
  private entryCardChatId(message: FeishuInboundMessage): string {
    const sync = this.deps.settings.sessionSyncChatId;
    return sync !== null && sync.length > 0 ? sync : message.chatId;
  }

  /** 同步群里的「新建会话」入口卡：有记录就原地更新，没有就发一张并记住 message_id。 */
  private async sendEntryCard(chatId: string): Promise<void> {
    const card = buildEntryCard({
      projects: this.deps.settings.projects,
      defaultAlias: this.deps.settings.defaultProject,
    });
    const state = readUiState(this.deps.dataDir);
    if (state.entryCard !== null && state.entryCard.chatId === chatId) {
      try {
        await this.deps.api.updateCard({ messageId: state.entryCard.messageId, card });
        return;
      } catch (e) {
        this.logger('[remote] 入口卡更新失败，改为重新发送', e);
      }
    }
    const { messageId } = await this.deps.api.sendCard({ chatId, card });
    if (messageId.length > 0) {
      writeUiState(this.deps.dataDir, { entryCard: { chatId, messageId } });
    }
  }

  private async startNewSession(
    message: FeishuInboundMessage,
    workspaceRoot: string,
    text: string,
  ): Promise<void> {
    const title = buildTitle(text);
    const { sessionId } = this.deps.runtime.createSession({ workspaceRoot, title });
    this.bindThread(message, sessionId, workspaceRoot, title);
    this.subscribe(sessionId);
    this.pendingUserInput.set(sessionId, text);
    const result = await this.deps.runtime.send(sessionId, text, 'auto');
    this.logger(`[remote] session ${sessionId} started run=${result.runId}`);
  }

  /**
   * §remote-new：`/new <项目别名> [任务]` —— 在指定项目开新会话并重绑当前对话。
   *   解决「私聊一直续聊同一个会话，想换工作目录起新任务」的问题。
   */
  private async newSessionInProject(
    message: FeishuInboundMessage,
    alias: string,
    text: string,
  ): Promise<void> {
    const project = this.deps.settings.projects.find((p) => p.alias === alias);
    if (!project) {
      await this.replyText(
        message,
        `没有项目别名 \`${alias}\`。可用：${this.deps.settings.projects.map((p) => p.alias).join(' / ') || '(未配置)'}`,
      );
      return;
    }
    const title = text.length > 0 ? buildTitle(text) : `飞书会话 ${shortId()}`;
    const { sessionId } = this.deps.runtime.createSession({
      workspaceRoot: project.workspaceRoot,
      title,
    });
    this.bindThread(message, sessionId, project.workspaceRoot, title);
    this.subscribe(sessionId);
    if (text.length > 0) {
      this.pendingUserInput.set(sessionId, text);
      const result = await this.deps.runtime.send(sessionId, text, 'auto');
      this.logger(`[remote] session ${sessionId} started run=${result.runId}`);
      return;
    }
    await this.replyText(
      message,
      `已在 **${project.label}** 开新会话（\`${sessionId}\`）；下一条消息就是这个会话的首个任务。`,
    );
  }

  // ── inbound: 卡片回调 ────────────────────────────────────────────

  private async onCardAction(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    try {
      if (!this.isAllowed(action.sender.openId)) {
        return { toast: { type: 'error', content: '未授权用户' } };
      }
      this.lastMessageByThread.set(threadId(action.chatId, action.threadKey), action.messageId);
      const k = String(action.value['k'] ?? '');
      switch (k) {
        case 'launcher.submit':
          return await this.submitLauncher(action);
        case 'entry.start': {
          // §remote-entry-card：入口卡提交 → 在同步群开新话题并开跑
          const project = String(action.formValue['project'] ?? '').trim();
          const task = String(action.formValue['task'] ?? '').trim();
          const target = this.resolveNewTarget(project, task);
          if (target === null) {
            return { toast: { type: 'error', content: '还没有可用项目，请先在桌面端配置' } };
          }
          const ok = await this.createSessionInGroup(target.project.alias, target.task);
          return ok
            ? {
                toast: {
                  type: 'success',
                  content: `已用「${target.project.label}」新建会话，去话题里看进度`,
                },
              }
            : { toast: { type: 'error', content: '建会话失败，请查看 remote.log' } };
        }
        case 'ask.answer':
          return await this.answerAskAction(action, false);
        case 'ask.answerMulti':
          return await this.answerAskAction(action, true);
        case 'ask.cancel':
          return await this.askCancelAction(action);
        case 'perm.decide':
          return this.permissionAction(action);
        case 'rule.remove':
          return await this.ruleRemoveAction(action);
        case 'pending.refresh':
          return {
            toast: { type: 'info', content: '已刷新' },
            card: rawCard(this.buildPendingCenter()),
          };
        case 'pending.openAsk':
          return await this.openAskPending(action);
        case 'pending.openPermission':
          return await this.openPermissionPending(action);
        case 'pending.openMission':
          return await this.openMissionPending(action);
        case 'session.export':
          return this.exportAction(action);
        case 'session.new': {
          // §remote-new：从进度卡直接开新会话（换项目 / 换工作目录）
          const syncChat = this.deps.settings.sessionSyncChatId;
          if (syncChat !== null && syncChat.length > 0) {
            await this.sendEntryCard(syncChat);
            return { toast: { type: 'success', content: '已发送「新建会话」入口卡' } };
          }
          this.launcherMessage.delete(threadId(action.chatId, action.threadKey));
          await this.sendLauncherCard({
            chatId: action.chatId,
            threadKey: action.threadKey,
            replyTo: action.messageId,
          });
          return { toast: { type: 'success', content: '已发送新会话卡片' } };
        }
        case 'session.stop':
          return await this.stopAction(action);
        case 'session.switch':
          return this.switchAction(action);
        case 'mission.approve':
          return this.missionApproveAction(action);
        default:
          return { toast: { type: 'info', content: '已收到' } };
      }
    } catch (e) {
      this.logger('[remote] onCardAction failed', e);
      return { toast: { type: 'error', content: `处理失败：${(e as Error).message}` } };
    }
  }

  private async submitLauncher(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const alias = action.formValue['project'] ?? String(action.value['project'] ?? '');
    const task = (action.formValue['task'] ?? '').trim();
    const project = this.deps.settings.projects.find((p) => p.alias === alias);
    if (!project) {
      return { toast: { type: 'error', content: '请选择一个有效项目' } };
    }
    const title = task.length > 0 ? buildTitle(task) : `飞书会话 ${shortId()}`;
    const { sessionId } = this.deps.runtime.createSession({
      workspaceRoot: project.workspaceRoot,
      title,
    });
    this.bindThreadFromAction(action, sessionId, project.workspaceRoot, title);
    this.subscribe(sessionId);
    if (task.length > 0) {
      this.pendingUserInput.set(sessionId, task);
      void this.deps.runtime.send(sessionId, task, 'auto').catch((e: unknown) => {
        this.logger('[remote] launcher send failed', e);
      });
    }
    return {
      toast: { type: 'success', content: task.length > 0 ? '已开始' : '已创建会话' },
      card: rawCard(
        buildNoticeCard({
          title: '会话已创建',
          template: 'green',
          content:
            `项目：**${project.label}**（\`${project.alias}\`）\n` +
            `会话：\`${sessionId}\`\n` +
            (task.length > 0 ? '任务已开始，进度会更新在这条会话里。' : '直接发一条消息开始。'),
        }),
      ),
    };
  }

  private async answerAskAction(
    action: FeishuInboundAction,
    multi: boolean,
  ): Promise<FeishuActionResponse> {
    const requestId = String(action.value['requestId'] ?? '');
    const qIndex = Number(action.value['q'] ?? 0);
    const pending = this.findAsk(requestId);
    if (!pending) return { toast: { type: 'error', content: '这条提问已失效' } };
    const question = pending.questions[qIndex];
    if (!question) return { toast: { type: 'error', content: '题目不存在' } };
    let labels: string;
    if (multi) {
      const raw = action.formValue[`q${qIndex}`];
      labels = normalizeFormValue(raw);
    } else {
      labels = String(action.value['labels'] ?? '').trim();
    }
    if (labels.length === 0) return { toast: { type: 'info', content: '请先选择答案' } };
    const answers = { ...(this.partialAnswers.get(requestId) ?? {}) };
    answers[String(qIndex)] = labels;
    this.partialAnswers.set(requestId, answers);
    const answeredCount = Object.keys(answers).length;
    if (answeredCount < pending.questions.length) {
      return {
        toast: { type: 'success', content: `已记录第 ${qIndex + 1} 题` },
        card: rawCard(this.renderAsk(pending, answers)),
      };
    }
    const ok = await this.deps.runtime.answerAsk({
      sessionId: pending.sessionId,
      requestId,
      answers,
    });
    this.partialAnswers.delete(requestId);
    if (!ok) {
      return { toast: { type: 'error', content: '提交失败：提问已超时或已被处理' } };
    }
    this.markResolved(requestId, 'answered');
    return {
      toast: { type: 'success', content: '已提交' },
      card: rawCard(
        buildNoticeCard({
          title: '已提交',
          template: 'green',
          content: formatAnswers(pending.questions, answers),
        }),
      ),
    };
  }

  private async askCancelAction(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const requestId = String(action.value['requestId'] ?? '');
    const ok = await this.deps.runtime.cancelAsk({ requestId, reason: 'remote cancel' });
    if (!ok) return { toast: { type: 'error', content: '取消失败：提问已失效' } };
    this.partialAnswers.delete(requestId);
    this.markResolved(requestId, 'cancelled');
    return {
      toast: { type: 'info', content: '已取消' },
      card: rawCard(
        buildNoticeCard({ title: '已取消', content: '这次提问已取消。', template: 'grey' }),
      ),
    };
  }

  private permissionAction(action: FeishuInboundAction): FeishuActionResponse {
    const requestId = String(action.value['requestId'] ?? '');
    const decision = String(action.value['decision'] ?? 'deny');
    this.logger(
      `[remote] perm action request=${requestId || '(none)'} decision=${decision} form=${JSON.stringify(action.formValue)}`,
    );
    if (
      decision !== 'allow' &&
      decision !== 'deny' &&
      decision !== 'allow_run' &&
      decision !== 'allow_session' &&
      decision !== 'allow_project' &&
      decision !== 'allow_global'
    ) {
      return { toast: { type: 'error', content: '无效决策' } };
    }
    const reason = (action.formValue['reason'] ?? '').trim();
    const label =
      decision === 'allow'
        ? '已允许（本次）'
        : decision === 'allow_run'
          ? '已允许（本次运行）'
          : decision === 'allow_session'
            ? '已允许（本会话）'
            : decision === 'allow_project'
              ? '已允许（本项目）'
              : decision === 'allow_global'
                ? '已允许（全局）'
                : reason.length > 0
                  ? `已拒绝：${reason}`
                  : '已拒绝';

    // §remote-perm-ack：重复点击 / 飞书回调重试 —— 同一个 requestId 已经处理过就直接回放结果，
    //   否则第二次会拿到「已超时或已被处理」的错误提示。
    const prior = this.resolvedPermissions.get(requestId);
    if (prior !== undefined) {
      return {
        toast: { type: 'success', content: prior },
        card: rawCard(buildNoticeCard({ title: '审批完成', content: prior, template: 'grey' })),
      };
    }
    // 记录已不在 open 状态 → 真的过期了
    let state: string | null = null;
    try {
      state = this.deps.repo.getPending(requestId)?.state ?? null;
    } catch {
      state = null;
    }
    if (state !== null && state !== 'open') {
      return { toast: { type: 'error', content: '该审批已过期或已在其他地方处理' } };
    }

    // 关键：先把 ack 还给飞书，再释放挂起的工具调用。
    //   放行会唤醒工具链路，重活跑在同一个事件循环里，同步 resolve 可能把回调响应拖过
    //   飞书 3s 超时 → 客户端提示「操作失败」并重试。
    setImmediate(() => {
      try {
        const ok = this.deps.runtime.decidePermission({
          requestId,
          decision,
          ...(reason.length > 0 ? { reason } : {}),
        });
        if (!ok) this.logger(`[remote] permission resolve failed (expired?) request=${requestId}`);
      } catch (e) {
        this.logger('[remote] permission resolve error', e);
      }
    });
    this.markResolved(requestId, decision);
    this.resolvedPermissions.set(requestId, label);
    if (this.resolvedPermissions.size > 100) {
      const oldest = this.resolvedPermissions.keys().next().value;
      if (oldest !== undefined) this.resolvedPermissions.delete(oldest);
    }
    return {
      toast: { type: 'success', content: label },
      card: rawCard(buildNoticeCard({ title: '审批完成', content: label, template: 'grey' })),
    };
  }

  private async ruleRemoveAction(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const id = String(action.value['id'] ?? '');
    if (id.length === 0 || !this.deps.runtime.removePermissionRule) {
      return { toast: { type: 'error', content: '当前环境不支持删除规则' } };
    }
    const ok = await this.deps.runtime.removePermissionRule(id);
    return {
      toast: ok
        ? { type: 'success', content: '规则已删除' }
        : { type: 'error', content: '删除失败：规则不存在' },
    };
  }

  private async openAskPending(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const requestId = String(action.value['requestId'] ?? '');
    const pending = this.findAsk(requestId);
    if (!pending) return { toast: { type: 'error', content: '这条提问已失效' } };
    await this.sendCardFromAction(action, this.renderAsk(pending, {}));
    return { toast: { type: 'info', content: '已发送' } };
  }

  private async openPermissionPending(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const requestId = String(action.value['requestId'] ?? '');
    const pending = this.deps.runtime
      .listPermissionPending()
      .find((p) => p.requestId === requestId);
    if (!pending) return { toast: { type: 'error', content: '审批已失效' } };
    await this.sendCardFromAction(action, this.renderPermission(pending));
    return { toast: { type: 'info', content: '已发送' } };
  }

  private async openMissionPending(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const taskId = String(action.value['taskId'] ?? '');
    const pending = await this.listMissions();
    const item = pending.find((m) => m.taskId === taskId);
    if (!item) return { toast: { type: 'error', content: '任务书待批准事项已失效' } };
    await this.sendCardFromAction(action, buildMissionCard({ pending: item }));
    return { toast: { type: 'info', content: '已发送' } };
  }

  private exportAction(action: FeishuInboundAction): FeishuActionResponse {
    const sessionId = String(action.value['sessionId'] ?? '');
    void this.exportSession({
      sessionId,
      chatId: action.chatId,
      threadKey: action.threadKey,
      replyTo: action.messageId,
    }).catch((e: unknown) => this.logger('[remote] export failed', e));
    return { toast: { type: 'info', content: '正在生成导出文件…' } };
  }

  private async stopAction(action: FeishuInboundAction): Promise<FeishuActionResponse> {
    const sessionId = String(action.value['sessionId'] ?? '');
    const ok = await this.deps.runtime.interrupt(sessionId);
    return {
      toast: ok
        ? { type: 'success', content: '已请求停止' }
        : { type: 'info', content: '当前没有运行中的任务' },
    };
  }

  private switchAction(action: FeishuInboundAction): FeishuActionResponse {
    const sessionId = String(action.value['sessionId'] ?? '');
    if (!this.deps.runtime.sessionExists(sessionId)) {
      return { toast: { type: 'error', content: '会话不存在' } };
    }
    const workspace = this.deps.runtime.workspaceOf(sessionId) ?? '';
    this.deps.repo.setThread({
      platform: PLATFORM,
      chatId: action.chatId,
      threadKey: action.threadKey,
      sessionId,
      workspaceRoot: workspace,
      updatedAt: this.now(),
    });
    this.subscribe(sessionId);
    return { toast: { type: 'success', content: '已切换到该会话' } };
  }

  private missionApproveAction(action: FeishuInboundAction): FeishuActionResponse {
    const taskId = String(action.value['taskId'] ?? '');
    if (!this.deps.mission) {
      return { toast: { type: 'error', content: '任务书只支持在桌面端批准' } };
    }
    void this.deps.mission
      .approve(taskId)
      .then((r) => this.logger('[remote] mission approve', r))
      .catch((e: unknown) => this.logger('[remote] mission approve failed', e));
    return { toast: { type: 'success', content: '已提交批准，稍后查看进度' } };
  }

  // ── 事件 → 进度卡 / 待办卡 ────────────────────────────────────────

  private onRuntimeEvent(sessionId: string, event: AgentEvent): void {
    const binding = this.deps.repo.getSession(sessionId);
    if (!binding) return;
    if (event.kind === 'question.asked') {
      const pending = this.findAsk(event.requestId);
      if (pending) void this.ensureAskCard(pending);
      this.appendLine(sessionId, '❓ 等待你的回答（见下方卡片）');
      return;
    }
    if (event.kind === 'reasoning.delta') {
      // §remote-stream：思考过程也实时滚动展示（只保留尾部窗口）
      if (this.deps.settings.streamMode === 'off') return;
      const thinkingState = this.ensureProgressState(sessionId);
      if (!thinkingState) return;
      thinkingState.streamThinking = tail(
        thinkingState.streamThinking + event.text,
        MAX_THINKING_CHARS,
      );
      thinkingState.finalThinking = tail(
        thinkingState.finalThinking + event.text,
        MAX_THINKING_TOTAL,
      );
      this.flushProgress(sessionId, false);
      return;
    }
    if (event.kind === 'tool.call.progress') return;
    if (event.kind === 'text.delta') {
      // §remote-stream：阶段性摘要 —— 把最近生成内容挂在进度卡上（节流 patch）
      if (this.deps.settings.streamMode === 'off') return;
      const streamState = this.ensureProgressState(sessionId);
      if (!streamState) return;
      streamState.streamText = tail(streamState.streamText + event.text, MAX_STREAM_CHARS);
      this.flushProgress(sessionId, false);
      return;
    }
    if (event.kind === 'message.completed') {
      // §remote-strip-think：模型把 reasoning 混进正文  thinking 块时，抽出来放到思考里，
      //   正文只留回答（卡片 / .md 文件都不再出现 think 内容）。
      const parsed = splitThinking(messageText(event.message));
      const completedState = this.progress.get(sessionId);
      if (completedState) {
        completedState.streamText = '';
        completedState.streamThinking = '';
        if (parsed.thinking.length > 0) {
          completedState.finalThinking = tail(
            completedState.finalThinking.length > 0
              ? `${completedState.finalThinking}\n${parsed.thinking}`
              : parsed.thinking,
            MAX_THINKING_TOTAL,
          );
        }
        if (parsed.text.length > 0) {
          // 一轮 run 里可能有多条助手消息：累积起来，run 结束时完整下发
          completedState.finalText =
            completedState.finalText.length > 0
              ? `${completedState.finalText}\n\n${parsed.text}`
              : parsed.text;
        }
      }
      return;
    }
    // §remote-steer：插话已生效 —— 更新卡片上的「你刚发的内容」
    if (event.kind === 'steer.applied') {
      const st = this.ensureProgressState(sessionId);
      if (st) {
        st.lastUserInput = event.text;
        this.appendLine(sessionId, `💬 插话已生效：${clip(event.text, 80)}`);
        this.flushProgress(sessionId, false);
      }
      return;
    }
    // §remote-queue：排队消息变更 —— 更新卡片上的排队条数
    if (event.kind === 'pending_input.updated') {
      const st = this.ensureProgressState(sessionId);
      if (st) {
        st.queuedCount = event.pending.length;
        if (event.dispatched) {
          st.lastUserInput = event.dispatched.text;
          this.appendLine(sessionId, `▶ 派发排队消息：${clip(event.dispatched.text, 80)}`);
        }
        this.flushProgress(sessionId, false);
      }
      return;
    }
    const st = this.progress.get(sessionId);
    switch (event.kind) {
      case 'run.started':
        this.appendLine(sessionId, '▶ 开始运行');
        break;
      case 'tool.call.started':
        this.toolNames.set(event.toolCallId, event.name);
        this.appendLine(sessionId, `🔧 ${event.name}`);
        break;
      case 'tool.call.completed': {
        const name = this.toolNames.get(event.toolCallId) ?? 'tool';
        this.toolNames.delete(event.toolCallId);
        this.appendLine(
          sessionId,
          `${event.isError ? '❌' : '✅'} ${name}${event.durationMs > 0 ? ` (${Math.round(event.durationMs / 1000)}s)` : ''}`,
        );
        break;
      }
      case 'todo.updated': {
        const done = event.items.filter((i) => String(i.status) === 'completed').length;
        this.appendLine(sessionId, `☑ 待办 ${done}/${event.items.length}`);
        break;
      }
      case 'permission.requested':
        this.appendLine(sessionId, '🔐 等待权限审批');
        break;
      case 'budget.alert':
      case 'cost.cap.exceeded':
        // §remote-card-clean：卡片不展示预算/费用信息（口径容易误导，以桌面为准）
        break;
      case 'loop.guard':
        this.appendLine(sessionId, `⚠️ ${event.message}`);
        break;
      case 'error':
        this.appendLine(sessionId, `⚠️ ${event.userMessage}`);
        break;
      case 'user.choice.recorded':
        this.appendLine(sessionId, '✅ 你的选择已提交');
        break;
      case 'run.completed': {
        if (st) {
          st.running = false;
          st.status = event.status;
          st.queuedCount = 0;
          if (event.status === 'awaiting_user') {
            st.lines.push('⏸ 已挂起，等待你的回答');
          } else {
            st.lines.push(`⏹ 结束：${event.status}`);
          }
          // §remote-stream：进度卡只留过程，完整结果（含折叠的思考）单独发一条消息
          const answer = st.finalText.trim();
          const thinking = st.finalThinking.trim();
          const replyTo = st.replyTo;
          const title = this.deps.runtime.sessionTitle(sessionId);
          this.flushProgress(sessionId, true);
          if (answer.length > 0 && this.deliveredRun.get(sessionId) !== event.runId) {
            this.deliveredRun.set(sessionId, event.runId);
            void this.deliverResult({
              sessionId,
              chatId: binding.chatId,
              sessionTitle: title,
              content: answer,
              thinking,
              ...(replyTo !== undefined ? { replyTo } : {}),
            }).catch((e: unknown) => this.logger('[remote] deliver result failed', e));
          }
        }
        break;
      }
      default:
        break;
    }
    if (st) this.flushProgress(sessionId, false);
  }

  private appendLine(sessionId: string, line: string): void {
    const st = this.ensureProgressState(sessionId);
    if (!st) return;
    st.lines.push(line);
    if (st.lines.length > 40) st.lines.splice(0, st.lines.length - 40);
  }

  /** 取 / 建该会话的进度状态（首次创建时立刻发进度卡）。 */
  private ensureProgressState(sessionId: string): ProgressState | null {
    const existing = this.progress.get(sessionId);
    if (existing !== undefined) return existing;
    const binding = this.deps.repo.getSession(sessionId);
    if (!binding) return null;
    const replied = this.replyAnchor(binding.chatId, binding.threadKey);
    // §remote-user-input：取走暂存的用户输入（新会话首条消息），保证第一张卡就展示
    const pendingInput = this.pendingUserInput.get(sessionId) ?? '';
    this.pendingUserInput.delete(sessionId);
    const st: ProgressState = {
      messageId: '',
      chatId: binding.chatId,
      threadKey: binding.threadKey,
      ...(replied !== undefined ? { replyTo: replied } : {}),
      lines: [],
      lastPatchAt: 0,
      finalText: '',
      streamText: '',
      streamThinking: '',
      finalThinking: '',
      lastUserInput: pendingInput,
      queuedCount: 0,
      status: 'running',
      running: true,
      timer: null,
    };
    this.progress.set(sessionId, st);
    void this.ensureProgressCard(sessionId);
    return st;
  }

  private async ensureProgressCard(sessionId: string): Promise<void> {
    if (this.ensureInFlight.has(`progress:${sessionId}`)) return;
    const st = this.progress.get(sessionId);
    if (!st || st.messageId.length > 0) return;
    this.ensureInFlight.add(`progress:${sessionId}`);
    try {
      const card = this.renderProgress(sessionId, st);
      const { messageId } = await this.deps.api.sendCard({
        chatId: st.chatId,
        card,
        threadKey: st.threadKey,
        ...(st.replyTo !== undefined ? { replyTo: st.replyTo } : {}),
      });
      st.messageId = messageId;
      st.lastPatchAt = Date.now();
    } catch (e) {
      this.logger('[remote] send progress card failed', e);
    } finally {
      this.ensureInFlight.delete(`progress:${sessionId}`);
    }
  }

  private flushProgress(sessionId: string, force: boolean): void {
    const st = this.progress.get(sessionId);
    if (!st) return;
    if (st.messageId.length === 0) {
      void this.ensureProgressCard(sessionId);
      return;
    }
    const delay = this.deps.settings.progressUpdateMs;
    if (!force && Date.now() - st.lastPatchAt < delay) {
      if (st.timer === null) {
        st.timer = setTimeout(() => {
          st.timer = null;
          this.flushProgress(sessionId, true);
        }, delay);
        if (typeof st.timer.unref === 'function') st.timer.unref();
      }
      return;
    }
    if (st.timer !== null) {
      clearTimeout(st.timer);
      st.timer = null;
    }
    st.lastPatchAt = Date.now();
    void this.deps.api
      .updateCard({ messageId: st.messageId, card: this.renderProgress(sessionId, st) })
      .catch((e: unknown) => this.logger('[remote] patch progress failed', e));
    if (!st.running) {
      this.progress.delete(sessionId);
    }
  }

  private renderProgress(sessionId: string, st: ProgressState): FeishuCard {
    const title = this.deps.runtime.sessionTitle(sessionId);
    const workspace = this.deps.runtime.workspaceOf(sessionId) ?? '';
    return buildProgressCard({
      sessionId,
      title,
      workspace,
      status: st.status,
      lines: st.lines,
      ...(st.streamText.length > 0 ? { streamText: st.streamText } : {}),
      ...(st.streamThinking.length > 0 ? { streamThinking: st.streamThinking } : {}),
      context: this.contextOf(sessionId),
      running: st.running,
      ...(st.lastUserInput.length > 0 ? { lastUserInput: st.lastUserInput } : {}),
      ...(st.queuedCount > 0 ? { queuedCount: st.queuedCount } : {}),
    });
  }

  /** 上下文占用（当前 / 上限 tokens），取不到时返回 null（卡片只显示正文）。 */
  private contextOf(sessionId: string): { used: number; total: number } | null {
    try {
      return this.deps.contextUsage?.(sessionId) ?? null;
    } catch {
      return null;
    }
  }

  /**
   * §remote-stream：run 结束后发**唯一一条**结果消息。
   *   正文 + 思考都能装下 → 一张卡片（思考放在折叠面板里）；
   *   任一超长 → 直接发 .md 文件（思考 / 回答分节），避免多张卡片刷屏。
   */
  private async deliverResult(input: {
    sessionId: string;
    chatId: string;
    sessionTitle: string;
    content: string;
    thinking: string;
    replyTo?: string;
  }): Promise<void> {
    const reply = input.replyTo !== undefined ? { replyTo: input.replyTo } : {};
    const context = this.contextOf(input.sessionId);
    // 兜底：正文里若还残留  thinking 块（模型把推理写进正文），这里再剥一次
    const parsed = splitThinking(input.content);
    const thinking = input.thinking.length > 0 ? input.thinking : parsed.thinking;
    // §remote-media：把 resource fence 翻译成媒体消息，并从正文里剥离；
    //   没有可投递项时 text 与 parsed.text 完全一致（改造前行为）。
    const media = this.collectOutboundMedia(input.sessionId, parsed.text);
    const content = media.text;
    // 只有正文超长才走文件；思考太长时在卡片的折叠面板里截断，不影响正文呈现
    const needFile = content.length > RESULT_CARD_MAX_CHARS;
    if (!needFile) {
      await this.deps.api.sendCard({
        chatId: input.chatId,
        card: buildResultCard({
          sessionTitle: input.sessionTitle,
          ...(thinking.length > 0 ? { thinking: thinking.slice(0, RESULT_CARD_THINKING_MAX) } : {}),
          content,
          context,
        }),
        ...reply,
      });
      this.logger(`[remote] result delivered as card (${content.length} chars)`);
    } else {
      // 文件里只放最终回答（思考过程不上飞书文件，避免把内部推理外发）；
      // 附件清单保留在 .md 内，保证长回答导出后仍能定位媒体文件。
      const markdown = [
        `# ${input.sessionTitle || '回答'}`,
        '',
        ...(context !== null ? [`> 上下文 ${context.used} / ${context.total} tokens`, ''] : []),
        content,
        ...attachmentSection(media.items),
        '',
      ].join('\n');
      await this.deps.api.uploadFile({
        chatId: input.chatId,
        fileName: `${safeFileName(input.sessionTitle) || 'answer'}.md`,
        content: markdown,
        ...reply,
      });
      this.logger(`[remote] result delivered as file (${markdown.length} chars)`);
    }
    // 媒体消息放在结果卡 / .md 之后，逐条发送且失败不影响正文（hard rule 10）
    await this.deliverMedia(input.chatId, media.items, input.replyTo);
  }

  /** 解析正文里可投递的图片 / 视频；开关关闭或拿不到工作区时原样返回。 */
  private collectOutboundMedia(sessionId: string, text: string): CollectMediaResult {
    if (this.deps.settings.deliverMedia === false) return { text, items: [], skipped: 0 };
    const workspace = this.deps.runtime.workspaceOf(sessionId);
    if (workspace === null || workspace.trim().length === 0) {
      return { text, items: [], skipped: 0 };
    }
    const result = collectMediaDeliverables(text, workspace);
    if (result.skipped > 0) {
      this.logger(`[remote] outbound media skipped: ${result.skipped}`);
    }
    return result;
  }

  /** 逐条下发媒体；单个失败先降级为文件，再失败只记日志。 */
  private async deliverMedia(
    chatId: string,
    items: readonly MediaDeliverable[],
    replyTo?: string,
  ): Promise<void> {
    if (items.length === 0) return;
    const reply = replyTo !== undefined ? { replyTo } : {};
    let sent = 0;
    for (const item of items) {
      try {
        await this.sendMediaItem(chatId, item, reply);
        sent += 1;
      } catch (e) {
        this.logger(`[remote] media send failed: ${item.fileName}`, e);
        try {
          await this.deps.api.uploadFile({
            chatId,
            fileName: item.fileName,
            content: readFileSync(item.absPath),
            ...reply,
          });
          sent += 1;
        } catch (fallbackError) {
          this.logger(`[remote] media fallback failed: ${item.fileName}`, fallbackError);
        }
      }
    }
    this.logger(`[remote] media delivered ${sent}/${items.length}`);
  }

  private async sendMediaItem(
    chatId: string,
    item: MediaDeliverable,
    reply: { replyTo?: string },
  ): Promise<void> {
    const content = readFileSync(item.absPath);
    if (item.deliverAs === 'image' && this.deps.api.sendImage) {
      await this.deps.api.sendImage({ chatId, fileName: item.fileName, content, ...reply });
      return;
    }
    if (item.deliverAs === 'video' && this.deps.api.sendMedia) {
      await this.deps.api.sendMedia({ chatId, fileName: item.fileName, content, ...reply });
      return;
    }
    await this.deps.api.uploadFile({ chatId, fileName: item.fileName, content, ...reply });
  }

  private async ensureAskCard(pending: RemoteAskPending): Promise<void> {
    const binding = this.deps.repo.getSession(pending.sessionId);
    if (!binding) return;
    const existing = this.deps.repo.getPending(pending.requestId);
    if (existing !== null && existing.state === 'open' && existing.messageId.length > 0) return;
    if (this.ensureInFlight.has(`ask:${pending.requestId}`)) return;
    this.ensureInFlight.add(`ask:${pending.requestId}`);
    try {
      const card = this.renderAsk(pending, this.partialAnswers.get(pending.requestId) ?? {});
      const replied = this.replyAnchor(binding.chatId, binding.threadKey);
      const { messageId } = await this.deps.api.sendCard({
        chatId: binding.chatId,
        card,
        threadKey: binding.threadKey,
        ...(replied !== undefined ? { replyTo: replied } : {}),
      });
      this.deps.repo.upsertPending({
        requestId: pending.requestId,
        kind: 'ask_user',
        platform: PLATFORM,
        chatId: binding.chatId,
        threadKey: binding.threadKey,
        messageId,
        state: 'open',
        createdAt: this.now(),
      });
    } catch (e) {
      this.logger('[remote] send ask card failed', e);
    } finally {
      this.ensureInFlight.delete(`ask:${pending.requestId}`);
    }
  }

  private renderAsk(
    pending: RemoteAskPending,
    answered: Readonly<Record<string, string>>,
  ): FeishuCard {
    return buildAskCard({
      requestId: pending.requestId,
      sessionTitle: this.deps.runtime.sessionTitle(pending.sessionId),
      runId: pending.runId,
      questions: pending.questions,
      answered,
      expiresAt: pending.timeoutAt,
    });
  }

  private renderPermission(pending: RemotePermissionPending): FeishuCard {
    return buildPermissionCard({
      requestId: pending.requestId,
      summary: pending.summary,
      pending,
      allowSessionScope: this.deps.settings.allowSessionScope,
      allowBroadScope: this.deps.settings.allowBroadScope,
    });
  }

  /** desktop PermissionBroker.onRequest 回调入口。 */
  async handlePermissionRequest(view: {
    requestId: string;
    sessionId: string | null;
    runId: string | null;
    createdAt: string;
  }): Promise<void> {
    if (!this.running) return;
    if (view.sessionId === null) return;
    const pending = this.deps.runtime
      .listPermissionPending()
      .find((p) => p.requestId === view.requestId);
    if (!pending) return;
    const binding = this.deps.repo.getSession(view.sessionId);
    if (!binding) return;
    const replyTo = this.replyAnchor(binding.chatId, binding.threadKey);
    try {
      const { messageId } = await this.deps.api.sendCard({
        chatId: binding.chatId,
        card: this.renderPermission(pending),
        threadKey: binding.threadKey,
        ...(replyTo !== undefined ? { replyTo } : {}),
      });
      this.deps.repo.upsertPending({
        requestId: pending.requestId,
        kind: 'permission',
        platform: PLATFORM,
        chatId: binding.chatId,
        threadKey: binding.threadKey,
        messageId,
        state: 'open',
        createdAt: this.now(),
      });
    } catch (e) {
      this.logger('[remote] send permission card failed', e);
    }
  }

  // ── 待办中心 / 对账 ────────────────────────────────────────────────

  private buildPendingCenter(): FeishuCard {
    const asks = this.deps.runtime.listAskPending();
    const permissions = this.deps.runtime.listPermissionPending();
    const missions = this.cachedMissions;
    return buildPendingCenterCard({ asks, permissions, missions });
  }

  private cachedMissions: RemoteMissionPending[] = [];

  private async listMissions(): Promise<RemoteMissionPending[]> {
    if (!this.deps.mission) return [];
    try {
      return await this.deps.mission.listPending();
    } catch (e) {
      this.logger('[remote] list missions failed', e);
      return [];
    }
  }

  private async reconcile(): Promise<void> {
    try {
      this.resubscribeAll();
      const asks = this.deps.runtime.listAskPending();
      for (const ask of asks) await this.ensureAskCard(ask);
      const askIds = new Set(asks.map((a) => a.requestId));

      const permissions = this.deps.runtime.listPermissionPending();
      for (const perm of permissions) await this.ensurePermissionCard(perm);
      const permIds = new Set(permissions.map((p) => p.requestId));

      this.cachedMissions = await this.listMissions();
      await this.ensureMissionCards(this.cachedMissions);
      const missionIds = new Set(this.cachedMissions.map((m) => `mission:${m.taskId}`));

      for (const rec of this.deps.repo.listPending({
        platform: PLATFORM,
        state: 'open',
        limit: 200,
      })) {
        const stillPending =
          rec.kind === 'ask_user'
            ? askIds.has(rec.requestId)
            : rec.kind === 'permission'
              ? permIds.has(rec.requestId)
              : missionIds.has(rec.requestId);
        if (!stillPending) await this.expirePending(rec);
      }
      try {
        const cutoff = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000).toISOString();
        this.deps.repo.pruneSeen(cutoff);
      } catch {
        // §0.1 hard rule 10
      }
    } catch (e) {
      this.logger('[remote] reconcile failed', e);
    }
  }

  private async ensurePermissionCard(pending: RemotePermissionPending): Promise<void> {
    if (pending.sessionId === null) return;
    const existing = this.deps.repo.getPending(pending.requestId);
    if (existing !== null && existing.state === 'open' && existing.messageId.length > 0) return;
    await this.handlePermissionRequest({
      requestId: pending.requestId,
      sessionId: pending.sessionId,
      runId: pending.runId,
      createdAt: pending.createdAt,
    });
  }

  private async ensureMissionCards(missions: readonly RemoteMissionPending[]): Promise<void> {
    if (missions.length === 0) return;
    const threads = this.deps.repo.listThreads(PLATFORM);
    for (const mission of missions) {
      const requestId = `mission:${mission.taskId}`;
      const existing = this.deps.repo.getPending(requestId);
      if (existing !== null && existing.state === 'open' && existing.messageId.length > 0) continue;
      const thread =
        threads.find((t) => t.workspaceRoot === mission.workspace) ?? threads[0] ?? null;
      if (thread === null) continue;
      const replyTo = this.replyAnchor(thread.chatId, thread.threadKey);
      try {
        const { messageId } = await this.deps.api.sendCard({
          chatId: thread.chatId,
          card: buildMissionCard({ pending: mission }),
          threadKey: thread.threadKey,
          ...(replyTo !== undefined ? { replyTo } : {}),
        });
        this.deps.repo.upsertPending({
          requestId,
          kind: 'mission',
          platform: PLATFORM,
          chatId: thread.chatId,
          threadKey: thread.threadKey,
          messageId,
          state: 'open',
          createdAt: this.now(),
        });
      } catch (e) {
        this.logger('[remote] send mission card failed', e);
      }
    }
  }

  private async expirePending(rec: RemotePendingRecord): Promise<void> {
    this.deps.repo.markPending({
      requestId: rec.requestId,
      state: 'expired',
      resolution: 'not_pending',
      updatedAt: this.now(),
    });
    this.partialAnswers.delete(rec.requestId);
    if (rec.messageId.length === 0) return;
    try {
      await this.deps.api.updateCard({
        messageId: rec.messageId,
        card: buildNoticeCard({
          title: '已失效',
          content: '这条待办已在其它端处理、超时或已取消。',
          template: 'grey',
        }),
      });
    } catch (e) {
      this.logger('[remote] patch expired card failed', e);
    }
  }

  // ── 命令实现 ──────────────────────────────────────────────────────

  private async useProject(message: FeishuInboundMessage, alias: string): Promise<void> {
    const project = this.deps.settings.projects.find((p) => p.alias === alias);
    if (!project) {
      await this.replyText(
        message,
        `没有项目别名 \`${alias}\`。可用：${this.deps.settings.projects.map((p) => p.alias).join(' / ') || '(未配置)'}`,
      );
      return;
    }
    this.deps.repo.setThread({
      platform: PLATFORM,
      chatId: message.chatId,
      threadKey: message.threadKey,
      sessionId: null,
      workspaceRoot: project.workspaceRoot,
      updatedAt: this.now(),
    });
    await this.replyText(message, `已切换到项目 **${project.label}**；下一条消息会直接开新会话。`);
  }

  private async switchSession(message: FeishuInboundMessage, target: string): Promise<void> {
    const sessions = this.deps.repo.listSessions(PLATFORM, message.chatId, 20);
    const index = Number.parseInt(target, 10);
    const picked =
      Number.isFinite(index) && index > 0
        ? sessions[index - 1]
        : sessions.find((s) => s.sessionId === target);
    if (!picked || !this.deps.runtime.sessionExists(picked.sessionId)) {
      await this.replyText(message, '没找到对应会话；发 /sessions 查看最近会话。');
      return;
    }
    this.deps.repo.setThread({
      platform: PLATFORM,
      chatId: message.chatId,
      threadKey: message.threadKey,
      sessionId: picked.sessionId,
      workspaceRoot: picked.workspaceRoot,
      updatedAt: this.now(),
    });
    this.subscribe(picked.sessionId);
    await this.replyText(message, `已切换到《${picked.title}》（\`${picked.sessionId}\`）。`);
  }

  private async stopCurrent(message: FeishuInboundMessage): Promise<void> {
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    if (!thread?.sessionId) {
      await this.replyText(message, '当前话题还没有绑定会话。');
      return;
    }
    const ok = await this.deps.runtime.interrupt(thread.sessionId);
    await this.replyText(message, ok ? '已请求停止当前任务。' : '当前没有运行中的任务。');
  }

  private async steerCurrent(message: FeishuInboundMessage, text: string): Promise<void> {
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    if (!thread?.sessionId) {
      await this.replyText(message, '当前话题还没有绑定会话。');
      return;
    }
    // §remote-steer-card：与 handleTask 一致，把插话内容写入进度状态并转移旧卡
    const st = this.ensureProgressState(thread.sessionId);
    if (st) {
      st.lastUserInput = text;
      st.replyTo = message.messageId;
      if (st.messageId.length > 0) {
        const oldMessageId = st.messageId;
        st.messageId = '';
        void this.deps.api
          .updateCard({ messageId: oldMessageId, card: buildCardTransferredCard() })
          .catch((e: unknown) => this.logger('[remote] transfer old card failed', e));
      }
      this.flushProgress(thread.sessionId, true);
    }
    const result = await this.deps.runtime.send(thread.sessionId, text, 'steer');
    await this.replyText(
      message,
      result.steered
        ? '已插入当前任务。'
        : result.queued
          ? '当前没有运行中的任务，已排队。'
          : '已发送。',
    );
  }

  private async exportCurrent(message: FeishuInboundMessage, limit: number): Promise<void> {
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    if (!thread?.sessionId) {
      await this.replyText(message, '当前话题还没有绑定会话。');
      return;
    }
    await this.exportSession({
      sessionId: thread.sessionId,
      chatId: message.chatId,
      threadKey: message.threadKey,
      replyTo: message.messageId,
      limit,
    });
  }

  private async exportSession(input: {
    sessionId: string;
    chatId: string;
    threadKey: string;
    replyTo?: string;
    limit?: number;
  }): Promise<void> {
    if (!this.deps.runtime.sessionExists(input.sessionId)) return;
    const title = this.deps.runtime.sessionTitle(input.sessionId);
    const workspace = this.deps.runtime.workspaceOf(input.sessionId) ?? '';
    const sessions = this.deps.runtime.listSessions(100);
    const status = sessions.find((s) => s.id === input.sessionId)?.status ?? 'unknown';
    const events = this.deps.runtime.loadEvents(input.sessionId, input.limit ?? 5000);
    const markdown = buildSessionMarkdown({
      sessionId: input.sessionId,
      title,
      workspace,
      status,
      events,
      exportedAt: this.now(),
    });
    const stamp = this.now().replace(/[:.]/g, '-');
    await this.deps.api.uploadFile({
      chatId: input.chatId,
      fileName: `${sanitizeFileName(title)}-${stamp}.md`,
      content: markdown,
      threadKey: input.threadKey,
      ...(input.replyTo !== undefined ? { replyTo: input.replyTo } : {}),
    });
  }

  private buildSessions(message: FeishuInboundMessage): FeishuCard {
    const bound = this.deps.repo.listSessions(PLATFORM, message.chatId, 20);
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    const ids = new Set(bound.map((b) => b.sessionId));
    // §remote-sessions：除已绑定会话外，把「桌面端可选的同项目会话」也列出来，
    //   切过去即可接管（切换会写入 thread 绑定并订阅事件）。
    const allowedRoots = new Set(this.deps.settings.projects.map((p) => pathKey(p.workspaceRoot)));
    const recent = this.deps.runtime
      .listSessions(40)
      .filter((s) => ids.has(s.id) || allowedRoots.has(pathKey(s.workspaceRoot)))
      .map<RemoteSessionInfo>((s) => ({ ...s }));
    return buildSessionsCard({
      sessions: recent.length > 0 ? recent : bound.map(toSessionInfo),
      currentSessionId: thread?.sessionId ?? null,
    });
  }

  // ── 其它 ──────────────────────────────────────────────────────────

  private async sendLauncher(message: FeishuInboundMessage): Promise<void> {
    await this.sendLauncherCard({
      chatId: message.chatId,
      threadKey: message.threadKey,
      replyTo: message.messageId,
    });
  }

  /** 发「新会话」启动卡（同一话题复用最近一张，可原地刷新）。 */
  private async sendLauncherCard(target: {
    chatId: string;
    threadKey: string;
    replyTo?: string;
  }): Promise<void> {
    const key = threadId(target.chatId, target.threadKey);
    const card = buildLauncherCard({
      projects: this.deps.settings.projects,
      defaultAlias: this.deps.settings.defaultProject,
    });
    const existing = this.launcherMessage.get(key);
    if (existing !== undefined) {
      try {
        await this.deps.api.updateCard({ messageId: existing, card });
        return;
      } catch {
        // 消息可能被撤回；重发一张
      }
    }
    const { messageId } = await this.deps.api.sendCard({
      chatId: target.chatId,
      card,
      threadKey: target.threadKey,
      ...(target.replyTo !== undefined ? { replyTo: target.replyTo } : {}),
    });
    this.launcherMessage.set(key, messageId);
  }

  private async answerAskWithText(
    sessionId: string,
    asks: readonly RemoteAskPending[],
    text: string,
    message: FeishuInboundMessage,
  ): Promise<void> {
    const pending = asks[0];
    if (!pending) return;
    const answers = { ...(this.partialAnswers.get(pending.requestId) ?? {}) };
    const missing = pending.questions.findIndex((_, index) => answers[String(index)] === undefined);
    if (missing < 0) {
      await this.replyText(message, '这条提问已经答完了。');
      return;
    }
    answers[String(missing)] = text;
    this.partialAnswers.set(pending.requestId, answers);
    if (Object.keys(answers).length < pending.questions.length) {
      await this.replyText(
        message,
        `已记录第 ${missing + 1} 题，还剩 ${pending.questions.length - Object.keys(answers).length} 题。`,
      );
      return;
    }
    const ok = await this.deps.runtime.answerAsk({
      sessionId,
      requestId: pending.requestId,
      answers,
    });
    this.partialAnswers.delete(pending.requestId);
    if (!ok) {
      await this.replyText(message, '提交失败：提问已超时或已被处理。');
      return;
    }
    this.markResolved(pending.requestId, 'answered');
    await this.replyText(message, `已提交：${formatAnswers(pending.questions, answers)}`);
  }

  private findAsk(requestId: string): RemoteAskPending | undefined {
    return this.deps.runtime.listAskPending().find((p) => p.requestId === requestId);
  }

  private markResolved(requestId: string, resolution: string): void {
    try {
      this.deps.repo.markPending({
        requestId,
        state: 'resolved',
        resolution,
        updatedAt: this.now(),
      });
    } catch {
      // §0.1 hard rule 10
    }
  }

  private bindThread(
    message: FeishuInboundMessage,
    sessionId: string,
    workspaceRoot: string,
    title: string,
  ): void {
    this.deps.repo.upsertSession({
      sessionId,
      platform: PLATFORM,
      chatId: message.chatId,
      threadKey: message.threadKey,
      workspaceRoot,
      title,
      createdAt: this.now(),
    });
    this.deps.repo.setThread({
      platform: PLATFORM,
      chatId: message.chatId,
      threadKey: message.threadKey,
      sessionId,
      workspaceRoot,
      updatedAt: this.now(),
    });
  }

  private bindThreadFromAction(
    action: FeishuInboundAction,
    sessionId: string,
    workspaceRoot: string,
    title: string,
  ): void {
    this.deps.repo.upsertSession({
      sessionId,
      platform: PLATFORM,
      chatId: action.chatId,
      threadKey: action.threadKey,
      workspaceRoot,
      title,
      createdAt: this.now(),
    });
    this.deps.repo.setThread({
      platform: PLATFORM,
      chatId: action.chatId,
      threadKey: action.threadKey,
      sessionId,
      workspaceRoot,
      updatedAt: this.now(),
    });
  }

  // ── 附件 / 文件回传 / 权限规则 ─────────────────────────────────────

  private async handleAttachments(
    message: FeishuInboundMessage,
    attachments: readonly FeishuAttachment[],
    text: string,
  ): Promise<void> {
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    if (!thread?.sessionId) {
      await this.replyText(message, '请先在本话题发一句话创建会话，再把图片 / 文件发给我。');
      return;
    }
    if (!this.deps.api.downloadResource) {
      await this.replyText(message, '当前飞书适配器不支持附件下载。');
      return;
    }
    if (attachments.some((a) => a.kind === 'audio')) {
      await this.replyText(message, '语音消息暂不支持转写，请改发文字或文件。');
    }
    const sessionId = thread.sessionId;
    const workspace = this.deps.runtime.workspaceOf(sessionId) ?? thread.workspaceRoot;
    const dir = join(workspace, '.shanhai', 'remote-uploads', sessionId);
    const saved: string[] = [];
    for (const att of attachments) {
      if (att.kind === 'audio') continue;
      try {
        mkdirSync(dir, { recursive: true });
        const fileName = `${Date.now()}-${sanitizeAttachmentName(att.name ?? fallbackName(att.kind))}`;
        const targetPath = join(dir, fileName);
        await this.deps.api.downloadResource({
          messageId: message.messageId,
          fileKey: att.key,
          kind: att.kind,
          targetPath,
        });
        saved.push(targetPath);
      } catch (e) {
        this.logger('[remote] attachment download failed', e);
      }
    }
    if (saved.length === 0) {
      await this.replyText(message, '附件下载失败，请稍后重试。');
      return;
    }
    const hint =
      `用户通过飞书发来 ${saved.length} 个附件，已保存到：\n` +
      `${saved.map((p) => `- ${p}`).join('\n')}\n` +
      '请读取这些文件并结合需求处理。';
    const combined = text.length > 0 ? `${text}\n\n${hint}` : hint;
    const stAtt = this.ensureProgressState(sessionId);
    if (stAtt) stAtt.lastUserInput = combined;
    await this.deps.runtime.send(sessionId, combined, 'auto');
    await this.replyText(message, `已收到 ${saved.length} 个附件，已交给会话处理。`);
  }

  /** `/send <相对路径>`：把会话工作区内的文件发回飞书。 */
  private async sendWorkspaceFile(message: FeishuInboundMessage, relPath: string): Promise<void> {
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    if (!thread?.sessionId) {
      await this.replyText(message, '当前话题还没有绑定会话。');
      return;
    }
    const workspace = this.deps.runtime.workspaceOf(thread.sessionId) ?? thread.workspaceRoot;
    const abs = resolve(workspace, relPath);
    const rel = relative(workspace, abs);
    if (rel.length === 0 || rel.startsWith('..') || rel.includes(`..${sep}`)) {
      await this.replyText(message, '只能发送会话工作区内的文件。');
      return;
    }
    try {
      const stat = statSync(abs);
      if (!stat.isFile()) {
        await this.replyText(message, '目标不是文件。');
        return;
      }
      if (stat.size > MAX_UPLOAD_BYTES) {
        await this.replyText(message, '文件超过 20MB，暂不支持发送。');
        return;
      }
      const content = readFileSync(abs);
      await this.deps.api.uploadFile({
        chatId: message.chatId,
        fileName: basename(abs),
        content,
        replyTo: message.messageId,
        threadKey: message.threadKey,
      });
    } catch (e) {
      this.logger('[remote] send file failed', e);
      await this.replyText(message, `发送失败：${(e as Error).message}`);
    }
  }

  private async sendRules(message: FeishuInboundMessage): Promise<void> {
    if (!this.deps.runtime.listPermissionRules) {
      await this.replyText(message, '当前运行环境不支持权限规则管理。');
      return;
    }
    const rules = this.deps.runtime.listPermissionRules();
    await this.sendCard(message, buildRulesCard({ rules }));
  }

  private async addRuleFromCommand(
    message: FeishuInboundMessage,
    scope: RemoteRuleScope,
    effect: 'allow' | 'deny',
    toolName: string,
  ): Promise<void> {
    if (!this.deps.runtime.addPermissionRule) {
      await this.replyText(message, '当前运行环境不支持权限规则管理。');
      return;
    }
    const thread = this.deps.repo.getThread(PLATFORM, message.chatId, message.threadKey);
    const sessionId = thread?.sessionId ?? null;
    const workspaceRoot =
      sessionId !== null
        ? (this.deps.runtime.workspaceOf(sessionId) ?? thread?.workspaceRoot ?? null)
        : (thread?.workspaceRoot ?? null);
    if (scope === 'session' && sessionId === null) {
      await this.replyText(message, '会话级规则需要先绑定会话（发一句话开始）。');
      return;
    }
    if (scope === 'project' && workspaceRoot === null) {
      await this.replyText(message, '项目级规则需要当前有会话或项目。');
      return;
    }
    const ok = await this.deps.runtime.addPermissionRule({
      scope,
      effect,
      toolName,
      sessionId,
      workspaceRoot,
    });
    await this.replyText(
      message,
      ok ? `已添加规则：${scope} ${effect} ${toolName}` : '添加规则失败（可能缺少 guard）。',
    );
  }

  private async removeRuleFromCommand(message: FeishuInboundMessage, id: string): Promise<void> {
    if (!this.deps.runtime.removePermissionRule) {
      await this.replyText(message, '当前运行环境不支持权限规则管理。');
      return;
    }
    const ok = await this.deps.runtime.removePermissionRule(id);
    await this.replyText(message, ok ? '规则已删除。' : '删除失败：规则不存在或环境不支持。');
  }

  private subscribe(sessionId: string): void {
    if (this.subscriptions.has(sessionId)) return;
    const off = this.deps.runtime.subscribeSession(sessionId, (event) => {
      this.onRuntimeEvent(sessionId, event);
    });
    this.subscriptions.set(sessionId, off);
  }

  private resubscribeAll(): void {
    try {
      for (const binding of this.deps.repo.listAllSessions(PLATFORM)) {
        if (this.deps.runtime.sessionExists(binding.sessionId)) this.subscribe(binding.sessionId);
      }
    } catch (e) {
      this.logger('[remote] resubscribe failed', e);
    }
  }

  private isAllowed(openId: string): boolean {
    const allowed = this.deps.settings.allowedOpenIds;
    return allowed.length > 0 && allowed.includes(openId);
  }

  /**
   * §remote-thread-anchor — 卡片应该回复到哪条消息（决定它落在哪个话题里）。
   *   1) 内存里最近一条入站消息 / 卡片消息（最准）；
   *   2) 进程重启后内存清空 → 退回持久化的 threadKey：
   *      群话题场景 threadKey 就是「会话卡」的 message_id（om_ 开头），回复它 = 回到同一话题；
   *      私聊场景 threadKey 是 chat_id（oc_ 开头），没有可回复的锚点，只能发新消息。
   */
  private replyAnchor(chatId: string, threadKey: string): string | undefined {
    const cached = this.lastMessageByThread.get(threadId(chatId, threadKey));
    if (cached !== undefined) return cached;
    return threadKey.startsWith('om_') ? threadKey : undefined;
  }

  // ── 单聊 chat_id 记忆（会话同步的 p2p 兜底） ─────────────────────────
  //   飞书没有「按 open_id 查单聊 chat_id」的接口，只能从入站消息里学；
  //   学到后落盘到 <dataDir>/remote.p2p.json，重启后仍可把桌面会话同步到手机。

  private p2pChatOf(openId: string): string | null {
    if (openId.length === 0) return null;
    const value = this.loadP2pChats()[openId];
    return typeof value === 'string' && value.length > 0 ? value : null;
  }

  private rememberP2pChat(openId: string, chatId: string): void {
    if (openId.length === 0 || chatId.length === 0 || this.deps.dataDir.length === 0) return;
    const map = this.loadP2pChats();
    if (map[openId] === chatId) return;
    map[openId] = chatId;
    this.p2pChats = map;
    try {
      writeFileSync(this.p2pChatPath(), JSON.stringify(map, null, 2), 'utf-8');
    } catch (e) {
      this.logger('[remote] 保存单聊 chat_id 失败', e);
    }
  }

  private loadP2pChats(): Record<string, string> {
    if (this.p2pChats !== null) return this.p2pChats;
    const out: Record<string, string> = {};
    try {
      const parsed = JSON.parse(readFileSync(this.p2pChatPath(), 'utf-8')) as unknown;
      if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const [key, value] of Object.entries(parsed as Record<string, unknown>)) {
          if (typeof value === 'string' && value.length > 0) out[key] = value;
        }
      }
    } catch {
      // 文件不存在 / 内容损坏 → 空表
    }
    this.p2pChats = out;
    return out;
  }

  private p2pChatPath(): string {
    return join(this.deps.dataDir, 'remote.p2p.json');
  }

  private async sendCard(message: FeishuInboundMessage, card: FeishuCard): Promise<void> {
    await this.deps.api.sendCard({
      chatId: message.chatId,
      card,
      threadKey: message.threadKey,
      replyTo: message.messageId,
    });
  }

  private async sendCardFromAction(action: FeishuInboundAction, card: FeishuCard): Promise<void> {
    await this.deps.api.sendCard({
      chatId: action.chatId,
      card,
      threadKey: action.threadKey,
    });
  }

  private async replyText(message: FeishuInboundMessage, text: string): Promise<void> {
    await this.deps.api.sendText({
      chatId: message.chatId,
      text,
      threadKey: message.threadKey,
      replyTo: message.messageId,
    });
  }
}

// ── helpers ───────────────────────────────────────────────────────────

function tail(text: string, max: number): string {
  return text.length <= max ? text : text.slice(text.length - max);
}

/** 文件名安全化（去掉 Windows / 飞书不允许的字符）。 */
function safeFileName(name: string): string {
  return name
    .replace(/[\\/:*?"<>|\n\r\t]/g, '_')
    .slice(0, 60)
    .trim();
}

/** 路径比较键：兼容 Windows 大小写 / 正反斜杠差异。 */
function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function sanitizeAttachmentName(name: string): string {
  const ext = extname(name);
  const base = basename(name, ext)
    .replace(/[^\p{L}\p{N}_-]+/gu, '_')
    .slice(0, 60);
  const safeBase = base.length > 0 ? base : 'attachment';
  const safeExt = ext.replace(/[^.\p{L}\p{N}]/gu, '').slice(0, 12);
  return `${safeBase}${safeExt}`;
}

function fallbackName(kind: FeishuAttachment['kind']): string {
  switch (kind) {
    case 'image':
      return 'image.png';
    case 'audio':
      return 'audio.opus';
    case 'video':
      return 'video.mp4';
    default:
      return 'file.bin';
  }
}

/** .md 导出时追加的附件清单（媒体正文已剥离 fence，路径信息保留在这里）。 */
function attachmentSection(items: readonly MediaDeliverable[]): string[] {
  if (items.length === 0) return [];
  return ['', '## 附件', ...items.map((item) => `- ${item.fileName}（${item.ref.path}）`)];
}

function threadId(chatId: string, threadKey: string): string {
  return `${chatId}:${threadKey}`;
}

function rawCard(card: FeishuCard): { type: 'raw'; data: FeishuCard } {
  return { type: 'raw', data: card };
}

function normalizeFormValue(value: string | undefined): string {
  if (value === undefined) return '';
  return value
    .split(',')
    .map((s) => s.trim())
    .filter((s) => s.length > 0)
    .join(', ');
}

function messageText(message: { parts?: Array<{ type?: string; text?: string }> }): string {
  if (!message.parts) return '';
  return message.parts
    .map((p) => (p.type === 'text' && typeof p.text === 'string' ? p.text : ''))
    .filter((s) => s.length > 0)
    .join('\n')
    .trim();
}

function buildTitle(text: string): string {
  const oneLine = text.replace(/\s+/g, ' ').trim();
  return `飞书 · ${clip(oneLine, 40)}`;
}

function shortId(): string {
  return newUuidV7().slice(-6);
}

function formatAnswers(
  questions: ReadonlyArray<{ header: string; question: string }>,
  answers: Readonly<Record<string, string>>,
): string {
  return questions
    .map((q, index) => {
      const value = answers[String(index)] ?? '';
      return value.length > 0 ? `**${clip(q.header, 40)}**：${clip(value, 200)}` : '';
    })
    .filter((s) => s.length > 0)
    .join('\n');
}

function toSessionInfo(binding: {
  sessionId: string;
  title: string;
  workspaceRoot: string;
  createdAt: string;
}): RemoteSessionInfo {
  return {
    id: binding.sessionId,
    title: binding.title,
    status: 'idle',
    workspaceRoot: binding.workspaceRoot,
    updatedAt: binding.createdAt,
    activeRunId: null,
  };
}

function sanitizeFileName(title: string): string {
  return title.replace(/[\\/:*?"<>|]/g, '_').slice(0, 60) || 'session';
}

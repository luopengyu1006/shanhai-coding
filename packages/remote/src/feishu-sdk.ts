// §remote-v1 — 飞书 SDK 适配（长连接 + 消息/卡片 API）。
//
//   依赖 `@larksuiteoapi/node-sdk`（自建应用 + 机器人 + 长连接，无需公网 IP）。
//   为避免 SDK 类型版本漂移，本文件用最小 duck-type 描述用到的 API，运行时
//   动态 import；测试完全不依赖本文件（使用类型端口注入假实现）。

import { createRequire } from 'node:module';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type {
  FeishuActionResponse,
  FeishuApiPort,
  FeishuAttachment,
  FeishuCard,
  FeishuChatType,
  FeishuInboundAction,
  FeishuInboundMessage,
  FeishuTransportPort,
} from './types.ts';

/**
 * im.file.create 的返回形状在不同 SDK 版本间不一致：新版直接把 `file_key` 放在顶层
 * （`{ file_key }`），旧版包在 `data` 里。两者都兼容，否则上传成功也会被误判为失败。
 */
interface LarkFileUploadResponse {
  data?: { file_key?: string };
  file_key?: string;
}

/** im.image.create 同样存在顶层 / data 两种返回形状。 */
interface LarkImageUploadResponse {
  data?: { image_key?: string };
  image_key?: string;
}

interface LarkMessageResponse {
  data?: { message_id?: string; thread_id?: string };
}

interface LarkClientLike {
  im: {
    message: {
      create(args: unknown): Promise<LarkMessageResponse>;
      reply(args: unknown): Promise<LarkMessageResponse>;
      patch(args: unknown): Promise<unknown>;
    };
    messageResource?: {
      get(args: unknown): Promise<{
        writeFile?: (filePath: string) => Promise<unknown>;
      }>;
    };
    file: {
      create(args: unknown): Promise<LarkFileUploadResponse>;
    };
    /** im/v1/images：发图片消息前必须先上传拿 image_key。 */
    image?: {
      create(args: unknown): Promise<LarkImageUploadResponse>;
    };
  };
}

interface LarkWsClientLike {
  start(args: unknown): Promise<void> | void;
  stop?: (args?: unknown) => Promise<void> | void;
}

interface LarkEventDispatcherLike {
  register(handlers: Record<string, (data: unknown) => unknown>): LarkEventDispatcherLike;
}

interface LarkModuleLike {
  Client: new (opts: unknown) => LarkClientLike;
  WSClient: new (opts: unknown) => LarkWsClientLike;
  EventDispatcher: new (opts: unknown) => LarkEventDispatcherLike;
  LoggerLevel: Record<string, number>;
}

export interface FeishuSdkOptions {
  appId: string;
  appSecret: string;
  logger?: (message: string, detail?: unknown) => void;
}

export interface FeishuSdkPorts {
  api: FeishuApiPort;
  transport: FeishuTransportPort;
  /** host / path 白名单校验用的 app id（便于上层展示）。 */
  appId: string;
}

export async function createFeishuSdkPorts(opts: FeishuSdkOptions): Promise<FeishuSdkPorts> {
  // §remote-esm-fix：SDK 的 ESM 产物在 getSdkVersion() 里直接读 __dirname。
  //   Electron 主进程是 ESM（没有 CJS 绑定）→ 首次 new Client/WSClient 就抛
  //   "__dirname is not defined"。两层兜底：
  //     1) 优先用 createRequire 加载 CJS 产物（lib/index.js，__dirname 真实存在）；
  //     2) 加载不到时退回动态 import，并在 import 前给 globalThis 挂 __dirname。
  installNodeCjsGlobals();
  const mod = await loadSdkModule();
  const log = opts.logger ?? (() => undefined);
  const client = new mod.Client({
    appId: opts.appId,
    appSecret: opts.appSecret,
    loggerLevel: mod.LoggerLevel['warn'] ?? mod.LoggerLevel['info'],
  });

  let wsClient: LarkWsClientLike | null = null;
  let handlers: {
    onMessage(message: FeishuInboundMessage): Promise<void> | void;
    onCardAction(action: FeishuInboundAction): Promise<FeishuActionResponse> | FeishuActionResponse;
  } | null = null;
  let connected = false;
  let lastError: string | null = null;

  const api: FeishuApiPort = {
    async sendCard(input) {
      const content = JSON.stringify(input.card);
      const thread = input.asThread === true ? { reply_in_thread: true } : {};
      if (input.replyTo && input.replyTo.length > 0) {
        const res = await client.im.message.reply({
          path: { message_id: input.replyTo },
          data: { msg_type: 'interactive', content },
        });
        return {
          messageId: String(res.data?.message_id ?? ''),
          ...(res.data?.thread_id !== undefined ? { threadId: String(res.data.thread_id) } : {}),
        };
      }
      const res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: input.chatId,
          msg_type: 'interactive',
          content,
          ...thread,
        },
      });
      return {
        messageId: String(res.data?.message_id ?? ''),
        ...(res.data?.thread_id !== undefined ? { threadId: String(res.data.thread_id) } : {}),
      };
    },
    async sendText(input) {
      const content = JSON.stringify({ text: input.text });
      const thread = input.asThread === true ? { reply_in_thread: true } : {};
      if (input.replyTo && input.replyTo.length > 0) {
        const res = await client.im.message.reply({
          path: { message_id: input.replyTo },
          data: { msg_type: 'text', content },
        });
        return { messageId: String(res.data?.message_id ?? '') };
      }
      const res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: {
          receive_id: input.chatId,
          msg_type: 'text',
          content,
          ...thread,
        },
      });
      return { messageId: String(res.data?.message_id ?? '') };
    },
    async updateCard(input) {
      await client.im.message.patch({
        path: { message_id: input.messageId },
        data: { content: JSON.stringify(input.card) },
      });
    },
    async downloadResource(input) {
      if (!client.im.messageResource) {
        throw new Error('飞书 SDK 不支持 messageResource.get');
      }
      const res = await client.im.messageResource.get({
        path: { message_id: input.messageId, file_key: input.fileKey },
        // 飞书只接受 image / file：音频、视频都按 file 下载
        params: { type: input.kind === 'image' ? 'image' : 'file' },
      });
      if (typeof res.writeFile !== 'function') {
        throw new Error('飞书资源下载失败：SDK 未返回 writeFile');
      }
      await res.writeFile(input.targetPath);
    },
    async uploadFile(input) {
      const buffer =
        typeof input.content === 'string'
          ? Buffer.from(input.content, 'utf-8')
          : Buffer.from(input.content);
      const uploaded = await client.im.file.create({
        data: {
          file_type: 'stream',
          file_name: input.fileName,
          file: buffer,
        },
      });
      const fileKey = uploaded.data?.file_key ?? uploaded.file_key;
      if (!fileKey) {
        throw new Error(
          `飞书文件上传失败：未返回 file_key（${JSON.stringify(uploaded).slice(0, 200)}）`,
        );
      }
      const content = JSON.stringify({ file_key: fileKey });
      if (input.replyTo && input.replyTo.length > 0) {
        const res = await client.im.message.reply({
          path: { message_id: input.replyTo },
          data: { msg_type: 'file', content },
        });
        return { messageId: String(res.data?.message_id ?? '') };
      }
      const res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: input.chatId, msg_type: 'file', content },
      });
      return { messageId: String(res.data?.message_id ?? '') };
    },
    async sendImage(input) {
      if (!client.im.image) throw new Error('飞书 SDK 不支持 im.image.create');
      const uploaded = await client.im.image.create({
        data: { image_type: 'message', image: Buffer.from(input.content) },
      });
      const imageKey = uploaded.data?.image_key ?? uploaded.image_key;
      if (!imageKey) {
        throw new Error(
          `飞书图片上传失败：未返回 image_key（${JSON.stringify(uploaded).slice(0, 200)}）`,
        );
      }
      const content = JSON.stringify({ image_key: imageKey });
      if (input.replyTo && input.replyTo.length > 0) {
        const res = await client.im.message.reply({
          path: { message_id: input.replyTo },
          data: { msg_type: 'image', content },
        });
        return { messageId: String(res.data?.message_id ?? '') };
      }
      const res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: input.chatId, msg_type: 'image', content },
      });
      return { messageId: String(res.data?.message_id ?? '') };
    },
    async sendMedia(input) {
      // 视频消息要求 file_type=mp4；非 mp4 由上层降级成 file 发送。
      const uploaded = await client.im.file.create({
        data: {
          file_type: 'mp4',
          file_name: input.fileName,
          file: Buffer.from(input.content),
        },
      });
      const fileKey = uploaded.data?.file_key ?? uploaded.file_key;
      if (!fileKey) {
        throw new Error(
          `飞书视频上传失败：未返回 file_key（${JSON.stringify(uploaded).slice(0, 200)}）`,
        );
      }
      let coverKey: string | undefined;
      if (input.cover !== undefined && input.cover.length > 0 && client.im.image) {
        const cover = await client.im.image.create({
          data: { image_type: 'message', image: Buffer.from(input.cover) },
        });
        coverKey = cover.data?.image_key ?? cover.image_key;
      }
      const content = JSON.stringify({
        file_key: fileKey,
        ...(coverKey !== undefined ? { image_key: coverKey } : {}),
        ...(input.durationMs !== undefined ? { duration: Math.round(input.durationMs) } : {}),
      });
      if (input.replyTo && input.replyTo.length > 0) {
        const res = await client.im.message.reply({
          path: { message_id: input.replyTo },
          data: { msg_type: 'media', content },
        });
        return { messageId: String(res.data?.message_id ?? '') };
      }
      const res = await client.im.message.create({
        params: { receive_id_type: 'chat_id' },
        data: { receive_id: input.chatId, msg_type: 'media', content },
      });
      return { messageId: String(res.data?.message_id ?? '') };
    },
  };

  const transport: FeishuTransportPort = {
    async start(input) {
      handlers = input;
      const dispatcher = new mod.EventDispatcher({}).register({
        'im.message.receive_v1': (data: unknown) => {
          const message = normalizeMessage(data);
          if (message === null) return;
          void Promise.resolve(handlers?.onMessage(message)).catch((e: unknown) => {
            log('[feishu] onMessage failed', e);
          });
          return;
        },
        'card.action.trigger': (data: unknown) => {
          const action = normalizeAction(data);
          if (action === null) return { toast: { type: 'error', content: '无法识别的卡片操作' } };
          try {
            return handlers?.onCardAction(action) ?? { toast: { type: 'info', content: '已收到' } };
          } catch (e) {
            log('[feishu] onCardAction failed', e);
            return { toast: { type: 'error', content: '处理失败' } };
          }
        },
      });
      wsClient = new mod.WSClient({
        appId: opts.appId,
        appSecret: opts.appSecret,
        loggerLevel: mod.LoggerLevel['warn'] ?? mod.LoggerLevel['info'],
      });
      await wsClient.start({ eventDispatcher: dispatcher });
      connected = true;
      lastError = null;
      log('[feishu] ws connected');
    },
    async stop() {
      connected = false;
      try {
        await wsClient?.stop?.();
      } catch (e) {
        log('[feishu] ws stop failed', e);
      }
      wsClient = null;
      handlers = null;
    },
    status() {
      return { connected, lastError };
    },
  };

  return { api, transport, appId: opts.appId };
}

// ── CJS 全局垫片（SDK ESM 产物依赖 __dirname） ───────────────────────

async function loadSdkModule(): Promise<LarkModuleLike> {
  try {
    const require = createRequire(import.meta.url);
    return require('@larksuiteoapi/node-sdk') as LarkModuleLike;
  } catch {
    // require 不可用（纯 ESM 打包）→ 回落到动态 import + 全局垫片
    return (await import('@larksuiteoapi/node-sdk')) as unknown as LarkModuleLike;
  }
}

/**
 * @larksuiteoapi/node-sdk 的 ESM 包在 getSdkVersion() 中直接引用 `__dirname`。
 * 本包 / Electron 主进程都是原生 ESM（无该绑定），首次 new Client/WSClient 时会抛
 * `__dirname is not defined`。ESM 里未声明的标识符会回落到全局对象，因此在动态
 * import 前把 SDK 目录挂到 globalThis 即可。
 */
function installNodeCjsGlobals(): void {
  const g = globalThis as { __dirname?: string; __filename?: string };
  if (typeof g.__dirname === 'string' && g.__dirname.length > 0) return;
  try {
    const require = createRequire(import.meta.url);
    const pkgPath = require.resolve('@larksuiteoapi/node-sdk/package.json');
    // SDK 期望 __dirname = <sdk>/es 或 <sdk>/lib，再 ../package.json 拿版本
    const sdkRoot = dirname(pkgPath);
    g.__dirname = join(sdkRoot, 'es');
    g.__filename = join(sdkRoot, 'es', 'index.js');
    return;
  } catch {
    // 打包后子路径可能无法解析 → 回落到当前模块目录（版本号降级为 unknown，不影响功能）
  }
  try {
    const filename = fileURLToPath(import.meta.url);
    g.__dirname = dirname(filename);
    g.__filename = filename;
  } catch {
    // 非 ESM 环境：忽略
  }
}

// ── 事件归一化 ────────────────────────────────────────────────────────
function normalizeMessage(data: unknown): FeishuInboundMessage | null {
  const root = asRecord(data);
  const message = asRecord(root['message']);
  const sender = asRecord(root['sender']);
  const senderId = asRecord(sender['sender_id']);
  const messageId = String(message['message_id'] ?? '');
  const chatId = String(message['chat_id'] ?? '');
  if (messageId.length === 0 || chatId.length === 0) return null;
  const chatType: FeishuChatType = message['chat_type'] === 'p2p' ? 'p2p' : 'group';
  const threadKey = String(message['thread_id'] ?? message['root_id'] ?? chatId);
  const messageType = String(message['message_type'] ?? 'text');
  const content = parseTextContent(message['content']);
  const attachments = parseAttachments(messageType, message['content']);
  return {
    eventId: `msg:${messageId}`,
    messageId,
    chatId,
    chatType,
    threadKey,
    text: stripMentions(content),
    sender: {
      openId: String(senderId['open_id'] ?? ''),
      ...(typeof sender['sender_type'] === 'string' ? { name: String(sender['sender_type']) } : {}),
    },
    createdAt: new Date().toISOString(),
    ...(attachments.length > 0 ? { attachments } : {}),
  };
}

function parseAttachments(messageType: string, rawContent: unknown): FeishuAttachment[] {
  const out: FeishuAttachment[] = [];
  const parsed = parseJsonRecord(rawContent);
  if (messageType === 'image') {
    const key = String(parsed['image_key'] ?? '');
    if (key.length > 0) out.push({ kind: 'image', key, name: 'image.png' });
  } else if (messageType === 'file') {
    const key = String(parsed['file_key'] ?? '');
    if (key.length > 0) {
      out.push({ kind: 'file', key, name: String(parsed['file_name'] ?? 'file.bin') });
    }
  } else if (messageType === 'audio') {
    const key = String(parsed['file_key'] ?? '');
    if (key.length > 0) out.push({ kind: 'audio', key, name: 'audio.opus' });
  } else if (messageType === 'media') {
    const key = String(parsed['file_key'] ?? '');
    if (key.length > 0)
      out.push({ kind: 'video', key, name: String(parsed['file_name'] ?? 'video.mp4') });
  }
  return out;
}

function parseJsonRecord(raw: unknown): Record<string, unknown> {
  if (typeof raw !== 'string') return {};
  try {
    return asRecord(JSON.parse(raw) as unknown);
  } catch {
    return {};
  }
}

function normalizeAction(data: unknown): FeishuInboundAction | null {
  const root = asRecord(data);
  const action = asRecord(root['action']);
  const context = asRecord(root['context']);
  const operator = asRecord(root['operator']);
  const value = asRecord(action['value']);
  const formValue = normalizeFormValue(action['form_value']);
  const messageId = String(context['open_message_id'] ?? '');
  const chatId = String(context['open_chat_id'] ?? '');
  if (messageId.length === 0 || chatId.length === 0) return null;
  // §remote-card-action：卡片回调上下文不携带 chat_type。
  //   chatType 仅用于日志展示与 isP2pCommandsOnly 判断（后者只在 onMessage 路径用），
  //   卡片回调路径不依赖它做安全决策，故保守标为 'p2p'。
  const chatType: FeishuChatType = 'p2p';
  // §remote-card-thread：open_thread_id 在话题群回调中携带；缺失时回退 chatId
  //   （私聊正确；非话题群无 thread 概念也正确；话题群缺失属罕见边缘情况）。
  const threadKey = String(context['open_thread_id'] ?? chatId);
  // §remote-card-idempotent：eventId 用 messageId 做确定性键（回调重试时幂等），
  //   不再用 Date.now() 导致每次重试都被当作新事件。
  const eventId = `act:${messageId}`;
  return {
    eventId,
    messageId,
    chatId,
    chatType,
    threadKey,
    sender: { openId: String(operator['open_id'] ?? '') },
    value,
    formValue,
  };
}

function parseTextContent(raw: unknown): string {
  if (typeof raw !== 'string') return '';
  try {
    const parsed = asRecord(JSON.parse(raw) as unknown);
    return typeof parsed['text'] === 'string' ? parsed['text'] : '';
  } catch {
    return '';
  }
}

function stripMentions(text: string): string {
  return text.replace(/@_user_\d+/g, '').trim();
}

function normalizeFormValue(value: unknown): Record<string, string> {
  const out: Record<string, string> = {};
  const record = asRecord(value);
  for (const [key, raw] of Object.entries(record)) {
    if (typeof raw === 'string') {
      out[key] = raw;
    } else if (Array.isArray(raw)) {
      out[key] = raw.map((item) => String(item)).join(', ');
    } else if (typeof raw === 'number' || typeof raw === 'boolean') {
      out[key] = String(raw);
    }
  }
  return out;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

/** 便于上层构造卡片时复用的类型出口。 */
export type { FeishuCard };

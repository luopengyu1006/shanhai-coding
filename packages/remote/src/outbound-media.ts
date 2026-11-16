// §remote-media — 把 assistant 正文里的 ```resource 围栏块翻译成飞书可发送的媒体。
//
//   设计约束（与 Electron 显示逻辑解耦）：
//     1) 媒体事实来源与桌面端完全一致：正文里的 resource fence（contracts 纯函数解析）。
//     2) 只处理 image / video；其它 kind（file / html / pdf / audio）原样保留，
//        飞书侧行为与改造前一致。
//     3) 只有「确认可投递」的 fence 才会从正文里剥离；解析失败 / 路径越界 / 超限的
//        fence 保持原样，避免信息丢失。
//     4) 路径校验对齐 sendWorkspaceFile：realpath + 根目录包含判定，防 symlink 逃逸。

import { realpathSync, statSync } from 'node:fs';
import { basename, isAbsolute, relative, resolve, sep } from 'node:path';
import {
  fileExtension,
  normalizeResourcePath,
  parseResourceBlock,
  type ResourceKind,
  type ResourceRef,
} from '@shanhai/contracts';

/** 单次 run 最多下发几条媒体消息（防止刷屏 / 触发飞书频率限制）。 */
export const MAX_MEDIA_ITEMS = 5;
/** 飞书图片消息上限（im/v1/images 对 message 类型图片的限制）。 */
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
/** 文件 / 视频消息上限（与 remote-service 的 MAX_UPLOAD_BYTES 保持一致）。 */
export const MAX_MEDIA_BYTES = 20 * 1024 * 1024;

/** 飞书 image 消息支持的位图格式（svg / avif 等降级为文件）。 */
const FEISHU_IMAGE_EXT = new Set([
  'png',
  'jpg',
  'jpeg',
  'webp',
  'gif',
  'bmp',
  'ico',
  'tif',
  'tiff',
]);

export type DeliverKind = 'image' | 'video' | 'file';

export interface MediaDeliverable {
  /** 计划使用的飞书消息类型（file = 降级发送）。 */
  deliverAs: DeliverKind;
  /** 原始 resource 声明（kind 可能是 image / video）。 */
  ref: ResourceRef;
  absPath: string;
  fileName: string;
  size: number;
}

export interface CollectMediaResult {
  /** 剥离了「已投递媒体 fence」后的正文；没有可投递项时与入参完全相同。 */
  text: string;
  items: MediaDeliverable[];
  /** 声明了 image/video 但无法投递（缺失 / 越界 / 超限 / 超出条数）的数量。 */
  skipped: number;
}

type Resolution = { item: MediaDeliverable } | { duplicate: true } | null;

/**
 * 从正文中提取可投递的图片 / 视频。
 *   - workspace 为空 / 不存在时原样返回（不剥离任何 fence）。
 *   - 同一文件被多次声明只发一次，重复 fence 会被剥离。
 */
export function collectMediaDeliverables(content: string, workspace: string): CollectMediaResult {
  const unchanged: CollectMediaResult = { text: content, items: [], skipped: 0 };
  if (workspace.trim().length === 0) return unchanged;

  const normalized = content.replace(/\r\n?/g, '\n');
  const lines = normalized.split('\n');
  const kept: string[] = [];
  const items: MediaDeliverable[] = [];
  const seen = new Set<string>();
  let skipped = 0;
  let removed = false;
  let i = 0;

  while (i < lines.length) {
    if (!/^```resource\s*$/.test(lines[i] ?? '')) {
      kept.push(lines[i] ?? '');
      i += 1;
      continue;
    }
    const body: string[] = [];
    let j = i + 1;
    while (j < lines.length && !/^```\s*$/.test(lines[j] ?? '')) {
      body.push(lines[j] ?? '');
      j += 1;
    }
    const closed = j < lines.length;
    const next = closed ? j + 1 : lines.length;
    const fenceLines = lines.slice(i, next);
    const ref = parseResourceBlock(body.join('\n'));
    const kind = mediaKind(ref);
    if (ref === null || kind === null) {
      // 非 image/video 或解析失败：保持改造前的行为（原样交给卡片 / .md）
      kept.push(...fenceLines);
      i = next;
      continue;
    }
    const resolution = resolveDeliverable(ref, kind, workspace, seen);
    if (resolution === null) {
      skipped += 1;
      kept.push(...fenceLines);
      i = next;
      continue;
    }
    if ('duplicate' in resolution) {
      removed = true;
      i = next;
      continue;
    }
    if (items.length >= MAX_MEDIA_ITEMS) {
      skipped += 1;
      kept.push(...fenceLines);
      i = next;
      continue;
    }
    seen.add(pathKey(resolution.item.absPath));
    items.push(resolution.item);
    removed = true;
    i = next;
  }

  if (!removed) return { text: content, items, skipped };
  const text = kept
    .join('\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return {
    // 极端情况下（整段正文只有 fence）保留一个占位，避免发空卡片
    text: text.length > 0 ? text : '（已生成附件，见下方消息）',
    items,
    skipped,
  };
}

function mediaKind(ref: ResourceRef | null): 'image' | 'video' | null {
  if (ref === null) return null;
  const kind: ResourceKind = ref.kind;
  return kind === 'image' || kind === 'video' ? kind : null;
}

function resolveDeliverable(
  ref: ResourceRef,
  kind: 'image' | 'video',
  workspace: string,
  seen: ReadonlySet<string>,
): Resolution {
  try {
    const root = realpathSync(workspace);
    const target = realpathSync(resolve(root, normalizeResourcePath(ref.path)));
    const rel = relative(root, target);
    if (rel.length === 0 || rel.startsWith('..') || isAbsolute(rel) || rel.includes(`..${sep}`)) {
      return null;
    }
    const stat = statSync(target);
    if (!stat.isFile() || stat.size <= 0) return null;
    const ext = fileExtension(target);
    const deliverAs = deliverKindOf(kind, ext, stat.size);
    if (deliverAs === null) return null;
    const key = pathKey(target);
    if (seen.has(key)) return { duplicate: true };
    return {
      item: {
        deliverAs,
        ref,
        absPath: target,
        fileName: basename(target),
        size: stat.size,
      },
    };
  } catch {
    return null;
  }
}

/** 按格式 / 大小决定用 image、media 还是降级 file；null = 超过飞书上限。 */
function deliverKindOf(kind: 'image' | 'video', ext: string, size: number): DeliverKind | null {
  if (size > MAX_MEDIA_BYTES) return null;
  if (kind === 'image') {
    return FEISHU_IMAGE_EXT.has(ext) && size <= MAX_IMAGE_BYTES ? 'image' : 'file';
  }
  return ext === 'mp4' ? 'video' : 'file';
}

function pathKey(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

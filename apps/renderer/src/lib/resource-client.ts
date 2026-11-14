// ============================================================================
// 资源客户端（renderer 侧）
//
//   渲染进程不碰 fs：
//     - 元数据走 shanhai.resource.stat
//     - 媒体内容走 shanhai-resource:// 协议
//     - 打开 / 定位走主进程 shell
//
//   浏览器 / 单测环境没有 window.shanhai 时全部降级为 null / false，
//   由 ResourceCard 渲染「不可访问」卡而不是抛错。
// ============================================================================

import type {
  IpcResponseEnvelope,
  ResourceActionResult,
  ResourceStatResult,
} from '@shanhai/contracts';
import { createWindowBridge } from '../ipc/bridge.ts';

export const RESOURCE_SCHEME = 'shanhai-resource';

let requestSeq = 0;

function nextRequestId(): string {
  requestSeq += 1;
  return `zh-resource-${Date.now().toString(36)}-${requestSeq}`;
}

/** 绝对路径 → 特权协议 URL；路径本身不会离开主进程的校验。 */
export function resourceUrl(absolutePath: string): string {
  return `${RESOURCE_SCHEME}://file?path=${encodeURIComponent(absolutePath)}`;
}

async function invoke<TResult>(
  channel: 'shanhai.resource.stat' | 'shanhai.resource.open' | 'shanhai.resource.reveal',
  params: { path: string; workspaceRoot?: string },
): Promise<TResult | null> {
  const api = createWindowBridge();
  if (!api) return null;
  try {
    const env: IpcResponseEnvelope = await api.invoke(channel, params, nextRequestId());
    return env.ok ? (env.result as TResult) : null;
  } catch {
    return null;
  }
}

export async function statResource(
  path: string,
  workspaceRoot?: string,
): Promise<ResourceStatResult | null> {
  return invoke<ResourceStatResult>('shanhai.resource.stat', {
    path,
    ...(workspaceRoot !== undefined && workspaceRoot.length > 0 ? { workspaceRoot } : {}),
  });
}

export async function openResource(path: string, workspaceRoot?: string): Promise<boolean> {
  const result = await invoke<ResourceActionResult>('shanhai.resource.open', {
    path,
    ...(workspaceRoot !== undefined && workspaceRoot.length > 0 ? { workspaceRoot } : {}),
  });
  return result?.opened === true;
}

export async function revealResource(path: string, workspaceRoot?: string): Promise<boolean> {
  const result = await invoke<ResourceActionResult>('shanhai.resource.reveal', {
    path,
    ...(workspaceRoot !== undefined && workspaceRoot.length > 0 ? { workspaceRoot } : {}),
  });
  return result?.opened === true;
}

/** 复制文本：优先 Clipboard API，缺权限时退到隐藏 textarea。 */
export async function copyText(text: string): Promise<boolean> {
  if (typeof navigator !== 'undefined' && navigator.clipboard?.writeText) {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      /* fall through */
    }
  }
  if (typeof document === 'undefined') return false;
  try {
    const area = document.createElement('textarea');
    area.value = text;
    area.setAttribute('readonly', '');
    area.style.position = 'fixed';
    area.style.opacity = '0';
    document.body.appendChild(area);
    area.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(area);
    return ok;
  } catch {
    return false;
  }
}

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes <= 0) return '0 B';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  if (bytes < 1024 * 1024 * 1024) return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
  return `${(bytes / (1024 * 1024 * 1024)).toFixed(2)} GB`;
}

// ============================================================================
// ResourceCard —— 用户可见文件 / 媒体卡片（ADR-0088 · ResourceRef）
//
//   设计原则：**永不空白**。
//     - stat 失败 / 文件不存在 / 无 bridge → 仍渲染一张带路径的卡 + 可定位
//     - 图片 / 视频解码失败 → 退成文件卡，不留破图
//     - HTML 预览默认收起，展开才挂 iframe，且 sandbox 隔离
//
//   媒体地址统一走 shanhai-resource://（主进程做 realpath + 根目录校验），
//   渲染进程不接触 fs，也不把 file:// 暴露给 CSP。
// ============================================================================

import type { ResourceRef, ResourceStatResult } from '@shanhai/contracts';
import { resourceDisplayName } from '@shanhai/contracts';
import { type ReactNode, useEffect, useMemo, useState } from 'react';
import {
  copyText,
  formatBytes,
  openResource,
  resourceUrl,
  revealResource,
  statResource,
} from '../../lib/resource-client.ts';

export interface ResourceCardProps {
  resource: ResourceRef;
  workspaceRoot?: string;
  /** 紧凑模式：用于工具结果里的文件卡（不展示大预览） */
  compact?: boolean;
}

type Phase = 'loading' | 'ready' | 'error';

const REASON_LABEL: Record<string, string> = {
  nonexistent: '文件不存在或已被移动',
  outside_workspace: '路径不在当前工作区',
  not_file: '目标不是普通文件',
  denied: '无权访问该文件',
};

const KIND_GLYPH: Record<string, string> = {
  image: '图',
  video: '影',
  audio: '音',
  html: '页',
  pdf: '册',
  file: '文',
};

function formatMtime(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '';
  try {
    return new Date(ms).toLocaleString('zh-CN', { hour12: false });
  } catch {
    return '';
  }
}

export function ResourceCard({ resource, workspaceRoot, compact }: ResourceCardProps): ReactNode {
  const [phase, setPhase] = useState<Phase>('loading');
  const [stat, setStat] = useState<ResourceStatResult | null>(null);
  const [broken, setBroken] = useState(false);
  const [previewOpen, setPreviewOpen] = useState(false);
  const [zoomed, setZoomed] = useState(false);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);

  useEffect(() => {
    let alive = true;
    setPhase('loading');
    setStat(null);
    setBroken(false);
    setPreviewOpen(false);
    setZoomed(false);
    setActionError(null);
    void statResource(resource.path, workspaceRoot).then((result) => {
      if (!alive) return;
      if (result === null) {
        // 无 IPC（浏览器 / 单测）：不谎报存在性，直接走「未校验」文件卡。
        setPhase('ready');
        return;
      }
      setStat(result);
      setPhase(result.exists ? 'ready' : 'error');
    });
    return () => {
      alive = false;
    };
  }, [resource.path, workspaceRoot]);

  const kind = stat?.kind ?? resource.kind;
  const name = stat?.name ?? resourceDisplayName(resource);
  const absolutePath = stat?.path ?? resource.path;
  const exists = stat?.exists === true;
  const mime = stat?.mime !== undefined && stat.mime.length > 0 ? stat.mime : resource.mime;
  const hasStat = stat !== null;

  const metaLine = useMemo(() => {
    const parts: string[] = [];
    if (hasStat) parts.push(formatBytes(stat?.bytes ?? 0));
    if (hasStat && stat?.mtimeMs) {
      const at = formatMtime(stat.mtimeMs);
      if (at.length > 0) parts.push(at);
    }
    if (mime !== undefined && mime.length > 0) parts.push(mime);
    return parts.join(' · ');
  }, [hasStat, stat?.bytes, stat?.mtimeMs, mime]);

  const runAction = async (action: 'open' | 'reveal'): Promise<void> => {
    setActionError(null);
    const ok =
      action === 'open'
        ? await openResource(absolutePath, workspaceRoot)
        : await revealResource(absolutePath, workspaceRoot);
    if (!ok) setActionError(action === 'open' ? '打开失败' : '定位失败');
  };

  const handleCopyPath = async (): Promise<void> => {
    const ok = await copyText(absolutePath);
    setCopied(ok);
    if (ok) setTimeout(() => setCopied(false), 1500);
  };

  const showMedia = exists && !broken && (kind === 'image' || kind === 'video' || kind === 'audio');
  const header = (
    <div className="zh-resource-head">
      <span className="zh-resource-glyph" data-kind={kind} aria-hidden="true">
        {KIND_GLYPH[kind] ?? '文'}
      </span>
      <span className="zh-resource-name" title={name}>
        {name}
      </span>
      {metaLine.length > 0 ? <span className="zh-resource-meta">{metaLine}</span> : null}
    </div>
  );

  const actions = (
    <div className="zh-resource-actions">
      <button
        type="button"
        className="zh-resource-btn"
        disabled={!exists}
        onClick={() => void runAction('open')}
        title={exists ? '用系统默认程序打开' : '文件不可用'}
      >
        打开
      </button>
      <button
        type="button"
        className="zh-resource-btn"
        disabled={!exists}
        onClick={() => void runAction('reveal')}
        title={exists ? '在文件夹中显示' : '文件不可用'}
      >
        定位
      </button>
      <button type="button" className="zh-resource-btn" onClick={() => void handleCopyPath()}>
        {copied ? '已复制' : '复制路径'}
      </button>
      {kind === 'html' && exists ? (
        <button
          type="button"
          className="zh-resource-btn zh-resource-btn-primary"
          onClick={() => setPreviewOpen((v) => !v)}
          aria-expanded={previewOpen}
        >
          {previewOpen ? '收起预览' : '预览'}
        </button>
      ) : null}
      {actionError !== null ? (
        <span className="zh-resource-action-error">{actionError}</span>
      ) : null}
    </div>
  );

  if (phase === 'loading') {
    return (
      <div className="zh-resource-card" data-kind={kind} data-compact={compact ? 'true' : 'false'}>
        {header}
        <div className="zh-resource-loading">读取文件信息…</div>
      </div>
    );
  }

  if (phase === 'error' || (!exists && hasStat)) {
    return (
      <section
        className="zh-resource-card"
        data-kind="missing"
        data-compact={compact ? 'true' : 'false'}
        aria-label={`无法访问 ${name}`}
      >
        {header}
        <div className="zh-resource-error">
          {REASON_LABEL[stat?.reason ?? 'nonexistent'] ?? '无法访问该文件'}
        </div>
        <code className="zh-resource-path">{absolutePath}</code>
        {actions}
      </section>
    );
  }

  return (
    <div
      className="zh-resource-card"
      data-kind={kind}
      data-compact={compact ? 'true' : 'false'}
      data-zoomed={zoomed ? 'true' : 'false'}
    >
      {header}
      {kind === 'image' && showMedia ? (
        <button
          type="button"
          className="zh-resource-media-btn"
          onClick={() => setZoomed((v) => !v)}
          title={zoomed ? '缩小' : '放大'}
        >
          <img
            className="zh-resource-image"
            src={resourceUrl(absolutePath)}
            alt={name}
            loading="lazy"
            onError={() => setBroken(true)}
          />
        </button>
      ) : null}
      {kind === 'video' && showMedia ? (
        /* biome-ignore lint/a11y/useMediaCaption: 用户生成的媒体没有字幕轨，无法凭空提供 captions */
        <video
          className="zh-resource-video"
          controls
          preload="metadata"
          src={resourceUrl(absolutePath)}
          onError={() => setBroken(true)}
        >
          当前环境不支持播放该视频。
        </video>
      ) : null}
      {kind === 'audio' && showMedia ? (
        /* biome-ignore lint/a11y/useMediaCaption: 用户生成的媒体没有字幕轨，无法凭空提供 captions */
        <audio
          className="zh-resource-audio"
          controls
          preload="metadata"
          src={resourceUrl(absolutePath)}
          onError={() => setBroken(true)}
        >
          当前环境不支持播放该音频。
        </audio>
      ) : null}
      {kind === 'html' && previewOpen && exists ? (
        <iframe
          className="zh-resource-frame"
          title={name}
          src={resourceUrl(absolutePath)}
          sandbox="allow-scripts"
          referrerPolicy="no-referrer"
        />
      ) : null}
      {kind === 'file' || kind === 'pdf' || !hasStat || broken ? (
        <code className="zh-resource-path">{absolutePath}</code>
      ) : null}
      {broken ? (
        <div className="zh-resource-error">预览加载失败（格式不受支持或体积过大）</div>
      ) : null}
      {actions}
    </div>
  );
}

// BrowserPreview（浏览器预览投屏）renderer 控制器 — Wave 3c / ADR-0092
//
//   - 控制：shanhai.browser.preview 窄通道（action: start/stop + 设备预设）
//   - 推送：preload 的 onBrowserPreviewEvent（shanhai.browser.preview.event）
//     - frame：投屏帧（base64 jpeg，高频流，只保最新一帧）
//     - download：下载事件（begin/completed/canceled/interrupted，保最近几条）
//   - 显式降级（ADR-0018）：preload 未实现订阅（旧装配 / 浏览器环境）→
//     supported=false，面板显示「投屏不可用」而非假画面。
//
//   数据量小，直接 useState，不引入 store；面板隐藏（右栏折叠）时组件卸载，
//   退订即可 —— 投屏开关状态由 browser host 真值决定，重挂载后重新拉起。

import type {
  BrowserDownloadEventPayload,
  BrowserPreviewDevice,
  BrowserPreviewFramePayload,
} from '@shanhai/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

export interface BrowserPreviewController {
  /** preload 是否提供投屏事件订阅（旧装配 / 浏览器 dev 环境为 false） */
  supported: boolean;
  /** 预览是否已开启（最近一次 start/stop 控制成功后的期望态） */
  running: boolean;
  /** 控制请求在途 */
  busy: boolean;
  /** 最近一次控制失败的用户可读信息（成功后清空） */
  error: string | null;
  /** 最新一帧（null = 尚未收到帧）；src 可直接给 <img> */
  frame: { src: string; width: number; height: number; at: number } | null;
  /** 最近一次 start 的回执文本（含设备预设信息） */
  lastAck: string | null;
  /** 当前生效的设备预设（start 无 device / stop 后为 null = 配置视口原样） */
  activeDevice: BrowserPreviewDevice | null;
  /** 最近几条下载事件（新在前，最多 MAX_DOWNLOADS 条）；seq = 到达序号，渲染 key 用 */
  downloads: readonly BrowserDownloadEventItem[];
  onStart(device?: BrowserPreviewDevice): void;
  onStop(): void;
  onClearError(): void;
}

/** 下载事件 + 到达序号（渲染 key 不能用数组下标，biome noArrayIndexKey）。 */
export interface BrowserDownloadEventItem extends BrowserDownloadEventPayload {
  seq: number;
}

const CH_PREVIEW = 'shanhai.browser.preview' as const;
const MAX_DOWNLOADS = 6;

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function useBrowserPreview(activeSessionId: string | null): BrowserPreviewController {
  const [api] = useState<ShanhaiApi | null>(() => createWindowBridge());
  const supported = api?.onBrowserPreviewEvent !== undefined;
  const [running, setRunning] = useState<boolean>(false);
  const [busy, setBusy] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [frame, setFrame] = useState<BrowserPreviewController['frame']>(null);
  const [lastAck, setLastAck] = useState<string | null>(null);
  const [activeDevice, setActiveDevice] = useState<BrowserPreviewDevice | null>(null);
  const [downloads, setDownloads] = useState<BrowserDownloadEventItem[]>([]);
  // 控制请求序号：慢响应回来时若已有更新的控制请求，丢弃旧结果
  const controlSeq = useRef(0);
  // 下载事件到达序号（渲染 key；区别于数组下标）
  const downloadSeq = useRef(0);

  // §browser-session（ADR-0095）：会话切换时清空本面板的全部状态。
  //   浏览器预览是**会话级资源** —— 旧会话的最后一帧、投屏开关、下载记录都不能
  //   泄漏到新会话（那会让用户以为新会话在投屏别人的页面，
  //   且「让 Agent 看这一屏」会把别的会话的截图注入当前会话）。
  useEffect(() => {
    if (activeSessionId === null) {
      // 无活动会话：面板本就不该持有任何会话的状态。
      setFrame(null);
      setRunning(false);
      return;
    }
    setFrame(null);
    setRunning(false);
    setDownloads([]);
    setActiveDevice(null);
    setLastAck(null);
    setError(null);
  }, [activeSessionId]);

  // 推送订阅：帧只保最新一帧；下载事件追加（新在前）。
  //   §browser-session：只接受**当前会话**的推送（对齐终端镜像的过滤范式）。
  useEffect(() => {
    if (!api || api.onBrowserPreviewEvent === undefined) return;
    return api.onBrowserPreviewEvent((payload) => {
      if (payload.sessionId !== activeSessionId) return;
      if (payload.kind === 'frame') {
        const f = payload as BrowserPreviewFramePayload;
        setFrame({
          src: `data:${f.mimeType};base64,${f.data}`,
          width: f.width,
          height: f.height,
          at: f.timestamp,
        });
      } else {
        downloadSeq.current += 1;
        const item: BrowserDownloadEventItem = {
          ...(payload as BrowserDownloadEventPayload),
          seq: downloadSeq.current,
        };
        setDownloads((prev) => [item, ...prev].slice(0, MAX_DOWNLOADS));
      }
    });
  }, [api, activeSessionId]);

  const control = useCallback(
    async (params: { action: 'start' | 'stop'; device?: BrowserPreviewDevice }): Promise<void> => {
      if (api === null) {
        setError('桌面 IPC 未就绪');
        return;
      }
      if (activeSessionId === null) {
        setError('没有活动会话，无法控制浏览器预览');
        return;
      }
      const seq = ++controlSeq.current;
      setBusy(true);
      setError(null);
      try {
        const envelope = await api.invoke(
          CH_PREVIEW,
          // §browser-session：带上会话 id —— 投屏作用在**本会话**的标签页上。
          { ...params, sessionId: activeSessionId },
          rid('browser-preview'),
        );
        if (seq !== controlSeq.current) return;
        if (!envelope.ok) {
          setError(envelope.error?.userMessage ?? '预览控制调用失败');
          return;
        }
        const result = envelope.result as { text?: unknown } | undefined;
        setLastAck(typeof result?.text === 'string' ? result.text : null);
        setRunning(params.action === 'start');
        setActiveDevice(
          params.action === 'start' && params.device !== undefined ? params.device : null,
        );
      } catch (e: unknown) {
        if (seq !== controlSeq.current) return;
        setError(e instanceof Error ? e.message : String(e));
      } finally {
        if (seq === controlSeq.current) setBusy(false);
      }
    },
    [api, activeSessionId],
  );

  const onStart = useCallback(
    (device?: BrowserPreviewDevice): void => {
      void control({ action: 'start', ...(device !== undefined ? { device } : {}) });
    },
    [control],
  );

  const onStop = useCallback((): void => {
    void control({ action: 'stop' });
  }, [control]);

  const onClearError = useCallback((): void => {
    setError(null);
  }, []);

  return {
    supported,
    running,
    busy,
    error,
    frame,
    lastAck,
    activeDevice,
    downloads,
    onStart,
    onStop,
    onClearError,
  };
}

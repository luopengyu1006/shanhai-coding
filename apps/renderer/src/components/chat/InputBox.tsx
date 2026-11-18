// ============================================================================
// chat/InputBox.tsx
// 阶段 A.4 抽取自 src/app/layout.tsx（原行 265-271,273-302）
// 仅迁移组件本体；事件 / 状态由调用方通过 props 注入，便于单元测试。
//
// §P2-A：当父组件想要「切换会话时清空 / 重置草稿」时，传 `key={persistKey}`
//  remount InputBox → useState(initialValue) 重读。组件内部仍管理 value 状态；
//  草稿持久化（localStorage）由 persistKey + initialValue 协作（持久化层
//  在父组件 / store；本组件仅在 mount 时读，发送时清；持久化由本组件自行
//  saveDraft 实现 —— 见 lib/draft.ts）。
//
// §M4-18-a 附件输入：
//   - 粘贴 / 拖拽 / 选择文件 → 图片与文本附件统一进 attachments 条；
//   - 粘贴纯文本超过 PASTE_TEXT_ATTACH_THRESHOLD 字 → 直接转成文本附件，
//     不再把几千字塞进 textarea；
//   - 发送时把附件交给 onSend；图片由上层转成 IPC attachments（image part），
//     文本附件由上层内联进发送文本。
// ============================================================================

import type { SendMode } from '@shanhai/contracts';
import {
  type ChangeEvent,
  type ClipboardEvent,
  type DragEvent,
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import {
  filesFromClipboardData,
  filesToAttachments,
  formatAttachmentBytes,
  type InputAttachment,
  isImageAttachment,
  MAX_ATTACHMENTS,
  makePastedTextAttachment,
  PASTE_TEXT_ATTACH_THRESHOLD,
} from '../../lib/attachments.ts';
import { clearDraft, loadDraft, saveDraft } from '../../lib/draft.ts';

const MAX_LEN_SOFT = 8000;

export interface InputBoxProps {
  placeholder: string;
  /**
   * 发送回调。
   *   - 普通 Enter / 点击：mode 省略（等价 'auto'）—— 空闲直接发、运行中自动排队（图片不排队）
   *   - Ctrl/Cmd+Enter（运行中）：mode='steer' —— 插话进当前 run，不打断；支持图片附件
   *   - attachments：图片 / 文本附件（可为空数组）
   */
  onSend(text: string, mode?: SendMode, attachments?: readonly InputAttachment[]): void;
  onInterrupt(): void;
  busy: boolean;
  multiLine?: boolean;
  /**
   * §P2-A：用于「切换会话时换草稿」。父组件传 `key={persistKey}` 来 remount；
   *   本组件在 mount 时读 `loadDraft(persistKey)` 作为初始值。
   *   - 不传 → 不读草稿，初始空串
   */
  persistKey?: string;
  /**
   * §19 M5+ / v1.92+ Models-rescue：chat 头部模型选择器（位于发送按钮左侧）。
   *   - 不传 → 隐藏（向后兼容）
   *   - 传了 → 在 `input-buttons` 内「发送按钮」左边渲染一个紧凑 trigger：
   *     显示当前 active model 的 displayName；点击展开下拉菜单。
   *   - onRescueReplay：mid-run 救援流程（abort → setActive → replay）由 ModelSwitcher 内部驱动。
   */
  modelSwitcherSlot?: ReactNode;
  /**
   * 砚台左下角插槽（工作目录快捷印等）。
   *   - 不传 → 保持旧布局（hint + 按钮都在右下）
   *   - 传了 → 插槽固定在左下，hint + 按钮组留在右下
   */
  footerStartSlot?: ReactNode;
}

export function InputBox({
  placeholder,
  onSend,
  onInterrupt,
  busy,
  multiLine,
  persistKey,
  modelSwitcherSlot,
  footerStartSlot,
}: InputBoxProps): ReactNode {
  const inputId = useId();
  const textareaRef = useRef<HTMLTextAreaElement | null>(null);
  const helpRef = useRef<HTMLDivElement | null>(null);
  const fileInputRef = useRef<HTMLInputElement | null>(null);
  const [value, setValue] = useState<string>(() => (persistKey ? loadDraft(persistKey) : ''));
  const [attachments, setAttachments] = useState<readonly InputAttachment[]>([]);
  const [dragActive, setDragActive] = useState(false);
  // 快捷键说明面板：默认收起，避免提示文字常驻右下角挤压布局
  const [helpOpen, setHelpOpen] = useState(false);
  const len = value.length;
  // 自动聚焦：点「+ 新建」或切换会话后（key 变化触发 remount）让用户立即输入。
  // 不靠 HTML autofocus 属性：它只在页面首次加载时生效，remount 后不可靠。
  // 即使 busy=true 也聚焦：用户常一边等流式输出、一边排下一条问题（点 + 新建
  // → 在新会话里起草草稿），此时拿到焦点是符合直觉的。
  useEffect(() => {
    textareaRef.current?.focus();
  }, []);
  // 说明面板：点击面板外部自动收起（Esc 关闭在 handleKey 里处理）
  useEffect(() => {
    if (!helpOpen) return;
    function onPointerDown(ev: PointerEvent): void {
      const root = helpRef.current;
      if (root && ev.target instanceof Node && !root.contains(ev.target)) {
        setHelpOpen(false);
      }
    }
    document.addEventListener('pointerdown', onPointerDown);
    return () => document.removeEventListener('pointerdown', onPointerDown);
  }, [helpOpen]);
  // §P2-A：value 变化时持久化草稿。persistKey 缺失 → 不写盘（保持向后兼容）。
  // 不做节流：用户敲键盘是低频事件；再节流反而吞字符丢失。
  function persistIfNeeded(next: string): void {
    if (persistKey) saveDraft(persistKey, next);
  }
  const ratio = Math.min(1, len / MAX_LEN_SOFT);
  // 80% 进 vs >95% 进
  const ratioBucket = ratio >= 0.95 ? 'critical' : ratio >= 0.8 ? 'warn' : 'ok';
  function handleChange(e: ChangeEvent<HTMLTextAreaElement>) {
    const next = e.currentTarget.value;
    setValue(next);
    persistIfNeeded(next);
  }
  function clearLocal(): void {
    setValue('');
    setAttachments([]);
    if (persistKey) clearDraft(persistKey);
  }
  function addAttachments(next: readonly InputAttachment[]): void {
    if (next.length === 0) return;
    setAttachments((prev) => {
      const room = MAX_ATTACHMENTS - prev.length;
      if (room <= 0) return prev;
      return [...prev, ...next.slice(0, room)];
    });
  }
  function removeAttachment(id: string): void {
    setAttachments((prev) => prev.filter((a) => a.id !== id));
  }
  const canSend = value.trim().length > 0 || attachments.length > 0;
  function submit(mode?: SendMode): void {
    const trimmed = value.trim();
    if (!trimmed && attachments.length === 0) return;
    // 文本附件内联 / 图片载荷转换由上层（useShanhaiActions）负责；
    //   这里只把「用户实际输入的文本 + 附件」原样交出去，气泡回显才不会带上全文。
    if (mode) onSend(trimmed, mode, attachments);
    else onSend(trimmed, undefined, attachments);
    clearLocal();
  }
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // P1：运行中不再静默拒绝 —— 提交走主进程 'auto' 模式，自动入队。
    submit();
  }
  function handlePaste(e: ClipboardEvent<HTMLTextAreaElement>): void {
    const files = filesFromClipboardData(e.clipboardData);
    const text = e.clipboardData?.getData('text/plain') ?? '';
    const longText = text.length > PASTE_TEXT_ATTACH_THRESHOLD;
    if (files.length === 0 && !longText) return;
    // 图片 / 文本文件：统一走附件（异步读文件，不阻塞输入）。
    //   普通短文本不拦截默认行为 —— 让浏览器照常插入光标处，只额外挂上文件。
    if (files.length > 0) {
      void filesToAttachments(files)
        .then((list) => addAttachments(list))
        .catch(() => undefined);
      if (!longText) return;
      e.preventDefault();
      addAttachments([makePastedTextAttachment(text, attachments.length)]);
      return;
    }
    // 纯长文本：转成文本附件，避免 textarea 被几千字撑爆
    e.preventDefault();
    addAttachments([makePastedTextAttachment(text, attachments.length)]);
  }
  function handleDragOver(e: DragEvent<HTMLFormElement>): void {
    if (!hasDraggedFiles(e.dataTransfer)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
    setDragActive(true);
  }
  function handleDragLeave(e: DragEvent<HTMLFormElement>): void {
    // 只有真正离开 form 才收起高亮（子元素间移动会连续触发 enter/leave）
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setDragActive(false);
  }
  function handleDrop(e: DragEvent<HTMLFormElement>): void {
    const files = e.dataTransfer?.files ? Array.from(e.dataTransfer.files) : [];
    setDragActive(false);
    if (files.length === 0) return;
    e.preventDefault();
    void filesToAttachments(files)
      .then((list) => addAttachments(list))
      .catch(() => undefined);
  }
  function handleFilePick(e: ChangeEvent<HTMLInputElement>): void {
    const files = e.currentTarget.files ? Array.from(e.currentTarget.files) : [];
    // 允许重复选同一个文件
    e.currentTarget.value = '';
    if (files.length === 0) return;
    void filesToAttachments(files)
      .then((list) => addAttachments(list))
      .catch(() => undefined);
  }
  function handleKey(e: React.KeyboardEvent<HTMLTextAreaElement>) {
    // Esc 优先关闭说明面板，其次才是中断
    if (e.key === 'Escape' && helpOpen) {
      e.preventDefault();
      setHelpOpen(false);
      return;
    }
    // Esc：中断（仅当 busy）
    if (e.key === 'Escape' && busy) {
      e.preventDefault();
      onInterrupt();
      return;
    }
    if (!multiLine) return;
    // P2：Ctrl/Cmd+Enter = 插话（运行中生效；空闲时退化为普通发送）
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      submit('steer');
      return;
    }
    // Enter 直接发送（运行中 = 排队）；Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      submit();
    }
  }
  return (
    <form
      onSubmit={handleSubmit}
      className="input-box"
      data-busy={busy ? 'true' : 'false'}
      data-multiline={multiLine ? 'true' : 'false'}
      data-drag-active={dragActive ? 'true' : 'false'}
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
    >
      <div className="input-box-frame">
        <span className="input-box-corner input-box-corner-tl" aria-hidden="true" />
        <span className="input-box-corner input-box-corner-br" aria-hidden="true" />
        {attachments.length > 0 ? (
          <ul className="input-attachments" aria-label="待发送附件">
            {attachments.map((a) => (
              <li key={a.id} className="input-attachment" data-kind={a.kind}>
                {isImageAttachment(a) ? (
                  <img
                    className="input-attachment-thumb"
                    src={a.dataUrl}
                    alt={a.name}
                    title={`${a.name} · ${formatAttachmentBytes(a.size)}`}
                  />
                ) : (
                  <span className="input-attachment-icon" aria-hidden="true">
                    {a.kind === 'file' ? '件' : '文'}
                  </span>
                )}
                <span className="input-attachment-meta">
                  <span
                    className="input-attachment-name"
                    title={a.kind === 'file' && a.reason ? a.reason : a.name}
                  >
                    {a.name}
                  </span>
                  <span className="input-attachment-size">
                    {a.kind === 'text' ? `${a.size} 字` : formatAttachmentBytes(a.size)}
                    {a.kind === 'file' && a.status !== 'ready' ? ' · 未发送' : ''}
                  </span>
                </span>
                <button
                  type="button"
                  className="input-attachment-remove"
                  title="移除附件"
                  aria-label={`移除附件 ${a.name}`}
                  onClick={() => removeAttachment(a.id)}
                >
                  ×
                </button>
              </li>
            ))}
          </ul>
        ) : null}
        <textarea
          id={inputId}
          ref={textareaRef}
          name="input"
          placeholder={placeholder}
          rows={multiLine ? 3 : 1}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKey}
          onPaste={handlePaste}
          maxLength={MAX_LEN_SOFT * 2}
          spellCheck={false}
          autoComplete="off"
        />
        {dragActive ? (
          <div className="input-drop-hint" aria-hidden="true">
            <span className="input-drop-hint-mark">附</span>
            <span>松手添加图片 / 文本 / 文档附件</span>
          </div>
        ) : null}
        {/* 浮层：贴着 input-box-frame 右下角，比 textarea 在更高 z-index */}
        <div className="input-actions" data-has-start={footerStartSlot ? 'true' : 'false'}>
          {footerStartSlot ? <div className="input-actions-start">{footerStartSlot}</div> : null}
          <div className="input-actions-end">
            <div className="input-buttons">
              {/* 字符计数：平时不占位，仅接近上限（≥80%）时出现 */}
              {ratioBucket !== 'ok' ? (
                <span className="input-counter" data-state={ratioBucket} aria-live="polite">
                  {len}
                </span>
              ) : null}
              {/* 附件入口：图片 / 文本文件；与粘贴、拖拽等价 */}
              <input
                ref={fileInputRef}
                type="file"
                className="input-file-hidden"
                multiple
                accept="image/*,text/*,.md,.markdown,.json,.yaml,.yml,.toml,.csv,.tsv,.log,.ts,.tsx,.js,.jsx,.py,.go,.rs,.java,.c,.cpp,.h,.css,.html,.htm,.xml,.sh,.sql,.docx,.doc,.pdf,.xlsx,.xlsm,.xls,.pptx,.ppt,.epub,.zip,.txt"
                aria-hidden="true"
                tabIndex={-1}
                onChange={handleFilePick}
              />
              <button
                type="button"
                className="input-attach-trigger"
                title="添加图片 / 文本 / 文档附件（也可直接粘贴或拖拽文件）"
                aria-label="添加附件"
                onClick={() => fileInputRef.current?.click()}
              >
                <span className="input-attach-mark">附</span>
              </button>
              {/* §19 M5+ / v1.92+ Models-rescue：模型选择器（位于发送按钮左侧）—— 父组件
                  通过 modelSwitcherSlot 注入；只展示名字，下拉菜单由子组件自管。 */}
              {modelSwitcherSlot}
              {/* 快捷键说明：默认只占一个图标位，点击展开面板 */}
              <div className="input-help" ref={helpRef}>
                <button
                  type="button"
                  className="input-help-trigger"
                  aria-label="快捷键说明"
                  aria-haspopup="dialog"
                  aria-expanded={helpOpen}
                  title="快捷键说明"
                  onClick={() => setHelpOpen((v) => !v)}
                >
                  ?
                </button>
                {helpOpen ? (
                  <div className="input-help-popover" role="dialog" aria-label="快捷键说明">
                    <div className="input-help-row">
                      <kbd>Enter</kbd>
                      <span>{busy ? '排队发送' : '发送'}</span>
                    </div>
                    <div className="input-help-row">
                      <kbd>Shift + Enter</kbd>
                      <span>换行</span>
                    </div>
                    {multiLine ? (
                      <div className="input-help-row">
                        <kbd>Ctrl / ⌘ + Enter</kbd>
                        <span>插话，不打断当前任务（支持携带图片附件）</span>
                      </div>
                    ) : null}
                    <div className="input-help-row">
                      <kbd>粘贴 / 拖拽</kbd>
                      <span>
                        图片、文本文件；超过 {PASTE_TEXT_ATTACH_THRESHOLD} 字的文本自动转附件
                      </span>
                    </div>
                    <div className="input-help-row">
                      <kbd>Esc</kbd>
                      <span>中断当前任务</span>
                    </div>
                    {busy ? (
                      <p className="input-help-note">运行中发送会先排队，当前任务结束后自动发出</p>
                    ) : null}
                    {busy && multiLine && attachments.some(isImageAttachment) ? (
                      <p className="input-help-note">
                        运行中发图片请用 Ctrl+Enter 插话（直接进上下文）；普通发送会在任务结束后发出
                      </p>
                    ) : null}
                    {busy && !multiLine && attachments.some(isImageAttachment) ? (
                      <p className="input-help-note">运行中暂不能发送图片，请等当前任务结束</p>
                    ) : null}
                  </div>
                ) : null}
              </div>
              {/* P1：运行中同时提供「中断」+「排队发送」；不再把发送按钮换成中断 */}
              {busy ? (
                <button
                  type="button"
                  className="zh-stop"
                  onClick={onInterrupt}
                  title="中断当前任务（Esc）"
                  aria-label="中断当前任务"
                >
                  <span className="zh-stop-mark">止</span>
                  <span className="zh-stop-label">中断</span>
                </button>
              ) : null}
              <button
                type="submit"
                className="zh-seal-button"
                data-queued={busy ? 'true' : 'false'}
                disabled={!canSend}
                aria-label={busy ? '排队发送' : '发送'}
              >
                <span className="zh-seal-button-mark">{busy ? '候' : '御'}</span>
                <span className="zh-seal-button-label">{busy ? '排队' : '发送'}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </form>
  );
}

function hasDraggedFiles(data: DataTransfer | null): boolean {
  if (!data) return false;
  const types = Array.from(data.types ?? []);
  return types.includes('Files');
}

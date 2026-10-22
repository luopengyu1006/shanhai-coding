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
// ============================================================================

import type { SendMode } from '@shanhai/contracts';
import {
  type ChangeEvent,
  type FormEvent,
  type ReactNode,
  useEffect,
  useId,
  useRef,
  useState,
} from 'react';
import { clearDraft, loadDraft, saveDraft } from '../../lib/draft.ts';

const MAX_LEN_SOFT = 8000;

export interface InputBoxProps {
  placeholder: string;
  /**
   * 发送回调。
   *   - 普通 Enter / 点击：mode 省略（等价 'auto'）—— 空闲直接发、运行中自动排队
   *   - Ctrl/Cmd+Enter（运行中）：mode='steer' —— 插话进当前 run，不打断
   */
  onSend(text: string, mode?: SendMode): void;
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
  const [value, setValue] = useState<string>(() => (persistKey ? loadDraft(persistKey) : ''));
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
    if (persistKey) clearDraft(persistKey);
  }
  function handleSubmit(e: FormEvent<HTMLFormElement>) {
    e.preventDefault();
    // P1：运行中不再静默拒绝 —— 提交走主进程 'auto' 模式，自动入队。
    const trimmed = value.trim();
    if (!trimmed) return;
    onSend(trimmed);
    clearLocal();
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
      const trimmed = value.trim();
      if (!trimmed) return;
      onSend(trimmed, 'steer');
      clearLocal();
      return;
    }
    // Enter 直接发送（运行中 = 排队）；Shift+Enter 换行
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      const trimmed = value.trim();
      if (!trimmed) return;
      onSend(trimmed);
      clearLocal();
    }
  }
  return (
    <form
      onSubmit={handleSubmit}
      className="input-box"
      data-busy={busy ? 'true' : 'false'}
      data-multiline={multiLine ? 'true' : 'false'}
    >
      <div className="input-box-frame">
        <span className="input-box-corner input-box-corner-tl" aria-hidden="true" />
        <span className="input-box-corner input-box-corner-br" aria-hidden="true" />
        <textarea
          id={inputId}
          ref={textareaRef}
          name="input"
          placeholder={placeholder}
          rows={multiLine ? 3 : 1}
          value={value}
          onChange={handleChange}
          onKeyDown={handleKey}
          maxLength={MAX_LEN_SOFT * 2}
          spellCheck={false}
          autoComplete="off"
        />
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
                        <span>插话，不打断当前任务</span>
                      </div>
                    ) : null}
                    <div className="input-help-row">
                      <kbd>Esc</kbd>
                      <span>中断当前任务</span>
                    </div>
                    {busy ? (
                      <p className="input-help-note">运行中发送会先排队，当前任务结束后自动发出</p>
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
                disabled={value.trim().length === 0}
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

/**
 * ADR-0094：终端输出清洗 —— PTY/子进程输出流进模型上下文（terminal_read /
 *   「让 Agent 看这一屏」快照）前剥离 ANSI 转义序列。
 *
 * 设计约束：
 *   - 通用文本工具，不依赖任何运行时（contracts 纯函数层）；
 *   - 面板（renderer）与终端服务（tools-builtin）共用同一份实现，
 *     避免「服务清洗规则与面板清洗规则漂移」；
 *   - 只做剥离，不做重排：光标移动 / 清屏序列移除后可能留下少量空白，
 *     但终端流是追加型日志，重排语义（重绘 TUI）对模型上下文没有增益。
 */

/** CSI / OSC / ANSI 私有序列 + 单独的 C0 控制字符（保留 \n / \t）。 */
const ANSI_PATTERN =
  // biome-ignore lint/suspicious/noControlCharactersInRegex: 匹配/剥离终端控制序列（ESC/BEL/C0）正是本正则的用途，stripAnsi 的全部价值在此
  /\u001B\[[0-9;?< =>]*[ -/]*[@-~]|\u001B\][^\u0007\u001B]*(?:\u0007|\u001B\\)|\u001B[@-_]|[^\n\t\u0020-\u007E\u00A0-\uFFFF]/g;

/**
 * 剥离 ANSI 转义序列与控制字符。
 *   \r（回车，PTY 里大量出现）→ 丢弃；\r\n → \n；其余 C0 控制字符一并剥离。
 *   连续 3+ 个空行压成 1 个（清屏序列残留），避免快照被空行撑爆。
 */
export function stripAnsi(input: string): string {
  const cleaned = input
    .replace(ANSI_PATTERN, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n');
  return cleaned;
}

/**
 * 「让 Agent 看这一屏」终端快照：取清洗后文本的尾部 maxChars 字符，
 *   并把开头对齐到行首（半行开头会误导模型；从预算起点往前扩到上一个 \n 之后，
 *   超预算的代价可接受 —— 快照本就是尾部语义）。末尾换行剥掉。
 */
export function terminalSnapshotTail(input: string, maxChars = 6000): string {
  const cleaned = stripAnsi(input);
  if (cleaned.length <= maxChars) return cleaned.replace(/[\r\n]+$/, '');
  let start = Math.max(0, cleaned.length - maxChars);
  if (start > 0) {
    const nl = cleaned.lastIndexOf('\n', start - 1);
    start = nl + 1;
  }
  return cleaned.slice(start).replace(/[\r\n]+$/, '');
}

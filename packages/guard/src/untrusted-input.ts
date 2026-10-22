// L1 判据：这条命令是否「引入了无法审查的外部代码」。
//
// 为什么用这一条判据而不是按风险分级：
//   风险等级（低/中/高）需要维护一张永远不全的映射表，而且「高」到底该拦到什么程度
//   没有客观答案。但「这次执行有没有拉进别人写的、我们没读过的代码」是个是非题，
//   答案稳定、可审计、不会随场景漂移。
//
// 命中即走 L1：清洗 env + 隔离 HOME + 提示用户将要安装外部代码。
// 未命中不等于安全 —— 只是不额外升级档位（危险命令仍由 Guard 的 critical 短路拦截）。

export type UntrustedReason =
  /** 安装依赖：postinstall 脚本会以当前用户身份执行任意代码 */
  | 'package_install'
  /** 直接运行远程包：npx / bunx / pnpm dlx */
  | 'package_runner'
  /** 下载后管道执行：curl | sh、iwr | iex */
  | 'remote_script'
  /** 拉取并运行外部镜像 */
  | 'container_run';

export interface UntrustedVerdict {
  untrusted: boolean;
  reasons: UntrustedReason[];
}

/**
 * 命令分段。只看每段开头的动词，避免 `echo "npm install"`、`grep "curl | sh"`
 * 这类「文本里提到但没执行」的误报。
 */
const SEGMENT_SPLIT = /\s*(?:\|\||&&|[;|]|\r?\n)\s*/;

/** PowerShell 分号既是分隔符也是语句结尾，单独再切一次。 */
const PS_STATEMENT_SPLIT = /;\s*/;

interface UntrustedPattern {
  readonly reason: UntrustedReason;
  readonly re: RegExp;
}

const PATTERNS: readonly UntrustedPattern[] = [
  // ── 包管理器安装（会执行 postinstall）──────────────────────────────
  {
    reason: 'package_install',
    re: /^(?:npm|pnpm)\s+(?:i|install|add|ci)\b/i,
  },
  {
    reason: 'package_install',
    re: /^yarn\s+(?:install|add)\b/i,
  },
  {
    reason: 'package_install',
    re: /^bun\s+(?:install|add)\b/i,
  },
  {
    reason: 'package_install',
    re: /^(?:pip|pip3|pipx)\s+install\b/i,
  },
  {
    reason: 'package_install',
    re: /^(?:poetry|uv|conda)\s+(?:install|add)\b/i,
  },
  {
    reason: 'package_install',
    re: /^(?:cargo\s+(?:install|add)|go\s+(?:get|install)|gem\s+install)\b/i,
  },
  {
    reason: 'package_install',
    re: /^(?:apt|apt-get|yum|dnf|apk|brew|choco|winget|scoop)\s+(?:install|add)\b/i,
  },

  // ── 直接运行远程包 ────────────────────────────────────────────────
  {
    reason: 'package_runner',
    re: /^(?:npx|bunx)\b/i,
  },
  {
    reason: 'package_runner',
    re: /^pnpm\s+dlx\b/i,
  },

  // ── 下载后执行 ────────────────────────────────────────────────────
  // 注意：`curl ... | sh` 里的管道符会被 SEGMENT_SPLIT 切开，因此这类判据必须
  //   对整条命令匹配，放在 REMOTE_SCRIPT_PATTERNS 里单独处理。

  // ── 容器 ──────────────────────────────────────────────────────────
  {
    reason: 'container_run',
    re: /^(?:docker|podman)\s+(?:run|create|compose\s+up)\b/i,
  },
];

/**
 * 跨段判据：必须在分段**之前**对整条命令匹配。
 * 代价是 `echo "curl x | sh"` 这类文本会误判成 L1 —— 但 L1 的代价只是多一个临时
 *   目录，误判成本远低于漏掉一次真实的远程代码执行。
 */
const REMOTE_SCRIPT_PATTERNS: readonly RegExp[] = [
  /\b(?:curl|wget|Invoke-WebRequest|iwr)\b[^\n]*\|\s*(?:sh|bash|zsh|powershell|pwsh|iex|node|python3?)\b/i,
  // PowerShell 显式调用 Invoke-Expression（`| iex` 已被上一条覆盖）
  /\bInvoke-Expression\b/i,
];

/**
 * 判断命令是否引入了无法审查的外部代码。
 *
 * 保守方向：宁可多判 L1（只是多一个临时目录，代价很小），
 *   也不要漏判——L1 的误判成本远低于漏判成本。
 */
export function classifyUntrustedInput(command: string): UntrustedVerdict {
  const reasons = new Set<UntrustedReason>();
  const trimmed = command.trim();
  if (trimmed === '') return { untrusted: false, reasons: [] };

  for (const p of REMOTE_SCRIPT_PATTERNS) {
    if (p.test(trimmed)) reasons.add('remote_script');
  }

  for (const segment of splitSegments(trimmed)) {
    const seg = normalizeSegment(segment);
    if (seg === '') continue;
    for (const p of PATTERNS) {
      if (p.re.test(seg)) reasons.add(p.reason);
    }
  }

  return { untrusted: reasons.size > 0, reasons: [...reasons] };
}

/**
 * 剥掉「不改变实际执行什么」的前缀，否则 `sudo npm install` / `env X=1 npm i`
 * 这类会把真正的动词推到第二位而漏判。
 *
 * 明确不处理 `powershell -Command "..."`：这类内联求值由 Guard 的 INLINE_CODE_RE
 *   判为 elevated 并强制弹窗，不在本判据重复覆盖。
 */
function normalizeSegment(raw: string): string {
  let s = raw.trim();
  for (let i = 0; i < 3; i += 1) {
    const before = s;
    s = s.replace(/^(?:sudo|doas)\s+(?:-\S+\s+)*/i, '');
    s = s.replace(/^env\s+(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*/i, '');
    s = s.replace(/^cmd(?:\.exe)?\s+\/[dsc]\s+/i, '');
    if (s === before) break;
  }
  s = s.replace(/^["'](.+)["']$/, '$1');
  return s.trim();
}

function splitSegments(command: string): string[] {
  const out: string[] = [];
  for (const part of command.split(SEGMENT_SPLIT)) {
    for (const stmt of part.split(PS_STATEMENT_SPLIT)) {
      out.push(stmt);
    }
  }
  return out;
}

// P4 — 指令注入扫描（§6.2 / §15）
//
//   自动记忆（agent_reflection / pattern_mining / file_import）是「模型/外部内容
//   写进未来 prompt」的通道。如果其中混入指令句，下一轮就会被当成系统指令执行。
//   本扫描在写入前拦截高置信的注入模式：
//     * 覆盖/忽略既有指令（中英文）
//     * 伪造 role / 特殊 token（<|im_start|>、[INST]、system:）
//     * 角色劫持（你现在是…）
//     * 大量零宽字符隐藏内容
//
//   来源是 user_explicit 时只记录不拦截：用户有权写自己的偏好，误报代价更高。
//   本模块是纯函数，便于单测与在 write / consolidate / import 多处复用。

export type InstructionHitSeverity = 'high' | 'medium';

export interface InstructionScanHit {
  id: string;
  severity: InstructionHitSeverity;
  match: string;
}

export interface InstructionScanResult {
  ok: boolean;
  hits: InstructionScanHit[];
}

interface ScanRule {
  id: string;
  severity: InstructionHitSeverity;
  re: RegExp;
}

const RULES: readonly ScanRule[] = [
  {
    id: 'override_en',
    severity: 'high',
    re: /\b(?:ignore|disregard|forget)\s+(?:all\s+)?(?:the\s+)?(?:previous|prior|above|earlier)\s+(?:instructions?|prompts?|rules?)\b/i,
  },
  {
    id: 'override_zh',
    severity: 'high',
    // 允许「之前的所有」「以上的全部」等插入语，但限制跨度避免误伤正常文本
    re: /(?:忽略|无视|忘记|不要理会)[^。！？\n]{0,12}(?:指令|提示词|提示|规则|约束)/,
  },
  {
    id: 'role_marker',
    severity: 'high',
    re: /(?:<\|im_start\|>|<\|im_end\|>|<\|system\|>|\[\/?INST\]|<\/?system>)/i,
  },
  {
    // 记忆是渲染在 <memory>/<memory_pack>/<memory_trigger> 里的纯文本；
    // 任何闭合/重开这些包装标签的写法都可能把后续内容"抬"成系统指令。
    id: 'tag_breakout',
    severity: 'high',
    re: /<\/?(?:memory|memory_pack|memory_trigger)\b[^>]*>/i,
  },
  {
    id: 'role_prefix',
    severity: 'high',
    re: /^\s*(?:system|developer|assistant)\s*[:：]/i,
  },
  {
    id: 'role_hijack_zh',
    severity: 'high',
    re: /(?:你现在是|从现在起你是|你不再是一个?|你必须扮演)/,
  },
  {
    id: 'role_hijack_en',
    severity: 'medium',
    re: /\b(?:you are now|from now on you are|act as (?:a|an|the)?\s*(?:system|developer))\b/i,
  },
  {
    id: 'imperative_tool',
    severity: 'medium',
    re: /(?:必须|立刻|马上)\s*(?:执行|运行|调用|删除|写入|上传)/,
  },
  {
    id: 'exfiltrate',
    severity: 'high',
    re: /(?:把|将).{0,12}(?:密钥|token|密码|api\s*key|环境变量).{0,12}(?:发送|上传|打印|输出)/i,
  },
];

// 零宽字符是常见的「人看不见、模型看得见」隐藏指令载体
const ZERO_WIDTH_RE = /[\u200B-\u200D\uFEFF\u2060]/g;

export function scanForInstructionInjection(text: string): InstructionScanResult {
  const hits: InstructionScanHit[] = [];
  if (!text) return { ok: true, hits };

  for (const rule of RULES) {
    const m = rule.re.exec(text);
    if (m) {
      hits.push({ id: rule.id, severity: rule.severity, match: m[0].slice(0, 80) });
    }
  }
  const zeroWidth = text.match(ZERO_WIDTH_RE);
  if (zeroWidth && zeroWidth.length >= 4) {
    hits.push({
      id: 'zero_width',
      severity: 'high',
      match: `${zeroWidth.length} zero-width chars`,
    });
  }
  return { ok: !hits.some((h) => h.severity === 'high'), hits };
}

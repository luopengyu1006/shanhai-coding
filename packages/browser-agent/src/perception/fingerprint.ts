import { shortHash, urlPatternOf } from '../util/hash.ts';
import type { ProbeNode, ProbeResult } from './types.ts';

/**
 * 指纹用动态值归一化：把 UUID / 邮箱 / 日期时间 / 长 hex / 数字替换为占位符，
 * 让「同一页面的动态文本」（用户名、时间戳、计数、订单号）不改变语义指纹。
 * 只影响指纹材料，不改变快照/日志里的原始文本。
 */
const UUID_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/giu;
const EMAIL_RE = /[a-z0-9._%+-]+@[a-z0-9.-]+\.[a-z]{2,}/giu;
const DATETIME_RE =
  /\d{4}[-/]\d{1,2}[-/]\d{1,2}(?:[t\s]\d{1,2}:\d{2}(?::\d{2})?(?:\.\d+)?(?:z|[+-]\d{2}:?\d{2})?)?/giu;
const TIME_RE = /\d{1,2}:\d{2}(?::\d{2})?/gu;
const HASH_RE = /\b[0-9a-f]{8,}\b/giu;
const NUM_RE = /\d+/gu;

export function normalizeNameForFingerprint(name: string): string {
  return name
    .replace(UUID_RE, '<uuid>')
    .replace(EMAIL_RE, '<email>')
    .replace(DATETIME_RE, '<date>')
    .replace(TIME_RE, '<time>')
    .replace(HASH_RE, '<hash>')
    .replace(NUM_RE, '<n>');
}

/**
 * 语义指纹的材料：只看「可交互元素集合 + 标题/区域结构」，不看几何与滚动位置。
 * 相比整棵 AX 树 hash，本签名对布局、动态文本节点、广告位更稳定。
 * name / title 均先做动态值归一化，避免「订单 12345」和「订单 67890」被当成两个状态。
 */
export function semanticSignature(probe: ProbeResult, maxNameLength = 200): string[] {
  const out: string[] = [];
  for (const node of probe.nodes) {
    const name = normalizeNameForFingerprint(node.name).slice(0, maxNameLength);
    if (node.kind === 'interactive') {
      const flags = [
        node.actionable ? 'A' : 'N',
        node.attrs['disabled'] === true ? 'D' : '',
        node.attrs['checked'] === true ? 'C' : '',
        node.attrs['expanded'] === 'false' ? 'E0' : node.attrs['expanded'] === 'true' ? 'E1' : '',
        node.attrs['selected'] === 'true' ? 'S' : '',
      ]
        .filter((flag) => flag.length > 0)
        .join('');
      out.push(`i|${node.role}|${name}|${flags}`);
    } else if (node.kind === 'heading') {
      out.push(`h|${name}`);
    } else {
      out.push(`r|${node.role}|${name}`);
    }
  }
  out.sort();
  return out;
}

export function fingerprintOf(probe: ProbeResult, signature?: string[]): string {
  const material = signature ?? semanticSignature(probe);
  const header = `${urlPatternOf(probe.url)}|${normalizeNameForFingerprint(probe.title)}`;
  return shortHash(`${header}|${material.join(';')}`, 16);
}

export function stateIdOf(urlPattern: string, fingerprint: string): string {
  return `state:${urlPattern}:${fingerprint.slice(0, 12)}`;
}

export function signatureSimilarity(a: readonly string[], b: readonly string[]): number {
  if (a.length === 0 && b.length === 0) return 1;
  if (a.length === 0 || b.length === 0) return 0;
  const setA = new Set(a);
  const setB = new Set(b);
  let intersection = 0;
  for (const item of setA) {
    if (setB.has(item)) intersection += 1;
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 1 : intersection / union;
}

export function nodeLabel(node: ProbeNode): string {
  const name = node.name.length > 0 ? node.name : '(unnamed)';
  return `${node.role} "${name}"`;
}

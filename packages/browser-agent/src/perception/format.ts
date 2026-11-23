import { truncate } from '../util/hash.ts';
import type { ProbeNode, ProbeResult, SettleResult } from './types.ts';

export interface FormatOptions {
  maxNodes?: number;
  maxNameLength?: number;
  includeFrames?: boolean;
}

export interface FormattedSnapshot {
  text: string;
  refs: Map<string, ProbeNode>;
  outputNodes: ProbeNode[];
}

const KIND_ORDER: Record<ProbeNode['kind'], number> = { region: 0, heading: 1, interactive: 2 };

function sortForOutput(nodes: readonly ProbeNode[]): ProbeNode[] {
  return [...nodes].sort((a, b) => {
    const kindDelta = KIND_ORDER[a.kind] - KIND_ORDER[b.kind];
    if (kindDelta !== 0) return kindDelta;
    if (Math.abs(a.bbox.y - b.bbox.y) > 1) return a.bbox.y - b.bbox.y;
    if (Math.abs(a.bbox.x - b.bbox.x) > 1) return a.bbox.x - b.bbox.x;
    return a.id - b.id;
  });
}

export function describeNode(node: ProbeNode, maxNameLength = 200, ref?: string): string {
  const name = truncate(node.name.length > 0 ? node.name : '(unnamed)', maxNameLength);
  const parts = [`${node.role} "${name}"`];
  if (ref !== undefined) parts.push(`[${ref}]`);
  parts.push(`@(${node.bbox.x},${node.bbox.y} ${node.bbox.width}x${node.bbox.height})`);

  if (node.kind === 'interactive') {
    if (node.actionable) {
      parts.push('ACTIONABLE');
    } else {
      const detail =
        node.reason === 'covered' && node.coveredBy !== null
          ? `covered-by ${node.coveredBy}`
          : (node.reason ?? 'unknown');
      parts.push(`NOT_ACTIONABLE(${detail})`);
    }
    if (node.viewport === 'partial') parts.push('partially-visible');
    // 2026-11-21（outside-viewport 高频报错复盘）：把「点了会发生什么」写进快照，
    //   模型就不用靠撞错来发现「其实会自动滚动」。
    if (!node.actionable && node.reason === 'outside-viewport') {
      parts.push('click-auto-scrolls');
    }
    if (!node.actionable && node.reason === 'covered') {
      parts.push('click-via-dom-fallback');
    }
  }

  const flags: string[] = [];
  if (node.attrs['disabled'] === true || node.attrs['aria-disabled'] === 'true')
    flags.push('disabled');
  if (node.attrs['readonly'] === true) flags.push('readonly');
  if (node.attrs['required'] === true) flags.push('required');
  if (node.attrs['multiple'] === true) flags.push('multiple');
  if (node.attrs['checked'] === true) flags.push('checked');
  if (node.attrs['checked'] === false) flags.push('unchecked');
  if (typeof node.attrs['expanded'] === 'string') flags.push(`expanded=${node.attrs['expanded']}`);
  if (node.attrs['selected'] === 'true') flags.push('selected');
  if (typeof node.attrs['pressed'] === 'string') flags.push(`pressed=${node.attrs['pressed']}`);
  if (node.attrs['secret'] === true) {
    flags.push('secret');
  } else if (node.attrs['hasValue'] === true) {
    const length = typeof node.attrs['valueLength'] === 'number' ? node.attrs['valueLength'] : 0;
    flags.push(`value=${length}chars`);
  }
  if (typeof node.attrs['inputType'] === 'string' && node.attrs['inputType'] !== 'text') {
    flags.push(`type=${node.attrs['inputType']}`);
  }
  if (flags.length > 0) parts.push(flags.join(' '));
  return parts.join(' ');
}

export function formatSnapshot(probe: ProbeResult, options: FormatOptions = {}): FormattedSnapshot {
  const maxNodes = options.maxNodes ?? 200;
  const maxNameLength = options.maxNameLength ?? 200;
  const sorted = sortForOutput(probe.nodes);
  const outputNodes = sorted.slice(0, maxNodes);
  const refs = new Map<string, ProbeNode>();
  const lines: string[] = [];

  outputNodes.forEach((node, index) => {
    const ref = `e${index + 1}`;
    refs.set(ref, node);
    lines.push(describeNode(node, maxNameLength, ref));
  });

  if (options.includeFrames !== false && probe.frames.length > 0) {
    for (const frame of probe.frames) {
      const name = frame.name.length > 0 ? ` "${truncate(frame.name, 80)}"` : '';
      lines.push(
        `frame${name} ${frame.src.length > 0 ? frame.src : '(srcdoc)'} @(${frame.bbox.x},${frame.bbox.y} ${frame.bbox.width}x${frame.bbox.height})`,
      );
    }
  }

  if (sorted.length > maxNodes) {
    lines.push(`... ${sorted.length - maxNodes} more nodes truncated`);
  }

  return { text: lines.join('\n'), refs, outputNodes };
}

function diffKey(node: ProbeNode): string {
  return [
    node.kind,
    node.role,
    node.name,
    node.actionable ? 'A' : 'N',
    node.reason ?? '',
    node.coveredBy ?? '',
    node.viewport,
    JSON.stringify(node.attrs),
  ].join('|');
}

export interface DiffResult {
  text: string;
  refs: Map<string, ProbeNode>;
  added: number;
  removed: number;
  modified: number;
  unchanged: number;
}

export function formatDiff(
  previousNodes: readonly ProbeNode[] | null,
  probe: ProbeResult,
  settle: SettleResult | null,
  options: FormatOptions = {},
): DiffResult {
  const maxNodes = options.maxNodes ?? 200;
  const maxNameLength = options.maxNameLength ?? 200;
  const current = sortForOutput(probe.nodes).slice(0, maxNodes);
  const refs = new Map<string, ProbeNode>();
  current.forEach((node, index) => {
    refs.set(`e${index + 1}`, node);
  });

  if (previousNodes === null) {
    const formatted = formatSnapshot(probe, options);
    return {
      text: formatted.text,
      refs: formatted.refs,
      added: probe.nodes.length,
      removed: 0,
      modified: 0,
      unchanged: 0,
    };
  }

  const previousById = new Map<number, ProbeNode>();
  for (const node of previousNodes) previousById.set(node.id, node);

  const lines: string[] = [];
  let added = 0;
  let removed = 0;
  let modified = 0;
  let unchanged = 0;

  current.forEach((node, index) => {
    const ref = `e${index + 1}`;
    const before = previousById.get(node.id);
    if (before === undefined) {
      added += 1;
      lines.push(`+ ${describeNode(node, maxNameLength, ref)}`);
      return;
    }
    if (diffKey(before) !== diffKey(node)) {
      modified += 1;
      lines.push(`~ ${describeNode(node, maxNameLength, ref)}`);
      return;
    }
    unchanged += 1;
  });

  const currentIds = new Set(current.map((node) => node.id));
  for (const node of previousNodes) {
    if (currentIds.has(node.id)) continue;
    removed += 1;
    lines.push(`- ${describeNode(node, maxNameLength)} (removed)`);
  }

  const settleNote =
    settle === null ? '' : ` | settled=${settle.settled ? 'yes' : 'max-wait'} ${settle.elapsed}ms`;
  const header = `Δ +${added} -${removed} ~${modified} =${unchanged}${settleNote}`;

  if (lines.length === 0) {
    return { text: `${header}\n(no semantic change)`, refs, added, removed, modified, unchanged };
  }
  if (lines.length > maxNodes) {
    lines.length = maxNodes;
    lines.push(`... ${added + removed + modified - maxNodes} more changes truncated`);
  }
  return { text: `${header}\n${lines.join('\n')}`, refs, added, removed, modified, unchanged };
}

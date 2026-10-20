export interface ToolUsageRecord {
  toolName: string;
  calls: number;
  outputTokens: number;
  externalizedCalls: number;
  externalizedTokens: number;
}

export interface ArtifactMetricsSnapshot {
  calls: number;
  outputTokens: number;
  externalizedCalls: number;
  externalizedTokens: number;
  inlineTokens: number;
  readBackTokens: number;
  statCalls: number;
  findCalls: number;
  sectionReads: number;
  staleHits: number;
  digestMismatches: number;
  readBackRatio: number;
  contextSavedTokens: number;
  byTool: ToolUsageRecord[];
}

interface MutableToolUsage {
  toolName: string;
  calls: number;
  outputTokens: number;
  externalizedCalls: number;
  externalizedTokens: number;
}

export class ArtifactMetrics {
  private calls = 0;
  private outputTokens = 0;
  private externalizedCalls = 0;
  private externalizedTokens = 0;
  private readBackTokens = 0;
  private statCalls = 0;
  private findCalls = 0;
  private sectionReads = 0;
  private staleHits = 0;
  private digestMismatches = 0;
  private readonly tools = new Map<string, MutableToolUsage>();

  recordOutput(toolName: string, tokens: number, externalized: boolean): void {
    this.calls += 1;
    this.outputTokens += tokens;
    if (externalized) {
      this.externalizedCalls += 1;
      this.externalizedTokens += tokens;
    }
    const row = this.toolRow(toolName);
    row.calls += 1;
    row.outputTokens += tokens;
    if (externalized) {
      row.externalizedCalls += 1;
      row.externalizedTokens += tokens;
    }
  }

  recordReadBack(tokens: number): void {
    this.readBackTokens += tokens;
  }

  recordStat(): void {
    this.statCalls += 1;
  }

  recordFind(): void {
    this.findCalls += 1;
  }

  recordSectionRead(): void {
    this.sectionReads += 1;
  }

  recordStale(): void {
    this.staleHits += 1;
  }

  recordDigestMismatch(): void {
    this.digestMismatches += 1;
  }

  snapshot(): ArtifactMetricsSnapshot {
    const readBackRatio =
      this.externalizedTokens > 0 ? this.readBackTokens / this.externalizedTokens : 0;
    return {
      calls: this.calls,
      outputTokens: this.outputTokens,
      externalizedCalls: this.externalizedCalls,
      externalizedTokens: this.externalizedTokens,
      inlineTokens: Math.max(0, this.outputTokens - this.externalizedTokens),
      readBackTokens: this.readBackTokens,
      statCalls: this.statCalls,
      findCalls: this.findCalls,
      sectionReads: this.sectionReads,
      staleHits: this.staleHits,
      digestMismatches: this.digestMismatches,
      readBackRatio,
      contextSavedTokens: Math.max(0, this.externalizedTokens - this.readBackTokens),
      byTool: [...this.tools.values()]
        .map((t) => ({ ...t }))
        .sort((a, b) => b.outputTokens - a.outputTokens),
    };
  }

  reset(): void {
    this.calls = 0;
    this.outputTokens = 0;
    this.externalizedCalls = 0;
    this.externalizedTokens = 0;
    this.readBackTokens = 0;
    this.statCalls = 0;
    this.findCalls = 0;
    this.sectionReads = 0;
    this.staleHits = 0;
    this.digestMismatches = 0;
    this.tools.clear();
  }

  private toolRow(toolName: string): MutableToolUsage {
    let row = this.tools.get(toolName);
    if (!row) {
      row = {
        toolName,
        calls: 0,
        outputTokens: 0,
        externalizedCalls: 0,
        externalizedTokens: 0,
      };
      this.tools.set(toolName, row);
    }
    return row;
  }
}

export function renderMetrics(s: ArtifactMetricsSnapshot): string {
  const head = [
    `calls=${s.calls}`,
    `out=${s.outputTokens}`,
    `ext=${s.externalizedCalls}`,
    `extTok=${s.externalizedTokens}`,
    `readBack=${s.readBackTokens}`,
    `saved=${s.contextSavedTokens}`,
    `ratio=${s.readBackRatio.toFixed(2)}`,
    `stale=${s.staleHits}`,
    `digestMismatch=${s.digestMismatches}`,
  ].join(' ');
  if (s.byTool.length === 0) return head;
  const rows = s.byTool.map(
    (t) => `${t.toolName}|n=${t.calls}|out=${t.outputTokens}|ext=${t.externalizedCalls}`,
  );
  return [head, ...rows].join('\n');
}

import type {
  AgentStage,
  CapabilityRequirement,
  LlmToolSchema,
  PermissionTier,
  TokenCount,
  Tool,
  ToolManifest,
} from '@shanhai/contracts';
import { estimateToolsTokens } from '@shanhai/contracts';

export interface SelectCriteria {
  stage: AgentStage;
  compoundStages?: AgentStage[];
  permissions: PermissionTier[];
  enabledCapabilities: string[];
  intent?: string;
  maxSchemaTokens: TokenCount;
  sessionAllowlist?: string[];
  yolo: boolean;
}

export interface SelectionResult {
  tools: Tool[];
  schemas: LlmToolSchema[];
  dropped: string[];
  tokens: TokenCount;
}

export const CORE_TOOL_NAMES = [
  'read_file',
  'write_file',
  'search_replace',
  'grep',
  'glob',
  'run_command',
  'todo_write',
  'subagent',
] as const;

export const INTENT_TOOL_MAP: Record<string, readonly string[]> = {
  explore_code: [
    'retrieval_search',
    'codeintel_symbols',
    'codeintel_definition',
    'list_dir',
    'artifact_read',
    'artifact_list',
  ],
  edit_code: ['search_replace', 'write_file', 'apply_patch', 'codeintel_symbols'],
  run_verify: ['run_command', 'test_analyze', 'project_verify'],
  git_ops: [
    'git_status',
    'git_diff',
    'git_log',
    'git_blame',
    'git_show',
    'git_commit',
    'git_branch',
  ],
  memory_ops: [
    'memory_recall',
    'memory_write',
    'memory_list',
    'scratchpad_write',
    'scratchpad_clear',
  ],
};

export class ToolRegistry {
  private readonly tools = new Map<string, Tool>();

  register(tool: Tool, opts: { replace?: boolean } = {}): void {
    if (!opts.replace && this.tools.has(tool.manifest.name)) {
      throw new Error(`tool already registered: ${tool.manifest.name}`);
    }
    this.tools.set(tool.manifest.name, tool);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  get(name: string): Tool | undefined {
    return this.tools.get(name);
  }

  all(): Tool[] {
    return [...this.tools.values()];
  }

  refreshSchemas(): void {}

  select(criteria: SelectCriteria): SelectionResult {
    const allowedTiers = new Set(criteria.permissions);
    const enabledCaps = new Set(criteria.enabledCapabilities);

    const base = this.all().filter((t) => {
      if (!t.manifest.enabled) return false;
      if (!allowedTiers.has(t.manifest.permission)) return false;
      if (!this.requirementsSatisfied(t.manifest.requires, enabledCaps)) return false;
      return true;
    });

    const forced = base.filter((t) =>
      (CORE_TOOL_NAMES as readonly string[]).includes(t.manifest.name),
    );

    const stages = new Set<AgentStage>([criteria.stage, ...(criteria.compoundStages ?? [])]);
    const stageSet = base.filter((t) => t.manifest.stages.some((s) => stages.has(s)));

    const allow = new Set<string>(criteria.sessionAllowlist ?? []);
    const intentAdd = (criteria.intent && INTENT_TOOL_MAP[criteria.intent]) ?? [];
    for (const name of intentAdd) allow.add(name);
    for (const t of base) if (allow.has(t.manifest.name)) allow.add(t.manifest.name);

    const candidate = [
      ...new Map(
        [
          ...forced,
          ...stageSet,
          ...[...allow].map((n) => this.tools.get(n)).filter((t): t is Tool => t != null),
        ].map((t) => [t.manifest.name, t]),
      ).values(),
    ];

    let selected = candidate;
    let tokens = estimateToolsTokens(toselectedSchemas(selected));
    const dropped: string[] = [];

    if (tokens > criteria.maxSchemaTokens) {
      const protectedNames = new Set<string>(forced.map((t) => t.manifest.name));
      const ranked = candidate
        .filter((t) => !protectedNames.has(t.manifest.name))
        .map((t) => ({ tool: t, score: scoreIntent(t.manifest, criteria.intent, criteria.stage) }))
        .sort((a, b) => a.score - b.score);
      while (tokens > criteria.maxSchemaTokens && ranked.length > 0) {
        const removed = ranked.shift();
        if (!removed) break;
        dropped.push(removed.tool.manifest.name);
        selected = selected.filter((s) => s.manifest.name !== removed.tool.manifest.name);
        tokens = estimateToolsTokens(toselectedSchemas(selected));
      }
    }

    return {
      tools: selected,
      schemas: toselectedSchemas(selected),
      dropped,
      tokens,
    };
  }

  private requirementsSatisfied(
    reqs: readonly CapabilityRequirement[],
    enabled: Set<string>,
  ): boolean {
    for (const r of reqs) {
      if (r.kind === 'binary' || r.kind === 'feature') {
        if (!enabled.has(r.name)) return false;
      }
    }
    return true;
  }
}

function toselectedSchemas(tools: Tool[]): LlmToolSchema[] {
  return tools.map((t) => ({
    name: t.manifest.name,
    description: t.manifest.description,
    parameters: t.manifest.inputSchema,
  }));
}

function scoreIntent(
  manifest: ToolManifest,
  intent: string | undefined,
  stage: AgentStage,
): number {
  let score = 0;
  if (intent && INTENT_TOOL_MAP[intent]) {
    if ((INTENT_TOOL_MAP[intent] as readonly string[]).includes(manifest.name)) score += 10;
  }
  if (manifest.stages.includes(stage)) score += 5;
  for (const tag of manifest.tags) {
    if (tag === intent) score += 3;
  }
  return score;
}

export function makeDefaultCriteria(opts: Partial<SelectCriteria> = {}): SelectCriteria {
  return {
    stage: opts.stage ?? 'explore',
    permissions: opts.permissions ?? ['read', 'write'],
    enabledCapabilities: opts.enabledCapabilities ?? [],
    maxSchemaTokens: opts.maxSchemaTokens ?? 6000,
    yolo: opts.yolo ?? false,
    ...(opts.compoundStages ? { compoundStages: opts.compoundStages } : {}),
    ...(opts.intent ? { intent: opts.intent } : {}),
    ...(opts.sessionAllowlist ? { sessionAllowlist: opts.sessionAllowlist } : {}),
  };
}

import type { BrowserPage } from '../cdp/page.ts';
import type { BrowserAgentConfig } from '../config.ts';
import { findPath, findState } from '../memory/graph.ts';
import type { MemoryLearner } from '../memory/learner.ts';
import { isDestructiveOperation } from '../memory/learner.ts';
import type { StateMachineMemory } from '../memory/types.ts';
import type { ProbeNode, ProbeResult } from '../perception/types.ts';
import { errorMessage, isBrowserAgentError } from '../util/errors.ts';
import { urlPatternOf } from '../util/hash.ts';
import type { Logger } from '../util/logger.ts';

export interface CrawlOptions {
  page: BrowserPage;
  learner: MemoryLearner;
  memory: StateMachineMemory;
  config: BrowserAgentConfig;
  logger: Logger;
  entryUrl?: string;
  dryRun?: boolean;
  maxDepth?: number;
  maxStates?: number;
  maxActions?: number;
}

export interface CrawlReport {
  partial: boolean;
  dryRun: boolean;
  entryStateId: string | null;
  statesVisited: number;
  actionsTried: number;
  transitionsRecorded: number;
  operationsDiscovered: number;
  skippedDestructive: number;
  skippedExternal: number;
  errors: string[];
  durationMs: number;
}

interface QueueItem {
  stateId: string;
  depth: number;
}

/**
 * 有界 BFS 探索（方案 §2.3）。
 *
 * 与方案原文的差异：默认只点击「可逆的导航/展开类」操作，跳过提交、支付、删除、
 * 登录等 destructive 操作，且支持 dryRun 只采集不执行。原因是关键词判定不可能覆盖
 * 所有业务语义，盲目执行提交类按钮会真实修改后端状态。
 */
export class Crawler {
  private readonly options: CrawlOptions;
  private readonly maxDepth: number;
  private readonly maxStates: number;
  private readonly maxActions: number;
  private readonly dryRun: boolean;

  constructor(options: CrawlOptions) {
    this.options = options;
    this.maxDepth = options.maxDepth ?? options.config.crawling.maxDepth;
    this.maxStates = options.maxStates ?? options.config.crawling.maxStates;
    this.maxActions = options.maxActions ?? options.config.crawling.maxActions;
    this.dryRun = options.dryRun ?? false;
  }

  async crawl(): Promise<CrawlReport> {
    const start = Date.now();
    const report: CrawlReport = {
      partial: false,
      dryRun: this.dryRun,
      entryStateId: null,
      statesVisited: 0,
      actionsTried: 0,
      transitionsRecorded: 0,
      operationsDiscovered: 0,
      skippedDestructive: 0,
      skippedExternal: 0,
      errors: [],
      durationMs: 0,
    };

    if (this.options.entryUrl !== undefined) {
      await this.options.page.navigate(this.options.entryUrl);
    }

    const entry = await this.observeCurrent();
    if (entry === null) {
      report.errors.push('入口页面没有可用的感知结果');
      report.durationMs = Date.now() - start;
      return report;
    }
    report.entryStateId = entry.stateId;
    const visited = new Set<string>([entry.stateId]);
    report.statesVisited = 1;

    const queue: QueueItem[] = [{ stateId: entry.stateId, depth: 0 }];
    while (queue.length > 0) {
      const item = queue.shift();
      if (item === undefined) break;
      if (report.actionsTried >= this.maxActions) {
        report.partial = true;
        break;
      }
      if (item.depth >= this.maxDepth) continue;

      const returned = await this.returnTo(item.stateId);
      if (!returned) {
        report.errors.push(`无法回到状态 ${item.stateId}，跳过其子探索`);
        report.partial = true;
        continue;
      }

      const probe = await this.options.page.probe();
      const candidates = this.candidates(probe, report);
      report.operationsDiscovered += candidates.length;

      for (const candidate of candidates) {
        if (this.dryRun) continue;
        if (report.actionsTried >= this.maxActions) {
          report.partial = true;
          break;
        }
        const operation = this.findOperationFor(item.stateId, candidate);
        try {
          const sourceStateId = item.stateId;
          const result = await this.options.page.click({
            role: candidate.role,
            name: candidate.name,
            selector: candidate.path,
          });
          report.actionsTried += 1;
          const observed = await this.options.learner.observe({
            probe: result.probe,
            urlPattern: urlPatternOf(result.probe.url),
            ...this.options.page.fingerprint(result.probe),
            previousStateId: sourceStateId,
            actionOpId: operation ?? null,
          });
          if (observed.transition !== null) report.transitionsRecorded += 1;

          if (!visited.has(observed.state.id)) {
            if (visited.size >= this.maxStates) {
              report.partial = true;
            } else {
              visited.add(observed.state.id);
              report.statesVisited += 1;
              if (item.depth + 1 < this.maxDepth) {
                queue.push({ stateId: observed.state.id, depth: item.depth + 1 });
              }
            }
          }
        } catch (error) {
          if (isBrowserAgentError(error) && error.code === 'NOT_ACTIONABLE') {
            report.errors.push(`跳过不可点击节点 ${candidate.role} "${candidate.name}"`);
          } else {
            report.errors.push(`${candidate.role} "${candidate.name}": ${errorMessage(error)}`);
          }
        }

        // 每个动作后尽可能回到源状态；失败则不再继续该状态的候选。
        if (!(await this.returnTo(item.stateId))) {
          report.errors.push(`动作后无法回到状态 ${item.stateId}，停止该分支`);
          report.partial = true;
          break;
        }
      }
    }

    report.durationMs = Date.now() - start;
    return report;
  }

  private async observeCurrent(): Promise<{ stateId: string } | null> {
    try {
      const probe = await this.options.page.probe();
      const observed = await this.options.learner.observe({
        probe,
        urlPattern: urlPatternOf(probe.url),
        ...this.options.page.fingerprint(probe),
        previousStateId: null,
        actionOpId: null,
      });
      return { stateId: observed.state.id };
    } catch (error) {
      this.options.logger.warn('crawl observe failed', { error: errorMessage(error) });
      return null;
    }
  }

  private candidates(probe: ProbeResult, report: CrawlReport): ProbeNode[] {
    const origin = safeOrigin(probe.url);
    const out: ProbeNode[] = [];
    for (const node of probe.nodes) {
      if (node.kind !== 'interactive' || !node.actionable || node.name.length === 0) continue;
      const role = node.role.toLowerCase();
      if (role !== 'button' && role !== 'link' && role !== 'tab' && role !== 'menuitem') {
        if (role !== 'checkbox' && role !== 'radio' && role !== 'switch') continue;
      }
      if (isDestructiveOperation(node)) {
        report.skippedDestructive += 1;
        continue;
      }
      const href = typeof node.attrs['href'] === 'string' ? node.attrs['href'] : null;
      if (href !== null && isExternalHref(href, origin)) {
        report.skippedExternal += 1;
        continue;
      }
      if (href !== null && (href.startsWith('#') || href.startsWith('javascript:'))) {
        continue;
      }
      out.push(node);
    }
    return out;
  }

  private findOperationFor(stateId: string, node: ProbeNode): string | null {
    const state = this.options.memory.states[stateId];
    if (state === undefined) return null;
    const match = state.operations.find(
      (operation) =>
        operation.target.role.toLowerCase() === node.role.toLowerCase() &&
        operation.target.name === node.name,
    );
    return match?.opId ?? null;
  }

  private async returnTo(stateId: string): Promise<boolean> {
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const current = await this.currentStateId();
      if (current === stateId) return true;
      if (current !== null) {
        const path = findPath(this.options.memory, current, stateId);
        if (path !== null && path.length > 0) {
          try {
            for (const edge of path) {
              const state = this.options.memory.states[edge.from];
              const operation = state?.operations.find((item) => item.opId === edge.opId);
              if (operation === undefined) return false;
              await this.options.page.click({
                role: operation.target.role,
                name: operation.target.name,
                ...(operation.target.fallbackSelectors[0] === undefined
                  ? {}
                  : { selector: operation.target.fallbackSelectors[0] }),
              });
            }
            if ((await this.currentStateId()) === stateId) return true;
          } catch (error) {
            this.options.logger.debug('returnTo path failed', { error: errorMessage(error) });
          }
        }
      }
      if (attempt === 0) {
        await this.options.page.goBack().catch(() => false);
      } else {
        break;
      }
    }
    return (await this.currentStateId()) === stateId;
  }

  private async currentStateId(): Promise<string | null> {
    try {
      const probe = await this.options.page.probe();
      const urlPattern = urlPatternOf(probe.url);
      const { fingerprint, signature } = this.options.page.fingerprint(probe);
      const matched = findState(this.options.memory, { urlPattern, fingerprint, signature });
      return matched?.id ?? null;
    } catch (error) {
      if (isBrowserAgentError(error) && error.code === 'CDP_DISCONNECTED') throw error;
      return null;
    }
  }
}

function safeOrigin(url: string): string | null {
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

function isExternalHref(href: string, origin: string | null): boolean {
  if (origin === null) return false;
  try {
    const resolved = new URL(href, `${origin}/`);
    return resolved.origin !== origin;
  } catch {
    return false;
  }
}

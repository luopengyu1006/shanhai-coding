// 熔断器：(providerId, modelId) 维度的滑窗状态
// - 连续失败 ≥ 5 → open(60s)
// - 1 分钟内失败率 > 50% → open(60s)
// - open 期间直接跳过；60s 后 half_open 放行 1 次探测 → 成功 → closed；失败 → 再次 open

export interface CircuitState {
  state: 'closed' | 'half_open' | 'open';
  consecutiveFailures: number;
  recentWindow: { ok: number; fail: number; windowStartMs: number };
  openedAtMs: number | null;
}

export interface CircuitKey {
  providerId: string;
  modelId: string;
}

export class CircuitBreaker {
  private readonly states = new Map<string, CircuitState>();
  private readonly openDurationMs: number;
  private readonly consecutiveFailThreshold: number;
  private readonly windowMs: number;
  private readonly failureRateThreshold: number;

  constructor(
    opts: Partial<{
      openDurationMs: number;
      consecutiveFailThreshold: number;
      windowMs: number;
      failureRateThreshold: number;
    }> = {},
  ) {
    this.openDurationMs = opts.openDurationMs ?? 60_000;
    this.consecutiveFailThreshold = opts.consecutiveFailThreshold ?? 5;
    this.windowMs = opts.windowMs ?? 60_000;
    this.failureRateThreshold = opts.failureRateThreshold ?? 0.5;
  }

  private key(k: CircuitKey): string {
    return `${k.providerId}::${k.modelId}`;
  }

  private getOrInit(k: CircuitKey): CircuitState {
    const id = this.key(k);
    let s = this.states.get(id);
    if (!s) {
      s = {
        state: 'closed',
        consecutiveFailures: 0,
        recentWindow: { ok: 0, fail: 0, windowStartMs: Date.now() },
        openedAtMs: null,
      };
      this.states.set(id, s);
    }
    return s;
  }

  beforeCall(k: CircuitKey): { allow: boolean; state: CircuitState } {
    const s = this.getOrInit(k);
    if (s.state === 'open') {
      if (s.openedAtMs != null && Date.now() - s.openedAtMs >= this.openDurationMs) {
        s.state = 'half_open';
        return { allow: true, state: s };
      }
      return { allow: false, state: s };
    }
    return { allow: true, state: s };
  }

  recordSuccess(k: CircuitKey): CircuitState {
    const s = this.getOrInit(k);
    this.maybeRotateWindow(s);
    s.consecutiveFailures = 0;
    s.recentWindow.ok += 1;
    if (s.state === 'half_open') s.state = 'closed';
    s.openedAtMs = null;
    return s;
  }

  recordFailure(k: CircuitKey): CircuitState {
    const s = this.getOrInit(k);
    this.maybeRotateWindow(s);
    s.consecutiveFailures += 1;
    s.recentWindow.fail += 1;

    const total = s.recentWindow.ok + s.recentWindow.fail;
    const failRate = total > 0 ? s.recentWindow.fail / total : 0;
    const tooManyConsecutive = s.consecutiveFailures >= this.consecutiveFailThreshold;
    const rateTooHigh = total >= 10 && failRate > this.failureRateThreshold;
    if (tooManyConsecutive || rateTooHigh) {
      s.state = 'open';
      s.openedAtMs = Date.now();
    }
    return s;
  }

  private maybeRotateWindow(s: CircuitState): void {
    const now = Date.now();
    if (now - s.recentWindow.windowStartMs >= this.windowMs) {
      s.recentWindow = { ok: 0, fail: 0, windowStartMs: now };
    }
  }

  snapshot(): ReadonlyMap<string, CircuitState> {
    return this.states;
  }

  reset(k?: CircuitKey): void {
    if (k) {
      this.states.delete(this.key(k));
      return;
    }
    this.states.clear();
  }
}

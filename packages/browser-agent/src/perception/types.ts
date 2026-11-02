export type NodeKind = 'interactive' | 'heading' | 'region';

export type ViewportState = 'full' | 'partial' | 'outside';

export interface BoundingBox {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ProbeNode {
  /** 页面生命周期内稳定的元素 id（WeakMap 分配），不是跨会话锚点。 */
  id: number;
  kind: NodeKind;
  role: string;
  name: string;
  tag: string;
  path: string;
  bbox: BoundingBox;
  actionable: boolean;
  reason: string | null;
  coveredBy: string | null;
  viewport: ViewportState;
  attrs: Record<string, boolean | string | number>;
}

export interface ProbeFrame {
  src: string;
  name: string;
  bbox: BoundingBox;
}

export interface ProbeResult {
  version: number;
  url: string;
  origin: string;
  title: string;
  viewport: {
    width: number;
    height: number;
    scrollX: number;
    scrollY: number;
  };
  nodes: ProbeNode[];
  frames: ProbeFrame[];
  ts: number;
}

export interface SettleResult {
  settled: boolean;
  elapsed: number;
  hitMaxWait: boolean;
  mutations: number;
  animations?: number;
}

export interface ProbeRuntimeApi {
  version: number;
  probe(): ProbeResult;
  waitSettled(options: {
    quietMs?: number;
    maxWaitMs?: number;
    maxActiveAnimations?: number;
  }): Promise<SettleResult>;
  markAction(): number;
  getElement(id: number): unknown;
  scrollIntoView(id: number): BoundingBox | null;
  focus(id: number): boolean;
}

export interface RefEntry {
  ref: string;
  node: ProbeNode;
}

export interface SnapshotView {
  url: string;
  origin: string;
  title: string;
  urlPattern: string;
  fingerprint: string;
  signature: string[];
  nodes: ProbeNode[];
  refs: Map<string, ProbeNode>;
  text: string;
  probe: ProbeResult;
  settle: SettleResult | null;
}

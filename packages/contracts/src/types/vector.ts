// SPEC §5.6 / §8.4 / §18.3 向量索引契约
//   sqlite-vec loadable extension 加载失败时降级为纯 JS 余弦
//   三向维度校验（落库 embedding_dims 与查询请求 dims）
//   通道权重可配，融合由 §8.3 RRF 统一处理
//
// 设计：把「向量后端能力」抽象到 contracts，retrieval 实现具体后端
//   - VectorBackendKind 枚举：'sqlite-vec' | 'cosine-js' | 'disabled'
//   - VectorIndexSpec: 落库时记录的 backend / model / dims
//   - VectorSearchHit: 跨后端统一的命中条目

export type VectorBackendKind = 'sqlite-vec' | 'cosine-js' | 'disabled';

export const VECTOR_BACKEND_KINDS: readonly VectorBackendKind[] = [
  'sqlite-vec',
  'cosine-js',
  'disabled',
];

export interface VectorIndexSpec {
  backend: VectorBackendKind;
  model: string;
  dims: number;
}

export interface VectorRecord {
  id: string;
  projectKey: string;
  vector: readonly number[];
  metadata?: Record<string, unknown>;
}

export interface VectorSearchQuery {
  vector: readonly number[];
  projectKey: string;
  topK: number;
  minScore?: number;
}

export interface VectorSearchHit {
  id: string;
  score: number;
  metadata?: Record<string, unknown>;
}

export interface VectorBackendCapabilities {
  kind: VectorBackendKind;
  dims: number;
  supportsMetadataFilter: boolean;
  // sqlite-vec 才有持久化能力；cosine-js 进程内
  persistent: boolean;
}

export interface VectorBackend {
  readonly kind: VectorBackendKind;
  readonly dims: number;
  capabilities(): VectorBackendCapabilities;
  upsert(records: readonly VectorRecord[]): Promise<void>;
  search(query: VectorSearchQuery): Promise<VectorSearchHit[]>;
  delete(ids: readonly string[]): Promise<void>;
  size(projectKey: string): Promise<number>;
  close(): Promise<void>;
}

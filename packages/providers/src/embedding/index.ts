export * from './onnx.ts';
export * from './prefix.ts';

// @deprecated since M3-02：被 OnnxLocalEmbeddingAdapter 替代；保留作为单测替身
//   与「无 ONNX runtime 时的契约层验证」。生产路径走 OnnxLocalEmbeddingAdapter（QQ-0006/ADR-0018）。
//   MockLocalEmbeddingAdapter 不再被 bootstrapRuntime 默认装配。
export { MockLocalEmbeddingAdapter as _MockLocalForTests } from './prefix.ts';

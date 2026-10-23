// 打包专用 shim：替代 @huggingface/transformers。
//
//   为什么需要：
//     packages/providers/src/embedding/onnx.ts 对 @huggingface/transformers 做**静态**
//     import（模块顶层还会写 transformersEnv.allowRemoteModels = false），esbuild
//     无法把它降级成懒加载。而该库会连带引入：
//       · onnxruntime-node —— 解包后 207.8 MB（6 个平台的推理引擎）
//       · sharp            —— 平台相关原生二进制
//     两者都超出 §18.1 能给「可选本地向量通道」的空间，且 ADR-0005 明确模型应在
//     运行时下载，而不是随安装包分发。
//
//   行为契约：
//     · 加载期只要求 env 存在且可写（onnx.ts 会改两个字段），因此这里必须成功返回；
//     · 真正建推理管线时才抛 —— 对应 §18.3 降级路径，调用方应回落到
//       cosine-js / mock embedding，而不是启动即崩溃。
//
//   这是有意识的版本限制，不是「假装支持」。

const MISSING =
  '本地向量通道未随本安装包分发：@huggingface/transformers 与 onnxruntime-node ' +
  '按 ADR-0005 设计为运行时获取。当前将回落 cosine-js / mock embedding；' +
  '如需启用本地推理，请在打包流程中带上对应平台的 transformers + onnxruntime-node。';

export const env = {
  allowRemoteModels: false,
  allowLocalModels: true,
  backends: { onnx: {} },
  versions: {},
};

export async function pipeline() {
  throw new Error(MISSING);
}

export async function AutoTokenizer() {
  throw new Error(MISSING);
}

export async function AutoModel() {
  throw new Error(MISSING);
}

export default { env, pipeline, AutoTokenizer, AutoModel };

// SPEC §5.5 / §19 M2-06 / [PROGRESS §81] — OpenAI `strict: true` schema 适配层
//
//   OpenAI 官方 `strict: true` 模式的硬约束（[Structured outputs](https://platform.openai.com/docs/guides/structured-outputs)）：
//     1) 所有 `object` 节点必须显式 `additionalProperties: false`
//     2) 所有 `properties` 内的字段都要在 `required` 数组里（即便 nullable 也得显式列）
//     3) 嵌套 `object` / `array` / `$ref` 节点要递归满足 1+2
//     4) 每个 schema 节点必须显式 `type`（不能省略 — JSON Schema 允许但 OpenAI strict 不收）
//     5) `enum` / `const` 不允许 array of mixed types（必须全 string / 全 number 等）
//     6) `anyOf` / `oneOf` / `allOf` 不允许 mixed-type 联合（与 nullable-object 互斥）
//     7) 全局 `additionalProperties: false`，禁止 `patternProperties` / `unevaluatedProperties`
//     8) `$schema` 标注 `https://json-schema.org/draft/2020-12/schema`（OpenAI 推荐）
//
//   本适配层目标：把 SPEC §5.5 / §9 tool schema 输入（Zod 风格 / 简化 JSON Schema）
//   转成 OpenAI strict 兼容对象。**不**声称能翻译所有复杂 `$ref` / `discriminator`，
//   仅在本仓库核心工具真实用到（`fs-tools` / `retrieval-search-tool` / `mcp`）的子集内
//   行为正确；遇不可转换 schema 抛 `ToolSchemaIncompatibleError`（本模块保持 fail-loud
//   契约，§3.2 / §0.4）。
//   ADR-0093：caller（sse.ts buildOpenAiChatBody）按工具级 catch 该错误 —— 仅该工具
//   按 non-strict 下发（参数透传 + warn 日志），其余工具保持 strict: true，请求不整体
//   失败。free-form 参数（如 browser_plan 的 program: z.unknown()）在协议上无法用
//   strict 表达，「服务端宽容校验」类工具就该走 non-strict。
//
//   §0.1 硬规则 9：本卡做窄；不引入新依赖、不扩展 §5.5 规范定义（仅实现适配器）。

import type { LlmToolSchema } from '@shanhai/contracts';

// ─── 错误类（与 contracts.ShannaiError 兼容，但仅本模块用） ─────────────────

export class ToolSchemaIncompatibleError extends Error {
  readonly code = 'E_TOOL_SCHEMA_INCOMPATIBLE';
  readonly retryable = false;
  readonly toolName: string;
  readonly reason: string;
  readonly userMessage: string;
  constructor(toolName: string, reason: string, userMessage?: string) {
    super(`tool ${toolName}: ${reason}`);
    this.toolName = toolName;
    this.reason = reason;
    this.userMessage =
      userMessage ?? `工具 ${toolName} 的参数 schema 与 OpenAI strict 模式不兼容：${reason}`;
    this.name = 'ToolSchemaIncompatibleError';
  }
}

// ─── JSON Schema 子类型 ──────────────────────────────────────────────────────

interface JsonSchemaObject {
  type?: 'object' | 'array' | 'string' | 'number' | 'integer' | 'boolean' | 'null';
  properties?: Record<string, JsonSchemaNode>;
  required?: string[];
  additionalProperties?: boolean | JsonSchemaNode;
  items?: JsonSchemaNode;
  enum?: unknown[];
  anyOf?: JsonSchemaNode[];
  oneOf?: JsonSchemaNode[];
  allOf?: JsonSchemaNode[];
  description?: string;
  [k: string]: unknown;
}

type JsonSchemaNode = JsonSchemaObject | boolean | null | undefined;

// ─── 公开 API ────────────────────────────────────────────────────────────────

export function convertToolSchemaForOpenAiStrict(tool: LlmToolSchema): {
  type: 'function';
  function: {
    name: string;
    description: string;
    strict: true;
    parameters: JsonSchemaObject;
  };
} {
  const parameters = tool.parameters;
  if (parameters === null || parameters === undefined) {
    throw new ToolSchemaIncompatibleError(tool.name, '缺少 parameters 字段；strict 模式必填');
  }
  if (typeof parameters !== 'object' || Array.isArray(parameters)) {
    throw new ToolSchemaIncompatibleError(
      tool.name,
      `parameters 必须是 object（实际 ${Array.isArray(parameters) ? 'array' : typeof parameters}）`,
    );
  }
  const paramsObj = parameters as Record<string, unknown>;
  if (!('type' in paramsObj)) {
    paramsObj['type'] = 'object';
  }
  const sanitized = convertObjectNode(tool.name, '$', paramsObj as JsonSchemaObject, new Set());
  return {
    type: 'function',
    function: {
      name: tool.name,
      description: tool.description,
      strict: true,
      parameters: sanitized,
    },
  };
}

// ─── 内部：节点转换（带 `visited` 集合防循环引用） ───────────────────────────

function convertObjectNode(
  toolName: string,
  path: string,
  node: JsonSchemaObject,
  visited: Set<object>,
): JsonSchemaObject {
  if (visited.has(node as unknown as object)) {
    throw new ToolSchemaIncompatibleError(
      toolName,
      `循环引用检测：${path}`,
      `工具 ${toolName} 的 schema 在 ${path} 处出现循环引用，无法转 strict 模式`,
    );
  }
  visited.add(node as unknown as object);

  // 已是 strict 兼容 object：递归补全 (additionalProperties:false / required / type)
  if (node.type === 'object') {
    return convertObjectTypeNode(toolName, path, node, visited);
  }
  if (node.type === 'array') {
    return convertArrayTypeNode(toolName, path, node, visited);
  }
  // primitive 类型保留：string / number / integer / boolean / null / enum 等
  return normalizePrimitiveNode(toolName, path, node, visited);
}

function convertObjectTypeNode(
  toolName: string,
  path: string,
  node: JsonSchemaObject,
  visited: Set<object>,
): JsonSchemaObject {
  const out: JsonSchemaObject = { ...node, type: 'object' };
  if (out.properties && typeof out.properties === 'object') {
    const sanitizedProperties: Record<string, JsonSchemaNode> = {};
    const allKeys: string[] = [];
    for (const [k, v] of Object.entries(out.properties)) {
      allKeys.push(k);
      if (v === null || v === undefined || typeof v !== 'object') {
        // primitive；留给 OpenAI strict 模式自检
        sanitizedProperties[k] = v;
        continue;
      }
      sanitizedProperties[k] = convertObjectNode(
        toolName,
        `${path}.${k}`,
        v as JsonSchemaObject,
        visited,
      );
    }
    out.properties = sanitizedProperties;
    // OpenAI strict：所有 properties 必须列入 required（即便 nullable）
    // nullable 是 OpenAI 的隐式语义：type:['null','string']，但 strict 要求写明 required
    out.required = Array.from(new Set([...(out.required ?? []), ...allKeys])).sort();
  } else {
    out.properties = {};
    out.required = [];
  }
  out.additionalProperties = false;
  // OpenAI strict 文档推荐 explicit $schema
  out['$schema'] = 'https://json-schema.org/draft/2020-12/schema';
  return out;
}

function convertArrayTypeNode(
  toolName: string,
  path: string,
  node: JsonSchemaObject,
  visited: Set<object>,
): JsonSchemaObject {
  const out: JsonSchemaObject = { ...node, type: 'array' };
  if (node.items) {
    if (typeof node.items !== 'object' || Array.isArray(node.items)) {
      throw new ToolSchemaIncompatibleError(
        toolName,
        `${path}.items 必须是 schema object（不支持 tuple-style / array items）`,
      );
    }
    out.items = convertObjectNode(
      toolName,
      `${path}.items`,
      node.items as JsonSchemaObject,
      visited,
    );
  } else {
    // OpenAI strict 接受 `items: {}` 退化（任意类型），但严格度不足以保护，
    // 这里采用「anyOf 列基础类型」保证调用方不被锁死
    out.items = {
      anyOf: [
        { type: 'string' },
        { type: 'number' },
        { type: 'integer' },
        { type: 'boolean' },
        { type: 'object', additionalProperties: false },
      ],
    };
  }
  return out;
}

function normalizePrimitiveNode(
  _toolName: string,
  _path: string,
  node: JsonSchemaObject,
  _visited: Set<object>,
): JsonSchemaObject {
  // enum / const / type 三件套保持
  // 但 OpenAI strict 不允许无 type 的 schema 节点；Zod 风格 schema 可能省 type
  if (!('type' in node) && !('enum' in node) && !('const' in node)) {
    throw new ToolSchemaIncompatibleError(
      _toolName,
      `${_path} 缺少 type / enum / const；strict 模式必填其中之一`,
    );
  }
  const out: JsonSchemaObject = { ...node };
  out['$schema'] = 'https://json-schema.org/draft/2020-12/schema';
  return out;
}

// ─── 校验工具（导出给测试） ──────────────────────────────────────────────────

export function validateOpenAIStrictToolSchema(tool: {
  type: 'function';
  function: { strict?: boolean; parameters?: JsonSchemaObject };
}): asserts tool is {
  type: 'function';
  function: { name: string; description: string; strict: true; parameters: JsonSchemaObject };
} {
  const fn = tool.function;
  if (fn.strict !== true) throw new ToolSchemaIncompatibleError('?', 'strict != true');
  if (!fn.parameters?.type || fn.parameters.type !== 'object') {
    throw new ToolSchemaIncompatibleError('?', 'parameters.type != object');
  }
  if (fn.parameters?.additionalProperties !== false) {
    throw new ToolSchemaIncompatibleError('?', 'root 节点 additionalProperties != false');
  }
  if (!Array.isArray(fn.parameters.required)) {
    throw new ToolSchemaIncompatibleError('?', 'root 节点缺 required 数组');
  }
}

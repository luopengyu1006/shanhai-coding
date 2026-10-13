// [PROGRESS §81] / [ADR-0063] / §34.4.1 L4.2 — strict schema 适配层单测
//
//   覆盖范围（按 §0.10 守门）：
//     - 基础 object：required 全列 / additionalProperties:false / $schema 标注
//     - 嵌套 object：递归满足 strict
//     - array items：递归 items 节点
//     - enum：保留 enum
//     - 缺失 parameters：抛 ToolSchemaIncompatibleError
//     - 缺失 type（Zod 风格简化）：抛
//     - 循环引用：抛
//     - checkStrictSchema 校验工具可被复用
//
//   注意：本卡「不」改 §3.5 依赖白名单（无新依赖）；`LlmToolSchema` 类型来源为
//   `@shanhai/contracts`，data 仅 `parameters: unknown` 字段（§5.5 入口）。

import type { LlmToolSchema } from '@shanhai/contracts';
import { describe, expect, it } from 'vitest';
import {
  convertToolSchemaForOpenAiStrict,
  ToolSchemaIncompatibleError,
  validateOpenAIStrictToolSchema,
} from './strict-schema.ts';

function tk(parameters: unknown): LlmToolSchema {
  return {
    name: 'sample_tool',
    description: 'A sample tool',
    parameters,
  };
}

describe('L4.2 · OpenAI strict schema adapter', () => {
  it('基础 object：required 全列 + additionalProperties:false + $schema 标注', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: { path: { type: 'string' }, offset: { type: 'integer' } },
        required: ['path'],
      }),
    );
    expect(converted.type).toBe('function');
    expect(converted.function.strict).toBe(true);
    expect(converted.function.name).toBe('sample_tool');
    expect(converted.function.description).toBe('A sample tool');
    const params = converted.function.parameters;
    expect(params.type).toBe('object');
    expect(params.additionalProperties).toBe(false);
    expect(params.required).toEqual(['offset', 'path']); // 排序后全列
    expect(params['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
    validateOpenAIStrictToolSchema(converted);
  });

  it('嵌套 object 满足 strict：递归 additionalProperties:false + required', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: {
          outer: {
            type: 'object',
            properties: {
              inner: { type: 'string' },
              deep: {
                type: 'object',
                properties: { leaf: { type: 'number' } },
              },
            },
            required: ['inner'],
          },
        },
        required: ['outer'],
      }),
    );
    const outer = converted.function.parameters.properties?.['outer'] as {
      additionalProperties: boolean;
      required: string[];
      properties: Record<string, unknown>;
    };
    expect(outer.additionalProperties).toBe(false);
    expect(outer.required).toEqual(['deep', 'inner']); // 递归补全 + 排序
    const deep = outer.properties['deep'] as {
      additionalProperties: boolean;
      required: string[];
    };
    expect(deep.additionalProperties).toBe(false);
    expect(deep.required).toEqual(['leaf']);
    validateOpenAIStrictToolSchema(converted);
  });

  it('array items 递归 strict 兼容', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: {
          files: {
            type: 'array',
            items: {
              type: 'object',
              properties: { path: { type: 'string' }, size: { type: 'integer' } },
            },
          },
        },
      }),
    );
    const files = converted.function.parameters.properties?.['files'] as {
      type: string;
      items: { type: string; additionalProperties: boolean; required: string[] };
    };
    expect(files.type).toBe('array');
    expect(files.items.type).toBe('object');
    expect(files.items.additionalProperties).toBe(false);
    expect(files.items.required.sort()).toEqual(['path', 'size']);
    validateOpenAIStrictToolSchema(converted);
  });

  it('enum 保留（primitive 类型）', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: {
          tier: { type: 'string', enum: ['read', 'write', 'execute', 'destructive'] },
        },
      }),
    );
    const tier = converted.function.parameters.properties?.['tier'] as {
      type: string;
      enum: string[];
    };
    expect(tier.type).toBe('string');
    expect(tier.enum).toEqual(['read', 'write', 'execute', 'destructive']);
    validateOpenAIStrictToolSchema(converted);
  });

  it('integer 单独字段（非 object）作为 primitive 节点保留', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: { count: { type: 'integer' } },
      }),
    );
    const count = converted.function.parameters.properties?.['count'] as {
      type: string;
      $schema?: string;
    };
    expect(count.type).toBe('integer');
    expect(count['$schema']).toBe('https://json-schema.org/draft/2020-12/schema');
    validateOpenAIStrictToolSchema(converted);
  });

  it('缺 parameters → 抛 ToolSchemaIncompatibleError', () => {
    expect(() =>
      convertToolSchemaForOpenAiStrict({
        name: 'noop',
        description: 'no schema',
        parameters: undefined as unknown,
      }),
    ).toThrow(ToolSchemaIncompatibleError);
  });

  it('parameters 是 array 而非 object → 抛 ToolSchemaIncompatibleError', () => {
    expect(() =>
      convertToolSchemaForOpenAiStrict({
        name: 'bad_array',
        description: 'array params',
        parameters: [] as unknown,
      }),
    ).toThrow(/parameters 必须是 object/);
  });

  it('缺 type / enum / const 的 primitive 节点 → 抛 ToolSchemaIncompatibleError', () => {
    expect(() =>
      convertToolSchemaForOpenAiStrict({
        name: 'loose',
        description: 'loose',
        parameters: {
          type: 'object',
          properties: {
            bad: { description: '缺 type' },
          },
        },
      }),
    ).toThrow(/缺少 type \/ enum \/ const/);
  });

  it('循环引用 → 抛 ToolSchemaIncompatibleError', () => {
    const a: JsonSchemaLike = { type: 'object', properties: {} as Record<string, unknown> };
    (a.properties as Record<string, unknown>)['self'] = a;
    expect(() =>
      convertToolSchemaForOpenAiStrict({
        name: 'cyclic',
        description: 'cyclic',
        parameters: a,
      }),
    ).toThrow(/循环引用/);
  });

  it('validateOpenAIStrictToolSchema 对 strict:false 直接抛错', () => {
    expect(() =>
      validateOpenAIStrictToolSchema({
        type: 'function',
        function: {
          strict: false as unknown as true,
        },
      }),
    ).toThrow(/strict != true/);
  });

  it('array 缺 items 时降级为 anyOf 五基本类型 + strict 兼容', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: { list: { type: 'array' } },
      }),
    );
    const list = converted.function.parameters.properties?.['list'] as {
      type: string;
      items: { anyOf: Array<{ type: string }> };
    };
    expect(list.type).toBe('array');
    expect(list.items.anyOf.length).toBe(5);
    const types = list.items.anyOf.map((s) => s.type).sort();
    expect(types).toEqual(['boolean', 'integer', 'number', 'object', 'string']);
    validateOpenAIStrictToolSchema(converted);
  });

  it('多 required + 缺 required：自动补全', () => {
    const converted = convertToolSchemaForOpenAiStrict(
      tk({
        type: 'object',
        properties: { a: { type: 'string' }, b: { type: 'number' }, c: { type: 'boolean' } },
        required: ['a'],
      }),
    );
    expect(converted.function.parameters.required?.sort()).toEqual(['a', 'b', 'c']);
    validateOpenAIStrictToolSchema(converted);
  });
});

type JsonSchemaLike = { type: string; properties: Record<string, unknown> };

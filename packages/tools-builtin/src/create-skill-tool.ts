// DeepSeek Harness 式 Skills —— 系统级 `create_skill` 工具
//
//   按 DSH SKILL.md 规范落盘：
//     <workspace>/.dsh/skills/<name>/SKILL.md      （scope=project，默认）
//     ~/.dsh/skills/<name>/SKILL.md                （scope=user）
//
//   - name 强制 kebab-case；description / instructions 必填
//   - 可选 whenToUse / whenNotToUse / allowed-tools / disable-model-invocation / user-invocable
//   - 可选 resources[] 在技能目录下写 references / scripts 等附属文件
//   - 写盘后若注入了 skills 服务，会立即 reload（配合 watcher 双保险）
//
// §3.2 DI：homeDir 通过工厂注入（测试用）；生产使用 os.homedir()。

import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import {
  err,
  ok,
  type Result,
  type ShanhaiError,
  type SkillServiceHandle,
  type Tool,
  ToolExecutionError,
  ToolValidationError,
  unpackRawArgs,
} from '@shanhai/contracts';
import { emptyMeta, makeManifest, mkToolError, withToolError } from './manifest.ts';

export type CreateSkillScope = 'project' | 'user';

export interface CreateSkillResource {
  /** 相对技能目录的路径，例如 references/spec.md */
  path: string;
  content: string;
}

export interface CreateSkillInput {
  name: string;
  description: string;
  instructions: string;
  displayName?: string;
  whenToUse?: string;
  whenNotToUse?: string;
  triggers?: string[];
  allowedTools?: string[];
  disableModelInvocation?: boolean;
  userInvocable?: boolean;
  scope?: CreateSkillScope;
  overwrite?: boolean;
  resources?: CreateSkillResource[];
}

export interface CreateSkillOutput {
  name: string;
  scope: CreateSkillScope;
  directory: string;
  path: string;
  files: string[];
  /** 是否触发了 skills 服务 reload */
  reloaded: boolean;
  /** 给模型直接消费的文本 */
  text: string;
  meta: ReturnType<typeof emptyMeta>;
}

const NAME_PATTERN = /^[a-z0-9]+(?:-[a-z0-9]+)*$/;
const MAX_NAME = 64;
const MAX_DESCRIPTION = 1_024;
const MAX_INSTRUCTIONS = 64 * 1_024;
const MAX_RESOURCES = 32;
const MAX_RESOURCE_BYTES = 256 * 1_024;

export interface CreateSkillToolOptions {
  /** 用户级技能根目录的父目录（默认 os.homedir()） */
  homeDir?: string;
}

function oneLine(value: string): string {
  return value.replace(/\r?\n/g, ' ').trim();
}

/** 输出 YAML 双引号标量；与 JSON 转义兼容（\\ 与 \"） */
function yamlString(value: string): string {
  return JSON.stringify(oneLine(value));
}

function yamlList(values: readonly string[]): string {
  return `[${values.map((v) => yamlString(v)).join(', ')}]`;
}

/** 生成 DSH 兼容的 SKILL.md（frontmatter + 正文） */
export function renderSkillMarkdown(input: CreateSkillInput): string {
  const lines: string[] = ['---', `name: ${yamlString(input.name)}`];
  if (input.displayName) {
    lines.push(`displayName: ${yamlString(input.displayName)}`);
  }
  lines.push(`description: ${yamlString(input.description)}`);
  if (input.whenToUse) {
    lines.push(`whenToUse: ${yamlString(input.whenToUse)}`);
  }
  if (input.whenNotToUse) {
    lines.push(`whenNotToUse: ${yamlString(input.whenNotToUse)}`);
  }
  if (input.triggers && input.triggers.length > 0) {
    lines.push(`triggers: ${yamlList(input.triggers)}`);
  }
  if (input.allowedTools && input.allowedTools.length > 0) {
    lines.push(`allowed-tools: ${yamlList(input.allowedTools)}`);
  }
  if (input.disableModelInvocation === true) {
    lines.push('disable-model-invocation: true');
  }
  if (input.userInvocable === false) {
    lines.push('user-invocable: false');
  }
  lines.push('---', '', input.instructions.trim(), '');
  return lines.join('\n');
}

function normalizeResources(
  resources: readonly CreateSkillResource[] | undefined,
): Array<{ path: string; content: string }> | null {
  if (!resources || resources.length === 0) return [];
  if (resources.length > MAX_RESOURCES) return null;
  const out: Array<{ path: string; content: string }> = [];
  const seen = new Set<string>();
  for (const r of resources) {
    if (!r || typeof r.path !== 'string' || typeof r.content !== 'string') return null;
    // 统一为正斜杠后再做 POSIX 归一化（Windows 反斜杠也接受）
    const normalized = r.path.replace(/\\/g, '/').replace(/^\.\/+/, '');
    if (
      normalized.length === 0 ||
      normalized.startsWith('/') ||
      normalized.split('/').some((seg) => seg === '..' || seg === '') ||
      normalized.toLowerCase() === 'skill.md'
    ) {
      return null;
    }
    if (seen.has(normalized)) return null;
    seen.add(normalized);
    if (Buffer.byteLength(r.content, 'utf-8') > MAX_RESOURCE_BYTES) return null;
    out.push({ path: normalized, content: r.content });
  }
  return out;
}

function optionalString(raw: Record<string, unknown>, key: string): string | undefined {
  const v = raw[key];
  if (v === undefined) return undefined;
  if (typeof v !== 'string') throw new Error(`${key} must be a string`);
  const trimmed = v.trim();
  return trimmed.length > 0 ? trimmed : undefined;
}

function optionalStringArray(raw: Record<string, unknown>, key: string): string[] | undefined {
  const v = raw[key];
  if (v === undefined) return undefined;
  if (!Array.isArray(v) || v.some((x) => typeof x !== 'string')) {
    throw new Error(`${key} must be an array of strings`);
  }
  const values = [...new Set((v as string[]).map((x) => x.trim()).filter(Boolean))];
  return values.length > 0 ? values : undefined;
}

function ioError(message: string, details: Record<string, unknown>): ShanhaiError {
  return withToolError(
    new ToolExecutionError({ message }),
    mkToolError({
      toolErrorCode: 'execution_failed',
      message,
      retryable: false,
      nextAction:
        'Check workspace permissions / disk, or ask the user to create the skill manually',
      details,
    }),
  );
}

export function createCreateSkillTool(
  opts: CreateSkillToolOptions = {},
): Tool<CreateSkillInput, CreateSkillOutput> {
  const home = opts.homeDir ?? homedir();
  return {
    manifest: makeManifest({
      name: 'create_skill',
      title: 'Create Skill',
      description:
        '按 DeepSeek Harness SKILL.md 规范创建一个可复用技能（frontmatter + 指令正文 + 可选资源文件）。默认写入 <workspace>/.dsh/skills/<name>/SKILL.md；写盘后自动重新扫描，下一轮即可被 skill 工具或 /<name> 使用。',
      whenToUse: [
        '用户要求“把这个流程固化成技能 / 以后都这样做”',
        '同一套多步工作流已经重复执行过，值得沉淀为可复用 skill',
      ].join('；'),
      whenNotToUse: '一次性任务不需要创建技能；普通文档/代码文件用 write_file',
      permission: 'write',
      // 步骤 1：自述副作用。目标路径在 execute 里才算出来（取决于 scope 与
      //   skills 服务注入的项目根），Guard 无法从 args 推断——过去因此被
      //   惩罚性升格成 execute 而每次弹窗，且 scope=user 真写 ~/.dsh 反而漏报。
      //   声明后：项目级落工作区内 → 直接放行；user 级写 $home → 明确越界提示。
      effects: [
        {
          kind: 'write',
          scope: 'workspace',
          path: '$workspace/.dsh/skills',
          // scope 缺省或显式 'project' 都写项目目录
          when: [
            { key: 'scope', equals: null },
            { key: 'scope', equals: 'project' },
          ],
        },
        {
          kind: 'write',
          scope: 'home',
          path: '$home/.dsh/skills',
          when: [{ key: 'scope', equals: 'user' }],
        },
      ],
      stages: ['implement', 'cleanup'],
      tags: ['skill', 'fs'],
      concurrencySafe: false,
      cost: { tier: 'low' },
      origin: 'builtin',
      schema: {
        type: 'object',
        required: ['name', 'description', 'instructions'],
        additionalProperties: false,
        properties: {
          name: {
            type: 'string',
            pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$',
            maxLength: MAX_NAME,
            description: '技能名（kebab-case，例如 pdf-processing）',
          },
          description: {
            type: 'string',
            minLength: 1,
            maxLength: MAX_DESCRIPTION,
            description: '一句话说明技能做什么、何时使用（模型据此决定是否加载）',
          },
          instructions: {
            type: 'string',
            minLength: 1,
            description: 'SKILL.md 正文：可复用的步骤 / 约束 / 示例（Markdown）',
          },
          displayName: { type: 'string', description: '展示名（可选，默认与 name 相同）' },
          whenToUse: { type: 'string', description: '适用场景（可选）' },
          whenNotToUse: { type: 'string', description: '不适用场景（可选）' },
          triggers: {
            type: 'array',
            items: { type: 'string' },
            description: '触发关键词（可选）',
          },
          allowedTools: {
            type: 'array',
            items: { type: 'string' },
            description: '建议/允许使用的工具名（可选，写入 allowed-tools）',
          },
          disableModelInvocation: {
            type: 'boolean',
            description: 'true = 只允许用户 /<name> 手动触发（DSH disable-model-invocation）',
          },
          userInvocable: {
            type: 'boolean',
            description: 'false = 不允许用户手动触发（DSH user-invocable: false）',
          },
          scope: {
            type: 'string',
            enum: ['project', 'user'],
            description: 'project = <workspace>/.dsh/skills（默认）；user = ~/.dsh/skills',
          },
          overwrite: {
            type: 'boolean',
            description: '目标 SKILL.md 已存在时是否覆盖（默认 false）',
          },
          resources: {
            type: 'array',
            maxItems: MAX_RESOURCES,
            description: '附属文件（references/scripts 等），路径相对技能目录',
            items: {
              type: 'object',
              required: ['path', 'content'],
              additionalProperties: false,
              properties: {
                path: { type: 'string', minLength: 1 },
                content: { type: 'string' },
              },
            },
          },
        },
      },
      examples: [
        {
          description: '创建一个提交规范技能',
          input: {
            name: 'commit-style',
            description: '按 Conventional Commits 生成提交信息',
            instructions:
              '# 提交规范\n1. 先查看 `git diff --cached`\n2. 生成 `<type>(<scope>): <subject>`',
            whenToUse: '用户要求提交代码时',
            allowedTools: ['run_command', 'read_file'],
          },
        },
      ],
      failureRecovery: [
        {
          errorCode: 'E_TOOL_EXECUTION',
          nextAction:
            '若目标已存在：改用另一个 name，或显式传 overwrite=true；若权限不足：改用 scope=project',
        },
      ],
      conflictsWith: ['write_file'],
    }),

    validate(input) {
      if (!input || typeof input !== 'object') {
        return err(new ToolValidationError({ message: 'invalid input' }));
      }
      const raw = unpackRawArgs(input) as Record<string, unknown>;
      const name = raw['name'];
      if (typeof name !== 'string' || !NAME_PATTERN.test(name) || name.length > MAX_NAME) {
        return err(
          new ToolValidationError({
            message: 'name must be kebab-case (a-z, 0-9, hyphen), e.g. pdf-processing',
          }),
        );
      }
      const description = raw['description'];
      if (
        typeof description !== 'string' ||
        description.trim().length === 0 ||
        description.length > MAX_DESCRIPTION
      ) {
        return err(
          new ToolValidationError({
            message: `description is required (max ${MAX_DESCRIPTION} chars)`,
          }),
        );
      }
      const instructions = raw['instructions'];
      if (
        typeof instructions !== 'string' ||
        instructions.trim().length === 0 ||
        instructions.length > MAX_INSTRUCTIONS
      ) {
        return err(
          new ToolValidationError({
            message: `instructions is required (max ${MAX_INSTRUCTIONS} chars)`,
          }),
        );
      }

      try {
        const scopeRaw = raw['scope'];
        if (scopeRaw !== undefined && scopeRaw !== 'project' && scopeRaw !== 'user') {
          return err(new ToolValidationError({ message: 'scope must be "project" or "user"' }));
        }
        if (raw['overwrite'] !== undefined && typeof raw['overwrite'] !== 'boolean') {
          return err(new ToolValidationError({ message: 'overwrite must be a boolean' }));
        }
        if (
          raw['disableModelInvocation'] !== undefined &&
          typeof raw['disableModelInvocation'] !== 'boolean'
        ) {
          return err(
            new ToolValidationError({ message: 'disableModelInvocation must be a boolean' }),
          );
        }
        if (raw['userInvocable'] !== undefined && typeof raw['userInvocable'] !== 'boolean') {
          return err(new ToolValidationError({ message: 'userInvocable must be a boolean' }));
        }

        const resources = normalizeResources(raw['resources'] as CreateSkillResource[] | undefined);
        if (resources === null) {
          return err(
            new ToolValidationError({
              message:
                'resources must be a valid array (relative paths, no "..", no SKILL.md, max 32 files / 256KB each)',
            }),
          );
        }

        const displayName = optionalString(raw, 'displayName');
        const whenToUse = optionalString(raw, 'whenToUse');
        const whenNotToUse = optionalString(raw, 'whenNotToUse');
        const triggers = optionalStringArray(raw, 'triggers');
        const allowedTools = optionalStringArray(raw, 'allowedTools');

        return ok({
          name,
          description: description.trim(),
          instructions,
          ...(displayName ? { displayName } : {}),
          ...(whenToUse ? { whenToUse } : {}),
          ...(whenNotToUse ? { whenNotToUse } : {}),
          ...(triggers ? { triggers } : {}),
          ...(allowedTools ? { allowedTools } : {}),
          ...(raw['disableModelInvocation'] === true ? { disableModelInvocation: true } : {}),
          ...(raw['userInvocable'] === false ? { userInvocable: false } : {}),
          scope: (raw['scope'] as CreateSkillScope | undefined) ?? 'project',
          overwrite: raw['overwrite'] === true,
          resources,
        });
      } catch (e) {
        return err(new ToolValidationError({ message: (e as Error).message }));
      }
    },

    async execute(input, ctx): Promise<Result<CreateSkillOutput>> {
      const svc = ctx.services.skills as SkillServiceHandle | undefined;
      const root =
        input.scope === 'user'
          ? join(home, '.dsh', 'skills')
          : // 优先使用 skills loader 实际扫描的项目级根目录，避免
            //   「session.workspaceRoot ≠ loader 启动 workspace」导致写完不可见。
            (svc?.projectSkillsDir?.() ?? join(ctx.workspaceRoot, '.dsh', 'skills'));
      const directory = join(root, input.name);
      const path = join(directory, 'SKILL.md');

      if (existsSync(path) && input.overwrite !== true) {
        return err(
          withToolError(
            new ToolExecutionError({ message: `skill already exists: ${path}` }),
            mkToolError({
              toolErrorCode: 'conflict',
              message: `skill "${input.name}" already exists at ${path}`,
              retryable: false,
              nextAction:
                'Pass overwrite=true to replace it, or choose another kebab-case name. To edit instead, read_file then write_file.',
              suggestedTool: 'read_file',
              details: { path, name: input.name },
            }),
          ),
        );
      }

      // 覆盖前先读旧内容：保留其行尾，避免混合 EOL。
      let eol: '\n' | '\r\n' = '\n';
      if (existsSync(path)) {
        try {
          const old = readFileSync(path, 'utf-8');
          eol = old.includes('\r\n') ? '\r\n' : '\n';
        } catch (e) {
          return err(ioError(`failed to read existing skill: ${path}`, { path, error: `${e}` }));
        }
      }

      const markdown = renderSkillMarkdown(input);
      const content = eol === '\n' ? markdown : markdown.replace(/\n/g, '\r\n');

      try {
        mkdirSync(directory, { recursive: true });
        writeFileSync(path, content, 'utf-8');
      } catch (e) {
        return err(ioError(`failed to write skill: ${path}`, { path, error: `${e}` }));
      }

      const files: string[] = ['SKILL.md'];
      for (const resource of input.resources ?? []) {
        const abs = resolve(directory, resource.path);
        const rel = relative(directory, abs);
        if (rel.startsWith('..') || isAbsolute(rel)) {
          return err(
            withToolError(
              new ToolExecutionError({ message: `resource escapes skill directory: ${abs}` }),
              mkToolError({
                toolErrorCode: 'invalid_input',
                message: `resource path escapes skill directory: ${resource.path}`,
                retryable: false,
                nextAction: 'Use a path relative to the skill directory (no "..")',
                details: { path: resource.path },
              }),
            ),
          );
        }
        try {
          mkdirSync(dirname(abs), { recursive: true });
          writeFileSync(abs, resource.content, 'utf-8');
          files.push(resource.path);
        } catch (e) {
          return err(
            ioError(`failed to write resource: ${abs}`, {
              path: abs,
              error: `${e}`,
            }),
          );
        }
      }

      // 立即重扫：新增技能不必等待 watcher / 重启。
      let reloaded = false;
      if (svc && typeof svc.reload === 'function') {
        try {
          await svc.reload();
          reloaded = true;
        } catch {
          // reload 失败不影响落盘结果；watcher 仍会在下一轮接管
        }
      }

      const scopeLabel = input.scope === 'user' ? 'user' : 'project';
      const lines = [`已创建 skill "${input.name}"（${scopeLabel}）`, `SKILL.md: ${path}`];
      if (files.length > 1) {
        lines.push(`附属文件: ${files.slice(1).join(', ')}`);
      }
      lines.push(
        reloaded ? '已重新扫描技能目录：下一轮即可使用。' : '技能已落盘：下一轮扫描后可用。',
        `使用方式：模型调用 skill load("${input.name}")；用户可输入 /${input.name}。`,
      );

      return ok({
        name: input.name,
        scope: scopeLabel,
        directory,
        path,
        files,
        reloaded,
        text: lines.join('\n'),
        meta: emptyMeta(),
      });
    },
  };
}

/** 生产单例：用户级技能写到 ~/.dsh/skills */
export const createSkillTool = createCreateSkillTool();

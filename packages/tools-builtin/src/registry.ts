// 把全部 15 个 M1 工具聚合导出
// 同时给每个工具补一个 .run 便利方法（默认委托给 .execute），便于测试与未来调用。

import type { Tool, ToolExecutionContext, ToolResult } from '@shanhai/contracts';

// 注：readFileTool / writeFileTool / ... 等在下方用 withRun 包过后再 export。
// CORE_M1_TOOL_NAMES / manifest 的 Input-Output 类型 / memory_* / checkpoint_* 由包根
// index.ts 直接从各自归属模块 export *；此处不重复转出，否则触发 TS2308 歧义导出。

import { applyPatchTopTool } from './apply-patch.ts';
import { artifactFindTool, artifactStatTool } from './artifact-tools.ts';
import { ALL_CHECKPOINT_TOOLS } from './checkpoint-tools.ts';
import { codeintelDependenciesTool, codeintelImpactTool } from './codeintel-deps-tools.ts';
import {
  codeintelDefinitionTool,
  codeintelReferencesTool,
  codeintelSymbolsTool,
} from './codeintel-tools.ts';
import { createSkillTool } from './create-skill-tool.ts';
import {
  artifactListTool,
  artifactReadTool,
  editFileTool,
  fileInfoTool,
  globTool,
  grepTool,
  listDirTool,
  readFileTool,
  searchReplaceTool,
  writeFileTool,
} from './fs-tools.ts';
import { ALL_MEMORY_TOOLS } from './memory-tools.ts';
import { retrievalSearchTool } from './retrieval-search-tool.ts';
import { ALL_SCHEDULE_TOOLS } from './schedule-tools.ts';
import {
  askUserTool,
  finishRunTool,
  reportProgressTool,
  runCommandTool,
  scratchpadWriteTool,
  todoPatchTool,
  todoReadTool,
  todoWriteTool,
} from './shell-tools.ts';
import { skillTool } from './skill-tools.ts';
import { ALL_SKIN_TOOLS } from './skin-tools.ts';
import {
  terminalCreateTool,
  terminalKillTool,
  terminalListTool,
  terminalReadTool,
  terminalSendTool,
  terminalStatusTool,
} from './terminal-tools.ts';

// fs-tools 未被包根 index.ts 直接 export *，写前必读追踪器只能经此转出。
export {
  clearReadTracker,
  getReadHash,
  getReadState,
  getReadTracker,
  getReadTrackerSize,
  invalidateReadSlices,
  markRead,
} from './fs-tools.ts';

// 包装器：通过 Proxy 在保留原 tool 全部字段的同时补一个 .run(input, ctx) 方法。
//   Tool 接口要求 run 必填（contracts/src/types/tool.ts）；本包装层确保所有
//   builtin 工具都有默认实现，调用方（test、runtime）可直接 tool.run(...)。
export function withRun<I, O>(tool: Tool<I, O>): Tool<I, O> {
  const runFn = function (
    this: Tool<I, O>,
    input: unknown,
    ctx: ToolExecutionContext,
  ): Promise<ToolResult<O>> {
    const v = this.validate(input);
    if (!v.ok) return Promise.resolve(v as unknown as ToolResult<O>);
    return this.execute(v.value, ctx);
  };
  return new Proxy(tool, {
    get(target, prop, receiver) {
      if (prop === 'run') return runFn.bind(target);
      const v = Reflect.get(target, prop, receiver);
      return typeof v === 'function'
        ? (v as unknown as (...a: unknown[]) => unknown).bind(target)
        : v;
    },
  });
}

// 顶层 export 之前先把所有工具 wrap 一次
const _readFileTool = withRun(readFileTool);
const _editFileTool = withRun(editFileTool);
const _readAndEditTool = _editFileTool;
const _writeFileTool = withRun(writeFileTool);
const _searchReplaceTool = withRun(searchReplaceTool);
const _applyPatchTool = withRun(applyPatchTopTool);
const _listDirTool = withRun(listDirTool);
const _globTool = withRun(globTool);
const _grepTool = withRun(grepTool);
const _fileInfoTool = withRun(fileInfoTool);
const _runCommandTool = withRun(runCommandTool);
const _todoWriteTool = withRun(todoWriteTool);
const _todoPatchTool = withRun(todoPatchTool);
const _todoReadTool = withRun(todoReadTool);
const _askUserTool = withRun(askUserTool);
const _finishRunTool = withRun(finishRunTool);
const _artifactReadTool = withRun(artifactReadTool);
const _artifactListTool = withRun(artifactListTool);
const _artifactStatTool = withRun(artifactStatTool);
const _artifactFindTool = withRun(artifactFindTool);
const _reportProgressTool = withRun(reportProgressTool);
const _scratchpadWriteTool = withRun(scratchpadWriteTool);
const _codeintelSymbolsTool = withRun(codeintelSymbolsTool);
const _codeintelDefinitionTool = withRun(codeintelDefinitionTool);
const _codeintelReferencesTool = withRun(codeintelReferencesTool);
const _codeintelDependenciesTool = withRun(codeintelDependenciesTool);
const _codeintelImpactTool = withRun(codeintelImpactTool);
const _terminalCreateTool = withRun(terminalCreateTool);
const _terminalSendTool = withRun(terminalSendTool);
const _terminalReadTool = withRun(terminalReadTool);
const _terminalStatusTool = withRun(terminalStatusTool);
const _terminalKillTool = withRun(terminalKillTool);
// ADR-0094：活跃终端清单（上下文截断后找回已有会话，避免重复登录）
const _terminalListTool = withRun(terminalListTool);
const _retrievalSearchTool = withRun(retrievalSearchTool);
// DeepSeek Harness 式 Skills：模型按需加载 skill 正文
const _skillTool = withRun(skillTool);
// 按 DSH 规范创建可复用技能（frontmatter + 正文 + 资源）
const _createSkillTool = withRun(createSkillTool);

// Memory & checkpoint 工具集本身已定义为 Tool 类型，但其内部对象不显式带 run。
//   我们改写 ALL_MEMORY_TOOLS / ALL_CHECKPOINT_TOOLS 为包过 run 的版本。
const _ALL_MEMORY_TOOLS: readonly Tool[] = ALL_MEMORY_TOOLS.map((t) => withRun(t));
const _ALL_CHECKPOINT_TOOLS: readonly Tool[] = ALL_CHECKPOINT_TOOLS.map((t) => withRun(t));

// re-export 包过的版本给 tests
export {
  _applyPatchTool as applyPatchTool,
  _artifactFindTool as artifactFindTool,
  _artifactListTool as artifactListTool,
  _artifactReadTool as artifactReadTool,
  _artifactStatTool as artifactStatTool,
  _askUserTool as askUserTool,
  _codeintelDefinitionTool as codeintelDefinitionTool,
  _codeintelDependenciesTool as codeintelDependenciesTool,
  _codeintelImpactTool as codeintelImpactTool,
  _codeintelReferencesTool as codeintelReferencesTool,
  _codeintelSymbolsTool as codeintelSymbolsTool,
  _createSkillTool as createSkillTool,
  _editFileTool as editFileTool,
  _fileInfoTool as fileInfoTool,
  _finishRunTool as finishRunTool,
  _globTool as globTool,
  _grepTool as grepTool,
  _listDirTool as listDirTool,
  _readAndEditTool as readAndEditTool,
  _readFileTool as readFileTool,
  _reportProgressTool as reportProgressTool,
  _runCommandTool as runCommandTool,
  _scratchpadWriteTool as scratchpadWriteTool,
  _searchReplaceTool as searchReplaceTool,
  _skillTool as skillTool,
  _terminalCreateTool as terminalCreateTool,
  _terminalKillTool as terminalKillTool,
  _terminalListTool as terminalListTool,
  _terminalReadTool as terminalReadTool,
  _terminalSendTool as terminalSendTool,
  _terminalStatusTool as terminalStatusTool,
  _todoPatchTool as todoPatchTool,
  _todoReadTool as todoReadTool,
  _todoWriteTool as todoWriteTool,
  _writeFileTool as writeFileTool,
};

export const ALL_M1_TOOLS: readonly Tool[] = [
  _readFileTool,
  _writeFileTool,
  _editFileTool,
  _applyPatchTool,
  _listDirTool,
  _globTool,
  _grepTool,
  _fileInfoTool,
  _runCommandTool,
  _todoWriteTool,
  _todoPatchTool,
  _todoReadTool,
  _askUserTool,
  _finishRunTool,
  _artifactReadTool,
  _artifactListTool,
  _artifactStatTool,
  _artifactFindTool,
  _reportProgressTool,
  _scratchpadWriteTool,
  _codeintelSymbolsTool,
  _codeintelDefinitionTool,
  _codeintelReferencesTool,
  _codeintelDependenciesTool,
  _codeintelImpactTool,
  _terminalCreateTool,
  _terminalSendTool,
  _terminalReadTool,
  _terminalStatusTool,
  _terminalKillTool,
  _terminalListTool,
];

// A-2 / ADR-0023：retrieval_search 工具已落地；归 ALL_M3_TOOLS（语义通道属 M3 范畴）
//   但与 M3 记忆工具不冲突——ALL_M3_TOOLS 现包含 retrieval_search + memory_* 两类。
export const ALL_M3_TOOLS: readonly Tool[] = [..._ALL_MEMORY_TOOLS, _retrievalSearchTool];

// M5-04 checkpoint_* 工具集
export const ALL_M5_TOOLS: readonly Tool[] = [..._ALL_CHECKPOINT_TOOLS];

// DeepSeek Harness 式 Skills 工具（list / load / create）
export const ALL_SKILL_TOOLS: readonly Tool[] = [_skillTool, _createSkillTool];

// 皮肤系统工具（generate_skin / save_skin / list_skins / delete_skin）
export const ALL_SKIN_TOOLS_WRAPPED: readonly Tool[] = ALL_SKIN_TOOLS.map((t) => withRun(t));

// §10.6 v2 定时任务工具（schedule_create / list / update / delete / history）
export const ALL_SCHEDULE_TOOLS_WRAPPED: readonly Tool[] = ALL_SCHEDULE_TOOLS.map((t) =>
  withRun(t),
);

// 全部 builtin 工具 = M1 + M2 + M3 + M5 + Skills + Skin + Schedule 工具集合
export const ALL_TOOLS: readonly Tool[] = [
  ...ALL_M1_TOOLS,
  ...ALL_M3_TOOLS,
  ...ALL_M5_TOOLS,
  ...ALL_SKILL_TOOLS,
  ...ALL_SKIN_TOOLS_WRAPPED,
  ...ALL_SCHEDULE_TOOLS_WRAPPED,
];

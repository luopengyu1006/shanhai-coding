// 把全部 15 个 M1 工具聚合导出
// 同时给每个工具补一个 .run 便利方法（默认委托给 .execute），便于测试与未来调用。

import type { Tool, ToolExecutionContext, ToolResult } from '@shanhai/contracts';

export { CORE_M1_TOOL_NAMES } from '@shanhai/contracts';
export type {
  ArtifactListInput,
  ArtifactListOutput,
  ArtifactReadInput,
  ArtifactReadOutput,
  AskUserInput,
  AskUserOutput,
  FileInfoInput,
  FileInfoOutput,
  FinishRunInput,
  FinishRunOutput,
  GlobInput,
  GlobOutput,
  GrepInput,
  GrepOutput,
  ListDirInput,
  ListDirOutput,
  ReadFileInput,
  ReadFileOutput,
  ReportProgressInput,
  ReportProgressOutput,
  RunCommandInput,
  RunCommandOutput,
  ScratchpadWriteInput,
  ScratchpadWriteOutput,
  SearchReplaceInput,
  SearchReplaceOutput,
  TodoWriteInput,
  TodoWriteOutput,
  WriteFileInput,
  WriteFileOutput,
} from './checkpoint-tools.ts';
export { getReadTracker, markRead } from './core.ts';
export {
  ALL_MEMORY_TOOLS,
  MEMORY_TOOL_NAMES,
  memoryArchiveTool,
  memoryListTool,
  memoryPinTool,
  memoryPromoteTool,
  memoryRecallTool,
  memoryRejectTool,
  memoryRemoveTool,
  memoryUpdateTool,
  memoryWriteTool,
} from './fs-tools.ts';
export {
  ALL_CHECKPOINT_TOOLS,
  CHECKPOINT_TOOL_NAMES,
  checkpointCreateTool,
  checkpointDiffTool,
  checkpointListTool,
  checkpointRestoreTool,
} from './memory-tools.ts';

// 注：readFileTool / writeFileTool / ... 等在下方用 withRun 包过后再 export。

import { codeintelDependenciesTool, codeintelImpactTool } from './codeintel-deps-tools.ts';
import {
  codeintelDefinitionTool,
  codeintelReferencesTool,
  codeintelSymbolsTool,
} from './codeintel-tools.ts';
import {
  artifactListTool,
  artifactReadTool,
  fileInfoTool,
  globTool,
  grepTool,
  listDirTool,
  readFileTool,
  searchReplaceTool,
  writeFileTool,
} from './fs-tools.ts';
import {
  askUserTool,
  finishRunTool,
  reportProgressTool,
  runCommandTool,
  scratchpadWriteTool,
  todoWriteTool,
} from './shell-tools.ts';
import {
  terminalCreateTool,
  terminalKillTool,
  terminalReadTool,
  terminalSendTool,
  terminalStatusTool,
} from './terminal-tools.ts';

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
const _writeFileTool = withRun(writeFileTool);
const _searchReplaceTool = withRun(searchReplaceTool);
const _listDirTool = withRun(listDirTool);
const _globTool = withRun(globTool);
const _grepTool = withRun(grepTool);
const _fileInfoTool = withRun(fileInfoTool);
const _runCommandTool = withRun(runCommandTool);
const _todoWriteTool = withRun(todoWriteTool);
const _askUserTool = withRun(askUserTool);
const _finishRunTool = withRun(finishRunTool);
const _artifactReadTool = withRun(artifactReadTool);
const _artifactListTool = withRun(artifactListTool);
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

// Memory & checkpoint 工具集本身已定义为 Tool 类型，但其内部对象不显式带 run。
//   我们改写 ALL_MEMORY_TOOLS / ALL_CHECKPOINT_TOOLS 为包过 run 的版本。
const _ALL_MEMORY_TOOLS: readonly Tool[] = ALL_MEMORY_TOOLS.map((t) => withRun(t));
const _ALL_CHECKPOINT_TOOLS: readonly Tool[] = ALL_CHECKPOINT_TOOLS.map((t) => withRun(t));

// re-export 包过的版本给 tests
export {
  _artifactListTool as artifactListTool,
  _artifactReadTool as artifactReadTool,
  _askUserTool as askUserTool,
  _codeintelDefinitionTool as codeintelDefinitionTool,
  _codeintelDependenciesTool as codeintelDependenciesTool,
  _codeintelImpactTool as codeintelImpactTool,
  _codeintelReferencesTool as codeintelReferencesTool,
  _codeintelSymbolsTool as codeintelSymbolsTool,
  _fileInfoTool as fileInfoTool,
  _finishRunTool as finishRunTool,
  _globTool as globTool,
  _grepTool as grepTool,
  _listDirTool as listDirTool,
  _readFileTool as readFileTool,
  _reportProgressTool as reportProgressTool,
  _runCommandTool as runCommandTool,
  _scratchpadWriteTool as scratchpadWriteTool,
  _searchReplaceTool as searchReplaceTool,
  _terminalCreateTool as terminalCreateTool,
  _terminalKillTool as terminalKillTool,
  _terminalReadTool as terminalReadTool,
  _terminalSendTool as terminalSendTool,
  _terminalStatusTool as terminalStatusTool,
  _todoWriteTool as todoWriteTool,
  _writeFileTool as writeFileTool,
};

export const ALL_M1_TOOLS: readonly Tool[] = [
  _readFileTool,
  _writeFileTool,
  _searchReplaceTool,
  _listDirTool,
  _globTool,
  _grepTool,
  _fileInfoTool,
  _runCommandTool,
  _todoWriteTool,
  _askUserTool,
  _finishRunTool,
  _artifactReadTool,
  _artifactListTool,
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
];

// M3-18 memory_* 工具集
export const ALL_M3_TOOLS: readonly Tool[] = [..._ALL_MEMORY_TOOLS];

// M5-04 checkpoint_* 工具集
export const ALL_M5_TOOLS: readonly Tool[] = [..._ALL_CHECKPOINT_TOOLS];

// 全部 builtin 工具 = M1 + M2 + M3 + M5 工具集合
export const ALL_TOOLS: readonly Tool[] = [...ALL_M1_TOOLS, ...ALL_M3_TOOLS, ...ALL_M5_TOOLS];

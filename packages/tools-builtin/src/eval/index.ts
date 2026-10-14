// §19 / M5-?：eval 入口
//
// 暴露给 tools-builtin 外部使用：consumer 直接
//   import { ALL_EVAL_TASKS, aggregateScores, scoreTaskCallSequence, prepareTaskSandbox } from '@shanhai/tools-builtin/eval';
export * from './tasks.ts';
export * from './runner.ts';
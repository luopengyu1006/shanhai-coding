export {
  attachChrome,
  type ChromeEndpoint,
  fetchJsonVersion,
  findChromeExecutable,
  launchChrome,
  terminateChrome,
} from './cdp/chrome.ts';
export { CdpClient, CdpCommandError, type CdpEvent } from './cdp/client.ts';
export {
  BrowserPage,
  type BrowserPageOptions,
  type ClickAttempt,
  clickFallbackOrder,
  keyboardFallbackKey,
  type TargetSpec,
} from './cdp/page.ts';
export { type BrowserAgentConfig, defaultConfig, type LoadedConfig, loadConfig } from './config.ts';
export { Crawler, type CrawlReport } from './crawl/crawler.ts';
export {
  ProgramRunner,
  type RunErrorInfo,
  type RunReport,
  type StepReport,
} from './execution/runner.ts';
export {
  type ActionOutput,
  BrowserHost,
  type BrowserHostOptions,
  type FrameInfo,
  type SnapshotOutput,
  type StateSummary,
} from './host/browser-host.ts';
export { actionHash, LoopGuard } from './loop/guard.ts';
export {
  createState,
  describeMemory,
  enforceStateLimit,
  findOperation,
  findPath,
  findState,
  markDestructive,
  mergeOperations,
  recordTransition,
  upsertState,
} from './memory/graph.ts';
export {
  classifyOperation,
  isDestructiveOperation,
  isSensitiveOperation,
  MemoryLearner,
  type OperationRisk,
} from './memory/learner.ts';
export { MemoryStore, normalizeOrigin, validateMemory } from './memory/store.ts';
export type {
  AppState,
  OperationTemplate,
  PathEdge,
  StateMachineMemory,
  Transition,
} from './memory/types.ts';
export { emptyMemory } from './memory/types.ts';
export {
  fingerprintOf,
  normalizeNameForFingerprint,
  semanticSignature,
  signatureSimilarity,
  stateIdOf,
} from './perception/fingerprint.ts';
export { describeNode, formatDiff, formatSnapshot } from './perception/format.ts';
export { PROBE_RUNTIME_SOURCE, PROBE_RUNTIME_VERSION } from './perception/runtime-source.ts';
export type {
  BoundingBox,
  ProbeFrame,
  ProbeNode,
  ProbeResult,
  SettleResult,
  SnapshotView,
} from './perception/types.ts';
export {
  type CachedProgramEntry,
  isRepairClassFailure,
  ProgramCacheStore,
  resolveTaskCacheKey,
} from './planning/cache.ts';
export {
  normalizeSecretRef,
  type Program,
  type ProgramStep,
  parseProgram,
  programSchema,
  programStepSchema,
  taskSignatureOf,
} from './planning/program.ts';
export { UploadPolicy, type UploadViolation } from './security/upload-policy.ts';
export { UrlPolicy } from './security/url-policy.ts';
export { BrowserAgentError, isBrowserAgentError, toBrowserAgentError } from './util/errors.ts';
export { createLogger, type Logger } from './util/logger.ts';
export { REDACTED, Redactor } from './util/redact.ts';
export {
  createPlatformSecretStore,
  DeniedSecretStore,
  MemorySecretStore,
  type SecretStore,
  type SecretStoreFactoryOptions,
} from './vault/store.ts';
export { createMemoryVault, Vault } from './vault/vault.ts';

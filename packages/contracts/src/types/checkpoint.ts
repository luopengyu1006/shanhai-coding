import type { CheckpointId, IsoTimestamp } from './ids.ts';

export type CheckpointReason =
  | 'run_start'
  | 'before_write_batch'
  | 'before_dangerous'
  | 'manual'
  | 'periodic';

export interface Checkpoint {
  id: CheckpointId;
  projectKey: string;
  sessionId: string | null;
  runId: string | null;
  commitSha: string;
  reason: CheckpointReason;
  message: string;
  fileCount: number;
  sizeBytes: number;
  createdAt: IsoTimestamp;
  meta: Record<string, unknown>;
}

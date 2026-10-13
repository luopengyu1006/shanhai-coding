/**
 * useYoloSnapshotConsentChannel — 阶段 A.5
 * YOLO + Uncommitted snapshot + Embedding consent + channel status
 */
import { useAppContext } from './context.tsx';
import { requireAppContext } from './require-context.ts';
import {
  selectYoloSnapshotConsentChannel,
  type YoloSnapshotConsentChannelResult,
} from './selectors.ts';

export type { YoloSnapshotConsentChannelResult };

export function useYoloSnapshotConsentChannel(): YoloSnapshotConsentChannelResult {
  return selectYoloSnapshotConsentChannel(
    requireAppContext(useAppContext(), 'useYoloSnapshotConsentChannel'),
  );
}

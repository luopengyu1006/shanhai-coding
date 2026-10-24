// Mission（规格驱动开发）renderer 控制器
//
//   - 计划：shanhai.mission.plan（自动探测 AgentHub.md / DECISIONS.md / CHANGELOG.md）
//   - 执行：run（单任务 / 自动下一个）、batch（阶段 / 全部）
//   - 批准：approve（契约变更 / 阶段门禁待人审时）
//   - 报告：report（写 .shanhai/mission/report.md 并回传 Markdown）
//   - 过程事件：preload 的 onMissionEvent（shanhai.mission.event）
//
//   数据量小（单项目），直接用 useState，不引入 store；抽屉关闭时仍保持订阅。

import type {
  MissionAbortResult,
  MissionBatchParams,
  MissionBatchView,
  MissionDocsParams,
  MissionEventView,
  MissionHistoryView,
  MissionPickDocParams,
  MissionPickDocResult,
  MissionPlanView,
  MissionReportView,
  MissionRunParams,
  MissionRunView,
} from '@shanhai/contracts';
import { useCallback, useEffect, useRef, useState } from 'react';
import { createWindowBridge, type ShanhaiApi } from '../ipc/bridge.ts';

export type MissionHumanGateMode = 'inherit' | 'on' | 'off';

export interface MissionController {
  workspaceRoot: string | null;
  plan: MissionPlanView | null;
  loading: boolean;
  busyLabel: string | null;
  running: boolean;
  error: string | null;
  events: readonly MissionEventView[];
  lastRun: MissionRunView | MissionBatchView | null;
  report: MissionReportView | null;
  history: MissionHistoryView | null;
  historyLoading: boolean;
  humanGateMode: MissionHumanGateMode;
  specPath: string | null;
  decisionsPath: string | null;
  changelogPath: string | null;
  pendingTaskId: string | null;
  setHumanGateMode(mode: MissionHumanGateMode): void;
  onRefresh(): void;
  onRunNext(dryRun: boolean): void;
  onRunTask(taskId: string, dryRun: boolean): void;
  onRunPhase(phase: string, dryRun: boolean, maxTasks: number): void;
  onRunAll(dryRun: boolean, maxTasks: number): void;
  onApprove(): void;
  onAbort(): void;
  onReport(): void;
  onLoadHistory(): void;
  onPickDoc(kind: MissionPickDocParams['kind']): void;
  onClearEvents(): void;
}

const CH_PLAN = 'shanhai.mission.plan' as const;
const CH_RUN = 'shanhai.mission.run' as const;
const CH_BATCH = 'shanhai.mission.batch' as const;
const CH_APPROVE = 'shanhai.mission.approve' as const;
const CH_ABORT = 'shanhai.mission.abort' as const;
const CH_REPORT = 'shanhai.mission.report' as const;
const CH_HISTORY = 'shanhai.mission.history' as const;
const CH_PICK_DOC = 'shanhai.mission.pickDoc' as const;

const MAX_EVENTS = 200;

function rid(prefix: string): string {
  return `${prefix}-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
}

export function useMission(workspaceRoot: string | null, visible: boolean): MissionController {
  const [api] = useState<ShanhaiApi | null>(() => createWindowBridge());
  const [plan, setPlan] = useState<MissionPlanView | null>(null);
  const [loading, setLoading] = useState<boolean>(false);
  const [busyLabel, setBusyLabel] = useState<string | null>(null);
  const [running, setRunning] = useState<boolean>(false);
  const [error, setError] = useState<string | null>(null);
  const [events, setEvents] = useState<MissionEventView[]>([]);
  const [lastRun, setLastRun] = useState<MissionRunView | MissionBatchView | null>(null);
  const [report, setReport] = useState<MissionReportView | null>(null);
  const [history, setHistory] = useState<MissionHistoryView | null>(null);
  const [historyLoading, setHistoryLoading] = useState<boolean>(false);
  const [humanGateMode, setHumanGateMode] = useState<MissionHumanGateMode>('inherit');
  const [specPath, setSpecPath] = useState<string | null>(null);
  const [decisionsPath, setDecisionsPath] = useState<string | null>(null);
  const [changelogPath, setChangelogPath] = useState<string | null>(null);

  // 切换工作区时丢弃旧目录的在途响应，避免「旧目录三份文档」覆盖新目录
  const planSeq = useRef(0);
  const historySeq = useRef(0);
  const rootRef = useRef<string | null>(workspaceRoot);

  // 工作区变化：清空手动选择的文档 + 所有与旧目录绑定的视图/日志
  useEffect(() => {
    rootRef.current = workspaceRoot;
    // 使旧目录的在途请求立即失效
    planSeq.current += 1;
    historySeq.current += 1;
    setSpecPath(null);
    setDecisionsPath(null);
    setChangelogPath(null);
    setPlan(null);
    setHistory(null);
    setReport(null);
    setLastRun(null);
    setEvents([]);
    setError(null);
    setLoading(false);
    setHistoryLoading(false);
  }, [workspaceRoot]);

  const docs = useCallback(
    (): MissionDocsParams => ({
      ...(workspaceRoot !== null ? { workspaceRoot } : {}),
      ...(specPath !== null ? { specPath } : {}),
      ...(decisionsPath !== null ? { decisionsPath } : {}),
      ...(changelogPath !== null ? { changelogPath } : {}),
    }),
    [workspaceRoot, specPath, decisionsPath, changelogPath],
  );

  const refresh = useCallback(async (): Promise<void> => {
    const root = workspaceRoot;
    const seq = ++planSeq.current;
    if (api === null || root === null) {
      setPlan(null);
      return;
    }
    // 上一次计划属于别的目录 → 先清掉，避免加载期间仍显示旧目录内容
    setPlan((prev) => (prev !== null && prev.workspaceRoot !== root ? null : prev));
    setLoading(true);
    setError(null);
    try {
      const result = await invoke<MissionPlanView>(api, CH_PLAN, docs(), 'mission-plan');
      if (seq !== planSeq.current || root !== rootRef.current) return;
      setPlan(result);
    } catch (e) {
      if (seq !== planSeq.current || root !== rootRef.current) return;
      setError(errorText(e));
    } finally {
      if (seq === planSeq.current && root === rootRef.current) setLoading(false);
    }
  }, [api, workspaceRoot, docs]);

  useEffect(() => {
    if (!visible) return;
    void refresh();
  }, [visible, refresh]);

  useEffect(() => {
    if (api?.onMissionEvent === undefined) return;
    return api.onMissionEvent((event) => {
      setEvents((prev) => [...prev, event].slice(-MAX_EVENTS));
    });
  }, [api]);

  const runAction = useCallback(
    async (
      channel: typeof CH_RUN | typeof CH_BATCH | typeof CH_APPROVE,
      params: MissionRunParams | MissionBatchParams,
      label: string,
    ): Promise<void> => {
      if (api === null) {
        setError('桌面 IPC 未就绪');
        return;
      }
      const root = workspaceRoot;
      setBusyLabel(label);
      setRunning(true);
      setError(null);
      try {
        const result = await invoke<MissionRunView | MissionBatchView>(api, channel, params, label);
        // 运行期间用户切了工作区：不要把旧目录的结果画到新目录上
        if (root !== rootRef.current) return;
        setLastRun(result);
        setHistory(null);
        if ('dryRun' in result && result.dryRun) return;
        await refresh();
      } catch (e) {
        if (root !== rootRef.current) return;
        setError(errorText(e));
      } finally {
        setBusyLabel(null);
        setRunning(false);
      }
    },
    [api, refresh, workspaceRoot],
  );

  const loadHistory = useCallback(async (): Promise<void> => {
    const root = workspaceRoot;
    const seq = ++historySeq.current;
    if (api === null || root === null) {
      setHistory(null);
      return;
    }
    setHistoryLoading(true);
    setError(null);
    try {
      const result = await invoke<MissionHistoryView>(api, CH_HISTORY, docs(), 'mission-history');
      if (seq !== historySeq.current || root !== rootRef.current) return;
      setHistory(result);
    } catch (e) {
      if (seq !== historySeq.current || root !== rootRef.current) return;
      setError(errorText(e));
    } finally {
      if (seq === historySeq.current && root === rootRef.current) setHistoryLoading(false);
    }
  }, [api, workspaceRoot, docs]);

  const baseRunParams = useCallback(
    (dryRun: boolean): MissionRunParams => ({
      ...docs(),
      dryRun,
      humanGate: humanGateMode === 'inherit' ? null : humanGateMode === 'on',
    }),
    [docs, humanGateMode],
  );

  const pendingTaskId =
    plan?.tasks.find((task) => task.state?.pendingDecisionKind != null)?.id ?? null;

  return {
    workspaceRoot,
    plan,
    loading,
    busyLabel,
    running,
    error,
    events,
    lastRun,
    report,
    history,
    historyLoading,
    humanGateMode,
    specPath,
    decisionsPath,
    changelogPath,
    pendingTaskId,
    setHumanGateMode,
    onRefresh: () => {
      void refresh();
    },
    onRunNext: (dryRun) => {
      void runAction(CH_RUN, { ...baseRunParams(dryRun), taskId: null }, '执行下一任务');
    },
    onRunTask: (taskId, dryRun) => {
      void runAction(CH_RUN, { ...baseRunParams(dryRun), taskId }, `执行 ${taskId}`);
    },
    onRunPhase: (phase, dryRun, maxTasks) => {
      void runAction(
        CH_BATCH,
        { ...baseRunParams(dryRun), phase, all: false, maxTasks, parallel: 1 },
        `运行阶段 ${phase}`,
      );
    },
    onRunAll: (dryRun, maxTasks) => {
      void runAction(
        CH_BATCH,
        { ...baseRunParams(dryRun), phase: null, all: true, maxTasks, parallel: 1 },
        '连跑全部任务',
      );
    },
    onApprove: () => {
      if (pendingTaskId === null) {
        setError('当前没有待批准事项');
        return;
      }
      void runAction(CH_APPROVE, { ...baseRunParams(false), taskId: pendingTaskId }, '批准并续跑');
    },
    onAbort: () => {
      if (api === null) return;
      setError(null);
      void invoke<MissionAbortResult>(api, CH_ABORT, {}, 'mission-abort').catch((e: unknown) =>
        setError(errorText(e)),
      );
    },
    onReport: () => {
      if (api === null || workspaceRoot === null) return;
      setBusyLabel('生成报告');
      setError(null);
      void invoke<MissionReportView>(api, CH_REPORT, docs(), 'mission-report')
        .then((result) => setReport(result))
        .catch((e: unknown) => setError(errorText(e)))
        .finally(() => setBusyLabel(null));
    },
    onLoadHistory: () => {
      void loadHistory();
    },
    onPickDoc: (kind) => {
      if (api === null) return;
      const params: MissionPickDocParams = {
        kind,
        ...(workspaceRoot !== null ? { workspaceRoot } : {}),
      };
      void invoke<MissionPickDocResult>(api, CH_PICK_DOC, params, 'mission-pick')
        .then((result) => {
          if (result.cancelled || result.path === null) return;
          if (kind === 'spec') setSpecPath(result.path);
          else if (kind === 'decisions') setDecisionsPath(result.path);
          else setChangelogPath(result.path);
        })
        .catch((e: unknown) => setError(errorText(e)));
    },
    onClearEvents: () => setEvents([]),
  };
}

async function invoke<T>(
  api: ShanhaiApi,
  channel: Parameters<ShanhaiApi['invoke']>[0],
  params: unknown,
  requestId: string,
): Promise<T> {
  const envelope = await api.invoke(channel, params, rid(requestId));
  if (!envelope.ok) {
    throw new Error(envelope.error?.userMessage ?? `${channel} 调用失败`);
  }
  return envelope.result as T;
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

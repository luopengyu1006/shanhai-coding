// §Effort：思考深度档位的**唯一来源**（设置页 + 输入框共用同一份）
//
//   背景：思考深度（reasoning_effort）此前只在「设置 → 模型」面板里可选，
//   本模块把它抽出来，让输入框里模型名右边的下拉与设置页共享同一份档位表 ——
//   两处永远一致（同一个 catalog 条目的 effort 字段）。
//
//   协议：`reasoning_effort: 'max'`（顶层字符串，非对象）；省略时服务端按自身
//   默认档（max）处理。刻意**不提供**「关闭思考」选项 —— 服务端对
//   effort:'none' / thinking:disabled 一律返 400。

import { MODEL_EFFORT_VALUES, type ModelEffort } from '@shanhai/contracts';

/** 单个档位的展示信息（label = 落盘值本身，hint = 一句话说明）。 */
export interface EffortPreset {
  /** 下拉里展示的文案（与落盘值同形，便于排查模型卡 json）。 */
  label: string;
  /** 落盘值（catalog 条目的 effort 字段）。 */
  value: ModelEffort;
  /** 一句话说明（tooltip / 设置页提示）。 */
  hint: string;
}

/**
 * 档位表：顺序 = 由浅到深。
 *   刻意与 @shanhai/contracts 的 MODEL_EFFORT_VALUES 同序、同集合 ——
 *   契约层是「合法性判据」的权威来源，本表只补展示信息。
 */
export const EFFORT_PRESETS: ReadonlyArray<EffortPreset> = [
  { label: 'low', value: 'low', hint: '轻思考 —— 最快，思考最少' },
  { label: 'medium', value: 'medium', hint: '中等思考' },
  { label: 'high', value: 'high', hint: '深度思考' },
  { label: 'xhigh', value: 'xhigh', hint: '超深度思考' },
  { label: 'max', value: 'max', hint: '最强思考 —— 服务端缺省档位' },
];

/** 契约层的档位集合与本表漂移时的自检（抛错优于静默不一致）。 */
function assertPresetsMatchContract(): void {
  const table = EFFORT_PRESETS.map((p) => p.value);
  const contract = [...MODEL_EFFORT_VALUES];
  const same = table.length === contract.length && table.every((v, i) => v === contract[i]);
  if (!same) {
    throw new Error(
      `EFFORT_PRESETS 与 MODEL_EFFORT_VALUES 不一致：${table.join(',')} vs ${contract.join(',')}`,
    );
  }
}
assertPresetsMatchContract();

/**
 * 当前档位的一句话说明。
 *   effort=null（未设置）→ 提示「请求体不带 reasoning_effort」。
 */
export function effortHint(effort: ModelEffort | null): string {
  if (effort === null) {
    return '未设置 —— 请求体不带 reasoning_effort（服务端按 max 档）';
  }
  return EFFORT_PRESETS.find((p) => p.value === effort)?.hint ?? '';
}

/** 档位的展示文案（未设置 → 「默认」）。 */
export function effortLabel(effort: ModelEffort | null): string {
  if (effort === null) return '默认';
  return EFFORT_PRESETS.find((p) => p.value === effort)?.label ?? effort;
}

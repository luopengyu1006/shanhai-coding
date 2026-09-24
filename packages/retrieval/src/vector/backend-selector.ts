// SPEC §18.3 「降级原则」与 §3.2 包边界

//   selection:  优先 sqlite-vec（持久化 + KNN 加速），加载失败降级 cosine-js
//   selection:  整个 vector 模块对 caller 暴露「永远能用的 backend」，
//               选择失败细节通过 Result.err 传给上层（VectorBackendUnavailableError）

import {
  type Result,
  type VectorBackend,
  VectorBackendUnavailableError,
  type VectorIndexSpec,
} from '@shanhai/contracts';
import type { DbHandle } from '@shanhai/storage';
import { CosineFallbackBackend } from './cosine-backend.ts';
import { SqliteVecBackend } from './sqlite-vec-backend.ts';

export interface SelectBackendOptions {
  // 期望的后端配置（来自 §5.6.4 三向维度校验落库结果）
  spec: VectorIndexSpec;
  // 用于 sqlite-vec 的 db handle；不需要 cosine-js
  db?: DbHandle;
  // sqlite-vec loadable extension 路径；探测到不存在则降级
  extensionPath?: string;
  // 入口点，默认 sqlite3_vec_init
  entryPoint?: string;
}

export interface SelectedBackend {
  backend: VectorBackend;
  // 实际选用的后端 kind（与 spec.backend 可能不同——即降级）
  actualKind: 'sqlite-vec' | 'cosine-js';
  degraded: boolean;
  reason?: string;
}

export function selectVectorBackend(opts: SelectBackendOptions): Result<SelectedBackend> {
  if (opts.spec.backend === 'disabled') {
    return {
      ok: false,
      error: new VectorBackendUnavailableError({
        message: 'vector backend disabled by config',
        details: { spec: opts.spec },
      }),
    };
  }
  if (opts.spec.backend === 'sqlite-vec') {
    if (!opts.db || !opts.extensionPath) {
      // 配置说要 sqlite-vec 但缺 db / extension——降级 cosine-js 并标记
      const fb = new CosineFallbackBackend(opts.spec.dims);
      return {
        ok: true,
        value: {
          backend: fb,
          actualKind: 'cosine-js',
          degraded: true,
          reason: 'sqlite-vec requested but db/extension not provided',
        },
      };
    }
    const r = SqliteVecBackend.create({
      db: opts.db,
      extensionPath: opts.extensionPath,
      ...(opts.entryPoint !== undefined ? { entryPoint: opts.entryPoint } : {}),
      dims: opts.spec.dims,
    });
    if (r.ok) {
      return {
        ok: true,
        value: { backend: r.value, actualKind: 'sqlite-vec', degraded: false },
      };
    }
    // 加载/验证失败：降级 cosine-js 但把 reason 透传给上层（用于 UI 提示）
    const fb = new CosineFallbackBackend(opts.spec.dims);
    return {
      ok: true,
      value: {
        backend: fb,
        actualKind: 'cosine-js',
        degraded: true,
        reason: r.error.message,
      },
    };
  }
  // spec.backend === 'cosine-js'：直接构造
  const fb = new CosineFallbackBackend(opts.spec.dims);
  return {
    ok: true,
    value: { backend: fb, actualKind: 'cosine-js', degraded: false },
  };
}

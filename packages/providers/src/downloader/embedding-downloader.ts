// SPEC §5.6.5 / ADR-0027 — M6-04 Embedding 模型下载器（领域层）
//   按 EmbeddingModelSpec.artifacts 列表逐一调底层 Downloader 下载到 <modelDir>/。
//   每件下载：失败 → 返 err；全件下载成功 → 返 ok。
//   §15.5 隐私契约：传 Downloader 时必须显式 allowedHosts（默认白名单 huggingface.co）；
//     调用方需在 §15.5 测试白名单已登记的 host 上做"零外网"回退。

import type { EmbeddingModelSpec } from '@shanhai/contracts';
import { ConfigInvalidError, err, ok, type Result } from '@shanhai/contracts';
import type { Downloader, DownloadProgress, DownloadResult } from './downloader.ts';

export interface EmbeddingDownloaderOptions {
  modelDir: string;
  downloader: Downloader;
  // 单文件重试 baseline；缺省走底层 downloader 默认
  onProgress?: (e: EmbeddingDownloadProgress) => void;
  signal?: AbortSignal;
}

export interface EmbeddingDownloadProgress {
  file: string;
  filesDone: number;
  filesTotal: number;
  bytesDownloaded: number;
  bytesTotal: number | null;
  phase: 'idle' | 'downloading' | 'verifying' | 'done';
}

export interface EmbeddingDownloadResult {
  spec: EmbeddingModelSpec;
  modelDir: string;
  files: DownloadResult[];
}

export class EmbeddingDownloader {
  private readonly opts: EmbeddingDownloaderOptions;

  constructor(opts: EmbeddingDownloaderOptions) {
    this.opts = opts;
    if (!opts.downloader) {
      throw new ConfigInvalidError({
        message: 'EmbeddingDownloader: downloader is required',
      });
    }
  }

  async downloadModel(spec: EmbeddingModelSpec): Promise<Result<EmbeddingDownloadResult>> {
    if (spec.runtime !== 'onnx') {
      return err(
        new ConfigInvalidError({
          message: `EmbeddingDownloader: spec.runtime must be 'onnx', got ${spec.runtime}`,
          details: { specId: spec.id, runtime: spec.runtime },
        }),
      );
    }
    if (!Array.isArray(spec.artifacts) || spec.artifacts.length === 0) {
      return err(
        new ConfigInvalidError({
          message: `EmbeddingDownloader: spec.artifacts is empty; nothing to download`,
          details: { specId: spec.id },
        }),
      );
    }

    const files: DownloadResult[] = [];
    const filesTotal = spec.artifacts.length;
    for (let i = 0; i < spec.artifacts.length; i += 1) {
      const artifact = spec.artifacts[i];
      if (!artifact) continue;
      const destPath = `${this.opts.modelDir}/${artifact.file}`;
      const result = await this.opts.downloader.download({
        url: artifact.url,
        destPath,
        expectedSha256: artifact.sha256,
        ...(this.opts.signal ? { signal: this.opts.signal } : {}),
      });
      if (!result.ok) {
        return err(result.error);
      }
      files.push(result.value);
      const last = result.value;
      this.opts.onProgress?.({
        file: artifact.file,
        filesDone: i + 1,
        filesTotal,
        bytesDownloaded: last.bytes,
        bytesTotal: artifact.sizeBytes > 0 ? artifact.sizeBytes : null,
        phase: 'done',
      });
    }

    return ok({ spec, modelDir: this.opts.modelDir, files });
  }
}

export function createEmbeddingDownloader(opts: EmbeddingDownloaderOptions): EmbeddingDownloader {
  return new EmbeddingDownloader(opts);
}

// re-export 为 caller 提供单文件进度回调签名
export type { DownloadProgress };

#!/usr/bin/env tsx

// M0-14 阶段只放出 download-binaries 的接口与 manifest 解析骨架。
// 真实下载放在 M6 与 ripgrep 资源打包同步，避免将 github releases 写入 §15.5
// 隐私断言白名单。运行此脚本会明确报 "not yet implemented"。

import { err, InternalError, type Result } from '@shanhai/contracts';
import { isMainModule } from './is-main-module';

export interface DownloadRequest {
  url: string;
  destPath: string;
  expectedSha256: string;
  signal?: AbortSignal;
}

export interface Downloader {
  download(req: DownloadRequest): Promise<Result<{ bytes: number; sha256: string }>>;
}

export const NOOP_DOWNLOADER: Downloader = {
  async download(_req: DownloadRequest): Promise<Result<{ bytes: number; sha256: string }>> {
    return err(
      new InternalError({
        message: 'binary downloader is M6 work',
        userMessage: '尚未实现，详见 M0-14',
      }),
    );
  },
};

export function buildManifestEntry(req: DownloadRequest): {
  url: string;
  sha256: string;
  dest: string;
} {
  return { url: req.url, sha256: req.expectedSha256, dest: req.destPath };
}

if (isMainModule(import.meta.url, process.argv[1])) {
  console.error('download-binaries: not yet implemented（M0-14 骨架，真实下载见 M6-02 / M6-03）');
  process.exit(1);
}

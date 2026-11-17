import { existsSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve } from 'node:path';
import { BrowserAgentError } from '../util/errors.ts';

export interface UploadViolation {
  file: string;
  reason: string;
}

/**
 * 上传白名单（方案 §13）：
 *  - `security.allowedUploadDirs` 为空 → 一律拒绝（默认关闭上传是安全默认值）；
 *  - 只允许真实路径落在白名单目录内的普通文件；
 *  - 用 realpath 解析符号链接，防止借链接逃逸到白名单之外；
 *  - Windows 下路径比较不区分大小写。
 */
export class UploadPolicy {
  private readonly allowedDirs: readonly string[];

  constructor(allowedDirs: readonly string[]) {
    this.allowedDirs = allowedDirs.map((dir) => normalizePath(resolve(dir)));
  }

  get enabled(): boolean {
    return this.allowedDirs.length > 0;
  }

  assertAllowed(files: readonly string[]): void {
    if (files.length === 0) {
      throw new BrowserAgentError('UPLOAD_BLOCKED', '上传文件列表为空');
    }
    if (!this.enabled) {
      throw new BrowserAgentError(
        'UPLOAD_BLOCKED',
        'security.allowedUploadDirs 未配置任何目录，已拒绝上传。请先在 browser.json 的 security.allowedUploadDirs 中显式声明允许上传的目录。',
      );
    }

    const violations: UploadViolation[] = [];
    for (const file of files) {
      const trimmed = file.trim();
      if (trimmed.length === 0) {
        violations.push({ file, reason: '空路径' });
        continue;
      }
      const absolute = resolve(trimmed);
      if (!existsSync(absolute) || !statSync(absolute).isFile()) {
        violations.push({ file: absolute, reason: '文件不存在或不是普通文件' });
        continue;
      }
      let real: string;
      try {
        real = normalizePath(realpathSync(absolute));
      } catch {
        violations.push({ file: absolute, reason: '无法解析真实路径（符号链接损坏？）' });
        continue;
      }
      const inside = this.allowedDirs.some((dir) => isInside(real, dir));
      if (!inside) {
        violations.push({
          file: absolute,
          reason: `不在允许上传的目录内（allowedUploadDirs: ${this.allowedDirs.join(', ')}）`,
        });
      }
    }

    if (violations.length > 0) {
      throw new BrowserAgentError(
        'UPLOAD_BLOCKED',
        `上传被拒绝：${violations.length} 个文件不符合白名单`,
        { details: { violations } },
      );
    }
  }
}

function normalizePath(path: string): string {
  return process.platform === 'win32' ? path.toLowerCase() : path;
}

function isInside(child: string, parent: string): boolean {
  const rel = relative(parent, child);
  return rel.length > 0 && !rel.startsWith('..') && !isAbsolute(rel);
}

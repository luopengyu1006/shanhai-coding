// L6.1.b / ADR-0036 §2.2 — baseline 读写层
//   把 fs / git / process 副作用从 baseline.ts（纯函数）剥离到本文件。
//
// 纪律（§0.1 硬规则 9）：
//   - 不静默降级：readBaselineJson 抛错时由 CLI 顶层捕获（exit 3）
//   - writeBaselineJson 总是 atomic：先写 <path>.tmp，再 rename
//   - readBaselineJson 拒绝 schemaVersion != 1（fail loud，不兼容未来 unknown 版本）
import { execFileSync } from 'node:child_process';
import { promises as fs } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { BASELINE_SCHEMA_VERSION, type BaselineReport } from './baseline.ts';

export class BaselineConfigError extends Error {
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'BaselineConfigError';
  }
}

export class BaselineFormatError extends Error {
  constructor(
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
    this.name = 'BaselineFormatError';
  }
}

/**
 * Read & validate a baseline file from disk.
 *   - file missing → BaselineFormatError
 *   - JSON parse error → BaselineFormatError
 *   - schemaVersion mismatch → BaselineFormatError (fail loud per §0.1 硬规则 9)
 */
export async function readBaselineJson(path: string): Promise<BaselineReport> {
  let raw: string;
  try {
    raw = await fs.readFile(path, 'utf-8');
  } catch (err) {
    throw new BaselineFormatError(`failed to read baseline file: ${path}`, { cause: err });
  }
  let data: unknown;
  try {
    data = JSON.parse(raw);
  } catch (err) {
    throw new BaselineFormatError(`baseline file is not valid JSON: ${path}`, { cause: err });
  }
  return assertBaselineShape(data, path);
}

/**
 * Atomic write: tmp + rename. Caller can rely on the file either being
 * complete-and-valid or absent.
 */
export async function writeBaselineJson(path: string, report: BaselineReport): Promise<void> {
  await fs.mkdir(dirname(path), { recursive: true });
  const tmp = join(dirname(path), `.${basename(path)}.tmp.${process.pid}`);
  await fs.writeFile(tmp, `${JSON.stringify(report, null, 2)}\n`, 'utf-8');
  await fs.rename(tmp, path);
}

/**
 * Try `git rev-parse HEAD` from cwd. Returns '<unknown>' on any failure
 * (not a git repo, no commits, git not installed).
 * Never throws.
 */
export function readCommitSha(cwd: string): string {
  try {
    const out = execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf-8' });
    return out.trim();
  } catch {
    return '<unknown>';
  }
}

function assertBaselineShape(data: unknown, path: string): BaselineReport {
  if (typeof data !== 'object' || data === null) {
    throw new BaselineFormatError(`baseline file root is not an object: ${path}`);
  }
  const obj = data as Record<string, unknown>;
  if (obj['schemaVersion'] !== BASELINE_SCHEMA_VERSION) {
    throw new BaselineFormatError(
      `unsupported schemaVersion: got ${JSON.stringify(obj['schemaVersion'])}, expected ${BASELINE_SCHEMA_VERSION} — refusing to read ${path}`,
    );
  }
  for (const key of ['capturedAt', 'commitSha', 'byFixture', 'byCategory', 'total']) {
    if (!(key in obj)) {
      throw new BaselineFormatError(`baseline file missing required key: ${key}`);
    }
  }
  if (typeof obj['capturedAt'] !== 'string' || typeof obj['commitSha'] !== 'string') {
    throw new BaselineFormatError(`baseline capturedAt/commitSha must be strings`);
  }
  // Deep trust the shape after the strict version check; the public type is `BaselineReport`.
  return data as BaselineReport;
}

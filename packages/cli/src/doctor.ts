// SPEC §11.7 + §19 M5-14 — shanhai doctor 真探测（v1.43）
//   替换 PROGRESS §15.5 / §21 旧版硬编码 ok:true 的占位实现：
//     1) git --version   真 spawn；解析 major.minor
//     2) rg --version    真 spawn（资源已 A-1 接真）；解析 major.minor
//     3) node 版本       仍走 process.versions.node（已知）
//     4) cwd             statSync 可读
//     5) dataDir         mkdir -p + writeFileSync 探针
//     6) secrets.json    若存在 → 二次加载；不存在 → ok skipped（合法）
//     7) sqlite          openDb readonly + SELECT 1
//     8) provider        调 OpenAiCompatibleProvider.listModels()（不真发请求也能容忍失败，
//                        因为 listModels 失败也属可恢复 —— 但 ECONNREFUSED / 401 仍报 fail）
//
//   退出码（§17.2）：
//     任一 ok=false → EXIT.ENV_HEALTH (11)
//     dry-run=true  → 仍返 11，但调用方知道无副作用
//
//   设计要点（保持 §0.1 硬规则 10）：
//     - 不阻塞主流程：单 check 异常 → 该行 detail 含错误信息，其它行继续
//     - 不引入网络探测 dep；OpenAiCompatibleProvider 已用 undici
//     - 不写盘：dryRun=true 时不开 DB / secrets.json

import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { locateGit } from '@shanhai/guard';
import { locateRipgrep } from '@shanhai/retrieval';
import { loadConfig, resolveEffectiveProfile } from './config.ts';

// ─── 公共类型 ──────────────────────────────────
export interface DoctorCheck {
  name: string;
  ok: boolean;
  detail: string;
  fix?: string;
  /**
   * 'warn' = 不影响可用性的降级项（如未安装 git：仅失去文件级回退）。
   * 不计入失败数，也不会把退出码变成 11。
   */
  severity?: 'warn';
}

export interface DoctorReport {
  dryRun: boolean;
  checks: DoctorCheck[];
  summary: { total: number; ok: number; failed: number };
}

// ─── 入口 ──────────────────────────────────
export async function runDoctor(input: { dryRun: boolean; cwd: string; dataDir: string }): Promise<{
  report: DoctorReport;
  exitCode: 0 | 11;
}> {
  const checks: DoctorCheck[] = [];

  // 1. node 版本（已知）
  checks.push(checkNodeVersion());

  // 2. cwd 可读
  checks.push(checkCwdReadable(input.cwd));

  // 3. git --version（real spawn；非阻塞）
  checks.push(await checkGit());

  // 4. rg --version（real spawn；优先 well-known，再 PATH）
  checks.push(await checkRipgrep());

  // 5. dataDir 可写（dry-run 时跳过写探针）
  checks.push(checkDataDirWritable(input.dataDir, input.dryRun));

  // 6. sqlite 探测（dry-run 时跳过）
  checks.push(await checkSqlite(input.dataDir, input.dryRun));

  // 7. secrets.json 可解密（dry-run 时跳过读）
  checks.push(await checkSecretsReadable(input.dataDir, input.dryRun));

  // 8. provider 连通性（仅当 profile 为 openai_compatible 且 apiKey 存在）
  checks.push(await checkProvider(input.dryRun));

  const failed = checks.filter((c) => !c.ok && c.severity !== 'warn').length;
  const report: DoctorReport = {
    dryRun: input.dryRun,
    checks,
    summary: { total: checks.length, ok: checks.length - failed, failed },
  };
  return { report, exitCode: failed === 0 ? 0 : 11 };
}

// ─── 实现 8 项 ──────────────────────────────────

function checkNodeVersion(): DoctorCheck {
  const major = Number(process.versions.node.split('.')[0]);
  return {
    name: 'node-version',
    ok: major >= 22,
    detail: `${process.versions.node} (要求 >=22)`,
    ...(major < 22 ? { fix: '升级 Node 到 22 LTS 或更新' } : {}),
  };
}

function checkCwdReadable(cwd: string): DoctorCheck {
  try {
    const stat = statSync(cwd);
    if (!stat.isDirectory()) {
      return {
        name: 'cwd-readable',
        ok: false,
        detail: `${cwd} 不是目录`,
        fix: '把 --cwd 指向一个存在的目录',
      };
    }
    return { name: 'cwd-readable', ok: true, detail: cwd };
  } catch (e) {
    return {
      name: 'cwd-readable',
      ok: false,
      detail: `${cwd} 不可读：${(e as Error).message}`,
      fix: '检查路径是否存在 / 权限是否足够',
    };
  }
}

function checkGit(): Promise<DoctorCheck> {
  // 与运行时同一套定位逻辑：SHANHAI_GIT_PATH > PATH > 平台 well-known。
  const located = locateGit();
  if (!located.ok) {
    // git 已从硬依赖降级为可选增强（缺失时只有提示词回退）：
    //   记 warn，不拉红 doctor / 不影响退出码。
    return Promise.resolve({
      name: 'git',
      ok: false,
      severity: 'warn',
      detail: '未找到 git：文件级回退不可用，已降级为仅提示词回退',
      fix: '安装 git（https://git-scm.com/downloads），或设置 SHANHAI_GIT_PATH 指向 git 可执行文件',
    });
  }
  const { binaryPath, source } = located.value;
  return new Promise<DoctorCheck>((resolve) => {
    const proc = spawn(binaryPath, ['--version'], { stdio: 'pipe', windowsHide: true });
    let out = '';
    proc.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
    });
    proc.on('error', (e) => {
      resolve({
        name: 'git',
        ok: false,
        severity: 'warn',
        detail: `git 无法启动（${source}）：${e.message}`,
        fix: '确认该文件可执行；或设置 SHANHAI_GIT_PATH 指向正确的 git',
      });
    });
    proc.on('close', (code) => {
      if (code !== 0 || out.length === 0) {
        resolve({
          name: 'git',
          ok: false,
          severity: 'warn',
          detail: `git --version 退出码 ${code}；stdout 空`,
          fix: '确认 git 可执行；或设置 SHANHAI_GIT_PATH 指向正确的 git',
        });
        return;
      }
      // "git version 2.42.0.windows.2"
      const m = /git version (\d+\.\d+)/.exec(out.trim());
      if (!m) {
        resolve({
          name: 'git',
          ok: false,
          severity: 'warn',
          detail: `git --version 输出无法解析：${out.trim()}`,
        });
        return;
      }
      resolve({ name: 'git', ok: true, detail: `git version ${m[1]} (from ${source})` });
    });
    // 2s 超时：避免卡住整个 doctor
    setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({
        name: 'git',
        ok: false,
        severity: 'warn',
        detail: 'git --version 2s 超时',
        fix: '检查 antimalware 是否拦截 spawn',
      });
    }, 2000);
  });
}

function checkRipgrep(): Promise<DoctorCheck> {
  // 与运行时同一套定位逻辑：SHANHAI_RG_PATH（桌面端会指向随包 resources/bin/rg）> 平台 well-known > PATH
  const located = locateRipgrep();
  if (!located.ok) {
    return Promise.resolve({
      name: 'ripgrep',
      ok: false,
      detail: located.error.message,
      fix: '安装 ripgrep（https://github.com/BurntSushi/ripgrep/releases），或设置 SHANHAI_RG_PATH 指向 rg 可执行文件；桌面端会自动使用 resources/bin/rg',
    });
  }
  const { binaryPath, source } = located.value;
  return new Promise<DoctorCheck>((resolve) => {
    const proc = spawn(binaryPath, ['--version'], { stdio: 'pipe', windowsHide: true });
    let out = '';
    const timer = setTimeout(() => {
      try {
        proc.kill();
      } catch {
        // ignore
      }
      resolve({
        name: 'ripgrep',
        ok: false,
        detail: `${binaryPath} --version 2s 超时`,
        fix: '检查 antimalware 是否拦截 spawn，或换一个 rg 二进制',
      });
    }, 2000);
    const finish = (check: DoctorCheck): void => {
      clearTimeout(timer);
      resolve(check);
    };
    proc.stdout?.on('data', (d: Buffer) => {
      out += d.toString('utf-8');
    });
    proc.on('error', (e) => {
      finish({
        name: 'ripgrep',
        ok: false,
        detail: `rg 无法执行（${binaryPath}）：${e.message}`,
        fix: '确认该文件可执行；或设置 SHANHAI_RG_PATH 指向正确的 rg',
      });
    });
    proc.on('close', (code) => {
      if (code !== 0 || out.length === 0) {
        finish({
          name: 'ripgrep',
          ok: false,
          detail: `rg --version 退出码 ${code}；stdout 空（${binaryPath}）`,
        });
        return;
      }
      // "ripgrep 14.1.0\n\n..."
      const m = /^ripgrep (\d+\.\d+)/.exec(out.trim());
      if (!m) {
        finish({
          name: 'ripgrep',
          ok: false,
          detail: `rg --version 输出无法解析：${out.trim()}`,
        });
        return;
      }
      finish({ name: 'ripgrep', ok: true, detail: `ripgrep ${m[1]} (${source}: ${binaryPath})` });
    });
  });
}

function checkDataDirWritable(dataDir: string, dryRun: boolean): DoctorCheck {
  try {
    mkdirSync(dataDir, { recursive: true });
    if (dryRun) {
      return { name: 'data-dir', ok: true, detail: `${dataDir} (dry-run；未写探针)` };
    }
    const probe = join(dataDir, '.shanhai-doctor-probe');
    writeFileSync(probe, 'ok', 'utf-8');
    return { name: 'data-dir', ok: true, detail: dataDir };
  } catch (e) {
    return {
      name: 'data-dir',
      ok: false,
      detail: `${dataDir} 不可写：${(e as Error).message}`,
      fix: '检查路径权限，或用 --data-dir 指向可写位置',
    };
  }
}

async function checkSqlite(dataDir: string, dryRun: boolean): Promise<DoctorCheck> {
  if (dryRun) {
    return { name: 'sqlite', ok: true, detail: '(dry-run；未开 DB)' };
  }
  const dbPath = join(dataDir, 'shanhai.db');
  if (!existsSync(dbPath)) {
    return {
      name: 'sqlite',
      ok: false,
      detail: `${dbPath} 不存在`,
      fix: '先跑一次 `shanhai run <prompt>` 触发 migrations',
    };
  }
  try {
    const { openDb, closeDb } = await import('@shanhai/storage');
    const db = openDb({ readonly: true, filePath: dbPath });
    try {
      const row = db.prepare('SELECT 1 AS one').get() as { one: number } | undefined;
      if (row?.one !== 1) {
        return {
          name: 'sqlite',
          ok: false,
          detail: `${dbPath} 探针返回非 1：${JSON.stringify(row)}`,
        };
      }
      return { name: 'sqlite', ok: true, detail: dbPath };
    } finally {
      closeDb(db);
    }
  } catch (e) {
    return {
      name: 'sqlite',
      ok: false,
      detail: `打开 sqlite 失败：${(e as Error).message}`,
      fix: '检查 better-sqlite3 原生模块加载；必要时 pnpm rebuild better-sqlite3',
    };
  }
}

async function checkSecretsReadable(dataDir: string, dryRun: boolean): Promise<DoctorCheck> {
  // §11.6：secrets.json 是被 createLocalSecretStore 加密的 JSON。
  //   验证"可解密"需要密码（~/.shanhai/secret.key 默认）。
  //   这里只做"JSON 结构合法 + schema 字段齐全"的轻校验；
  //   AES-GCM 真解密由 §11.6 secret list 走 OpenAiCompatibleProvider 调用时真触发。
  const secretFile = join(dataDir, 'secrets.json');
  if (!existsSync(secretFile)) {
    return {
      name: 'secrets',
      ok: true,
      detail: `${secretFile} 不存在（合法；user 未用 secret set 持久化任何密钥）`,
    };
  }
  if (dryRun) {
    return { name: 'secrets', ok: true, detail: `${secretFile} (dry-run；未读)` };
  }
  try {
    const raw = readFileSync(secretFile, 'utf-8');
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed) && (typeof parsed !== 'object' || parsed === null)) {
      return {
        name: 'secrets',
        ok: false,
        detail: `${secretFile} 不是数组 / 对象结构`,
        fix: '删除或恢复 ~/.shanhai/secrets.json',
      };
    }
    return { name: 'secrets', ok: true, detail: `${secretFile} 结构合法` };
  } catch (e) {
    return {
      name: 'secrets',
      ok: false,
      detail: `${secretFile} 解析失败：${(e as Error).message}`,
      fix: '若文件被损坏，恢复备份或重新 `shanhai secret set`',
    };
  }
}

async function checkProvider(dryRun: boolean): Promise<DoctorCheck> {
  if (dryRun) {
    return {
      name: 'provider',
      ok: true,
      detail: '(dry-run；未发网络请求)',
    };
  }
  const config = loadConfig();
  const resolved = resolveEffectiveProfile(config);
  // env 覆盖（同 §24.2 优先级链）
  const envKey = process.env['OPENAI_API_KEY'];
  const envBase = process.env['OPENAI_BASE_URL'];
  const apiKey = envKey !== undefined && envKey.length > 0 ? envKey : resolved.profile.apiKey;
  const baseUrl = envBase ?? resolved.profile.baseUrl;
  const model = process.env['OPENAI_MODEL'] ?? resolved.profile.model;

  if (resolved.profile.provider === 'mock' || apiKey === null) {
    return {
      name: 'provider',
      ok: true,
      detail: 'mock 模式：无 apiKey；shanhai run 走 MultiRoundMockProvider',
    };
  }
  // openai_compatible + 有 apiKey → 真发 listModels（用 §18.5 / M0-16 包裹 5s 超时）
  try {
    const { OpenAiCompatibleProvider } = await import('@shanhai/providers');
    const { asProviderId } = await import('@shanhai/contracts');
    const provider = new OpenAiCompatibleProvider({
      config: {
        id: asProviderId('openai'),
        kind: 'openai_compatible',
        baseUrl,
        apiKey,
        enabled: true,
        createdAt: new Date().toISOString() as never,
        updatedAt: new Date().toISOString() as never,
      },
      modelId: model,
    });
    const start = Date.now();
    const models = await Promise.race([
      provider.listModels(),
      new Promise<never>((_, rej) => setTimeout(() => rej(new Error('listModels 5s 超时')), 5000)),
    ]);
    const latencyMs = Date.now() - start;
    return {
      name: 'provider',
      ok: true,
      detail: `OPENAI_API_KEY 已设置（${baseUrl}；${latencyMs}ms；${models.length} models）`,
    };
  } catch (e) {
    return {
      name: 'provider',
      ok: false,
      detail: `${baseUrl} 连通失败：${(e as Error).message}`,
      fix: '检查 apiKey / baseUrl / 网络可达性；确认 OPENAI_API_KEY 与 OPENAI_BASE_URL env 设置正确',
    };
  }
}

// 防止 doctor.ts 引入却未用
export const _doctorUnusedFinger = {} as const;

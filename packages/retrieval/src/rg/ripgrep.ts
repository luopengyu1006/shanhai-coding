import { existsSync } from 'node:fs';
import { err, ok, type Result, RgNotFoundError } from '@shanhai/contracts';

export type RgPlatform =
  | 'linux-x64'
  | 'linux-arm64'
  | 'darwin-x64'
  | 'darwin-arm64'
  | 'win32-x64'
  | 'win32-arm64';

export interface RgLocation {
  binaryPath: string;
  version: string;
  source: 'env' | 'well-known' | 'fallback';
}

export interface RgLocatorOptions {
  envVar?: string;
  wellKnownPaths?: string[];
  minSupportedVersion?: string;
}

export function detectPlatform(): RgPlatform {
  const platform = process.platform;
  const arch = process.arch;
  if (platform === 'win32') return arch === 'arm64' ? 'win32-arm64' : 'win32-x64';
  if (platform === 'darwin') return arch === 'arm64' ? 'darwin-arm64' : 'darwin-x64';
  return arch === 'arm64' ? 'linux-arm64' : 'linux-x64';
}

export function rgBinaryName(platform: RgPlatform): string {
  return platform.startsWith('win32') ? 'rg.exe' : 'rg';
}

export function defaultWellKnownPaths(platform: RgPlatform): string[] {
  const exe = rgBinaryName(platform);
  const candidates: Record<RgPlatform, string[]> = {
    'linux-x64': ['/usr/bin/rg', '/usr/local/bin/rg'],
    'linux-arm64': ['/usr/bin/rg', '/usr/local/bin/rg'],
    'darwin-x64': ['/opt/homebrew/bin/rg', '/usr/local/bin/rg'],
    'darwin-arm64': ['/opt/homebrew/bin/rg', '/usr/local/bin/rg'],
    'win32-x64': [
      `${process.env['LOCALAPPDATA'] ?? 'C:\\Users\\Default\\AppData\\Local'}\\shanhai\\bin\\${exe}`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Ripgrep\\${exe}`,
    ],
    'win32-arm64': [
      `${process.env['LOCALAPPDATA'] ?? 'C:\\Users\\Default\\AppData\\Local'}\\shanhai\\bin\\${exe}`,
      `${process.env['ProgramFiles'] ?? 'C:\\Program Files'}\\Ripgrep\\${exe}`,
    ],
  };
  return candidates[platform];
}

export function locateRipgrep(opts: RgLocatorOptions = {}): Result<RgLocation> {
  const envVar = opts.envVar ?? 'SHANHAI_RG_PATH';
  const fromEnv = process.env[envVar];
  if (fromEnv && existsSync(fromEnv)) {
    return ok({ binaryPath: fromEnv, version: 'unknown', source: 'env' });
  }
  const platform = detectPlatform();
  for (const p of opts.wellKnownPaths ?? defaultWellKnownPaths(platform)) {
    if (existsSync(p)) return ok({ binaryPath: p, version: 'unknown', source: 'well-known' });
  }
  return err(
    new RgNotFoundError({ message: 'ripgrep binary not found', userMessage: '未找到 ripgrep' }),
  );
}

export interface RgSearchOpts {
  pattern: string;
  paths: string[];
  glob?: string[];
  caseInsensitive?: boolean;
  maxResults?: number;
}

export interface RgHit {
  file: string;
  line: number;
  column: number;
  text: string;
}

export interface RgAdapter {
  locate(): Promise<Result<RgLocation>>;
  search(opts: RgSearchOpts): Promise<AsyncIterable<RgHit>>;
  version(): Promise<string>;
}

export interface RgAdapterFactory {
  create(opts?: RgLocatorOptions): RgAdapter;
}

export const NOOP_RG_ADAPTER_FACTORY: RgAdapterFactory = {
  create() {
    return {
      async locate() {
        return locateRipgrep();
      },
      search(): Promise<AsyncIterable<RgHit>> {
        async function* gen(): AsyncGenerator<RgHit, void, unknown> {
          // M0-14 deliberately yields no hits; real binary invocation lands in M6.
        }
        return Promise.resolve(gen());
      },
      async version() {
        return '0.0.0-placeholder';
      },
    };
  },
};

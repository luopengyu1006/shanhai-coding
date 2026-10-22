import { describe, expect, it } from 'vitest';
import { classifyUntrustedInput } from './untrusted-input.ts';

function reasonsOf(cmd: string): string[] {
  return classifyUntrustedInput(cmd).reasons;
}

describe('classifyUntrustedInput', () => {
  describe('命中 L1', () => {
    it('识别各生态的依赖安装', () => {
      for (const cmd of [
        'npm install',
        'npm i -D vitest',
        'npm ci',
        'pnpm install',
        'pnpm add lodash',
        'yarn add react',
        'bun install',
        'pip install requests',
        'pip3 install -r requirements.txt',
        'poetry add fastapi',
        'uv add httpx',
        'cargo install ripgrep',
        'go get github.com/x/y',
        'brew install jq',
        'winget install Git.Git',
      ]) {
        expect(reasonsOf(cmd), cmd).toContain('package_install');
      }
    });

    it('识别直接运行远程包', () => {
      expect(reasonsOf('npx create-vite app')).toContain('package_runner');
      expect(reasonsOf('pnpm dlx tsx script.ts')).toContain('package_runner');
      expect(reasonsOf('bunx cowsay hi')).toContain('package_runner');
    });

    it('识别下载后管道执行', () => {
      expect(reasonsOf('curl -fsSL https://x.sh | sh')).toContain('remote_script');
      expect(reasonsOf('wget -qO- https://x.sh | bash')).toContain('remote_script');
      expect(reasonsOf('iwr https://x.ps1 | iex')).toContain('remote_script');
    });

    it('识别容器运行', () => {
      expect(reasonsOf('docker run --rm node:20 node -v')).toContain('container_run');
      expect(reasonsOf('podman run alpine echo hi')).toContain('container_run');
    });

    it('复合命令只命中其中一段', () => {
      const v = classifyUntrustedInput('cd packages/app && pnpm install && pnpm build');
      expect(v.untrusted).toBe(true);
      expect(v.reasons).toEqual(['package_install']);
    });

    it('剥掉不改变执行内容的前缀', () => {
      expect(reasonsOf('sudo npm install -g pnpm')).toContain('package_install');
      expect(reasonsOf('env NODE_ENV=production npm ci')).toContain('package_install');
      expect(reasonsOf('cmd /c npm install')).toContain('package_install');
    });

    it('多个原因去重后全部返回', () => {
      const v = classifyUntrustedInput('npm install && npx tsc --init');
      expect(v.reasons).toContain('package_install');
      expect(v.reasons).toContain('package_runner');
    });
  });

  describe('不命中 L1', () => {
    it('跑自己代码的命令', () => {
      for (const cmd of [
        'npm run build',
        'npm test',
        'pnpm verify',
        'pnpm typecheck',
        'cargo build',
        'go build ./...',
        'tsc --noEmit',
        'vitest run',
        'git status',
        'git diff HEAD~1',
        'node dist/main.js',
        'python scripts/build.py',
        'docker ps',
        'docker build -t app .',
      ]) {
        expect(classifyUntrustedInput(cmd).untrusted, cmd).toBe(false);
      }
    });

    it('命令文本里提到安装但不执行时不误报', () => {
      expect(classifyUntrustedInput('echo "npm install"').untrusted).toBe(false);
      expect(classifyUntrustedInput('grep -r "npm install" docs/').untrusted).toBe(false);
      expect(classifyUntrustedInput('cat README.md').untrusted).toBe(false);
    });

    it('空命令不命中', () => {
      expect(classifyUntrustedInput('').untrusted).toBe(false);
      expect(classifyUntrustedInput('   ').untrusted).toBe(false);
    });
  });
});

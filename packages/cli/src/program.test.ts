import { describe, expect, it } from 'vitest';
import { findCommand, parse, run } from './index.ts';

describe('shanhai CLI program', () => {
  it('parses global flags and positional command', () => {
    const parsed = parse(['--format', 'json', '--cwd', '/tmp', 'doctor', '--dry-run']);
    expect(parsed.name).toBe('doctor');
    expect(parsed.globals.format).toBe('json');
    expect(parsed.globals.cwd).toBe('/tmp');
    expect(parsed.flags['--dry-run']).toBe(true);
  });

  it('parses --flag=value form', () => {
    const parsed = parse(['--format=ndjson', 'version']);
    expect(parsed.name).toBe('version');
    expect(parsed.globals.format).toBe('ndjson');
  });

  it('parses short boolean flags', () => {
    const parsed = parse(['-v', 'help']);
    expect(parsed.name).toBe('help');
    expect(parsed.globals.verbose).toBe(true);
  });

  it('treats no positional as help', () => {
    const parsed = parse([]);
    expect(parsed.name).toBe('help');
  });

  it('findCommand returns null for unknown commands', () => {
    expect(findCommand('does-not-exist')).toBeNull();
  });

  it('run returns 0 for help command', async () => {
    expect(await run(['help'])).toBe(0);
  });

  it('run returns 0 for version command', async () => {
    expect(await run(['version'])).toBe(0);
  });

  it('run returns 0 for doctor command', async () => {
    expect(await run(['doctor', '--dry-run'])).toBe(0);
  });

  it('run returns 1 for unknown command', async () => {
    expect(await run(['not-a-real-command'])).toBe(1);
  });
});

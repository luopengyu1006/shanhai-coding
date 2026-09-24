import { describe, expect, it } from 'vitest';
import { detectLanguage, extractSymbols, RegexBackend, WebTreeSitterBackend } from './parser.ts';

describe('tree-sitter parser (M2-09)', () => {
  it('detectLanguage recognizes extensions', () => {
    expect(detectLanguage('foo.ts')).toBe('typescript');
    expect(detectLanguage('foo.tsx')).toBe('tsx');
    expect(detectLanguage('foo.js')).toBe('javascript');
    expect(detectLanguage('foo.py')).toBe('python');
    expect(detectLanguage('foo.go')).toBe('go');
    expect(detectLanguage('foo.rs')).toBe('rust');
    expect(detectLanguage('foo.java')).toBe('java');
    expect(detectLanguage('foo.json')).toBe('json');
    expect(detectLanguage('foo.unknown')).toBe('unknown');
  });

  it('extractSymbols finds TS functions and classes', () => {
    const src = `
export function alpha() {}
function beta() {}
export class Gamma {}
export interface IDelta {}
export type TTau = string;
`.trim();
    const syms = extractSymbols(src, 'typescript');
    const names = syms.map((s) => s.name);
    expect(names).toContain('alpha');
    expect(names).toContain('beta');
    expect(names).toContain('Gamma');
    expect(names).toContain('IDelta');
    expect(names).toContain('TTau');
  });

  it('extractSymbols finds Python defs and classes', () => {
    const src = 'def foo():\n    pass\nclass Bar:\n    pass';
    const syms = extractSymbols(src, 'python');
    expect(syms.map((s) => s.name)).toEqual(expect.arrayContaining(['foo', 'Bar']));
  });

  it('extractSymbols finds Go functions', () => {
    const src = 'func DoIt() {}\ntype S struct { X int }';
    const syms = extractSymbols(src, 'go');
    expect(syms.map((s) => s.name)).toContain('DoIt');
    expect(syms.map((s) => s.name)).toContain('S');
  });

  it('extractSymbols finds Rust fns and structs', () => {
    const src = 'pub fn alpha() {}\nstruct Beta {}\nenum Gamma {}';
    const syms = extractSymbols(src, 'rust');
    expect(syms.map((s) => s.name)).toEqual(expect.arrayContaining(['alpha', 'Beta', 'Gamma']));
  });

  it('extractSymbols finds Java methods and classes', () => {
    const src = `public class Foo {
  public int bar() { return 0; }
}`;
    const syms = extractSymbols(src, 'java');
    expect(syms.some((s) => s.name === 'Foo')).toBe(true);
    expect(syms.some((s) => s.name === 'bar')).toBe(true);
  });

  it('RegexBackend parses any language', async () => {
    const b = new RegexBackend();
    const r = await b.parse('function foo() {}', 'typescript');
    expect(r.parseOk).toBe(true);
    expect(r.symbols.some((s) => s.name === 'foo')).toBe(true);
  });

  it('RegexBackend supports unknown too', () => {
    const b = new RegexBackend();
    expect(b.supported('unknown')).toBe(true);
  });

  it('WebTreeSitterBackend falls back to RegexBackend without init', async () => {
    const b = new WebTreeSitterBackend();
    const r = await b.parse('def foo(): pass', 'python');
    expect(r.symbols.some((s) => s.name === 'foo')).toBe(true);
  });

  it('WebTreeSitterBackend.supported returns true for known languages', () => {
    const b = new WebTreeSitterBackend();
    expect(b.supported('typescript')).toBe(true);
    expect(b.supported('unknown')).toBe(false);
  });
});

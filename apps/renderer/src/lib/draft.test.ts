import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  clearDraft,
  DRAFT_UNBOUND_KEY,
  draftKeyFor,
  getLastActiveSessionId,
  loadDraft,
  saveDraft,
  setLastActiveSessionId,
} from './draft.ts';

function makeMemoryLocalStorage(): Storage {
  const map = new Map<string, string>();
  return {
    get length() {
      return map.size;
    },
    clear() {
      map.clear();
    },
    getItem(key: string): string | null {
      return map.has(key) ? (map.get(key) as string) : null;
    },
    key(index: number): string | null {
      return [...map.keys()][index] ?? null;
    },
    removeItem(key: string): void {
      map.delete(key);
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
    },
  };
}

describe('lib/draft', () => {
  beforeEach(() => {
    vi.stubGlobal('window', Object.assign({ localStorage: makeMemoryLocalStorage() }, {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('saveDraft + loadDraft 往返一致', () => {
    saveDraft('sess-1', 'hello world');
    expect(loadDraft('sess-1')).toBe('hello world');
  });

  it('text 为空 → key 被删除（不残留）', () => {
    saveDraft('sess-2', 'draft');
    saveDraft('sess-2', '');
    expect(loadDraft('sess-2')).toBe('');
  });

  it('clearDraft 显式清', () => {
    saveDraft('sess-3', 'draft');
    clearDraft('sess-3');
    expect(loadDraft('sess-3')).toBe('');
  });

  it('不同 persistKey 互不干扰', () => {
    saveDraft('sess-A', 'A');
    saveDraft('sess-B', 'B');
    expect(loadDraft('sess-A')).toBe('A');
    expect(loadDraft('sess-B')).toBe('B');
  });

  it('loadDraft 缺 key → 返空串，不抛', () => {
    expect(loadDraft('not-set')).toBe('');
  });

  it('空 / 非法 persistKey → no-op', () => {
    expect(loadDraft('')).toBe('');
    expect(() => saveDraft('', 'x')).not.toThrow();
  });

  it('draftKeyFor: null → DRAFT_UNBOUND_KEY；非空 → sid 本身', () => {
    expect(draftKeyFor(null)).toBe(DRAFT_UNBOUND_KEY);
    expect(draftKeyFor(undefined)).toBe(DRAFT_UNBOUND_KEY);
    expect(draftKeyFor('')).toBe(DRAFT_UNBOUND_KEY);
    expect(draftKeyFor('s-1')).toBe('s-1');
  });

  it('saveDraft 抛 quota 错 → 不抛错（吞掉）', () => {
    const fake = {
      getItem: () => null,
      setItem: () => {
        throw new Error('QuotaExceeded');
      },
      removeItem: () => undefined,
    } as unknown as Storage;
    vi.stubGlobal('window', Object.assign({ localStorage: fake }, {}));
    expect(() => saveDraft('s-x', 'y')).not.toThrow();
    expect(loadDraft('s-x')).toBe('');
  });

  it('no-stubbed window → 静默 no-op（SSR / node 兜底）', () => {
    vi.unstubAllGlobals();
    expect(() => saveDraft('s-y', 'z')).not.toThrow();
    expect(loadDraft('s-y')).toBe('');
    expect(() => clearDraft('s-y')).not.toThrow();
  });
});

describe('lib/draft — §P2-C2 lastActiveSessionId', () => {
  beforeEach(() => {
    vi.stubGlobal('window', Object.assign({ localStorage: makeMemoryLocalStorage() }, {}));
  });

  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it('setLastActiveSessionId + getLastActiveSessionId 往返一致', () => {
    setLastActiveSessionId('sess-42');
    expect(getLastActiveSessionId()).toBe('sess-42');
  });

  it('setLastActiveSessionId(null) → 删除 key', () => {
    setLastActiveSessionId('sess-42');
    expect(getLastActiveSessionId()).toBe('sess-42');
    setLastActiveSessionId(null);
    expect(getLastActiveSessionId()).toBeNull();
  });

  it('空字符串 → 等价 null（清空）', () => {
    setLastActiveSessionId('z');
    setLastActiveSessionId('');
    expect(getLastActiveSessionId()).toBeNull();
  });

  it('localStorage 抛错 → 静默 no-op，不抛', () => {
    const fake = {
      getItem: () => {
        throw new Error('SecurityError');
      },
      setItem: () => undefined,
      removeItem: () => undefined,
    } as unknown as Storage;
    vi.stubGlobal('window', Object.assign({ localStorage: fake }, {}));
    expect(() => setLastActiveSessionId('s1')).not.toThrow();
    expect(getLastActiveSessionId()).toBeNull();
  });
});

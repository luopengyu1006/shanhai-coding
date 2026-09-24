import { describe, expect, it } from 'vitest';
import {
  CONTENT_SECURITY_POLICY,
  DEFAULT_ALLOWED_EXTERNAL_DOMAINS,
  isAllowedExternalUrl,
  runPreStartupChecks,
  SECURITY_PRESET_WEB_PREFERENCES,
  shouldAllowNavigation,
  UTILITY_PROCESS_DEFAULT_OPTIONS,
} from './window-security.ts';

describe('Electron security baseline (§11.7)', () => {
  it('web preferences disable nodeIntegration / enable contextIsolation / sandbox', () => {
    expect(SECURITY_PRESET_WEB_PREFERENCES.nodeIntegration).toBe(false);
    expect(SECURITY_PRESET_WEB_PREFERENCES.contextIsolation).toBe(true);
    expect(SECURITY_PRESET_WEB_PREFERENCES.sandbox).toBe(true);
    expect(SECURITY_PRESET_WEB_PREFERENCES.webSecurity).toBe(true);
  });

  it('CSP matches spec template', () => {
    expect(CONTENT_SECURITY_POLICY).toContain("default-src 'self'");
    expect(CONTENT_SECURITY_POLICY).toContain("script-src 'self'");
    expect(CONTENT_SECURITY_POLICY).not.toContain('unsafe-eval');
  });

  it('isAllowedExternalUrl accepts whitelisted https domains', () => {
    expect(isAllowedExternalUrl({ url: 'https://github.com/foo' })).toBe(true);
    expect(isAllowedExternalUrl({ url: 'https://api.openai.com/v1/models' })).toBe(true);
    expect(isAllowedExternalUrl({ url: 'http://github.com/foo' })).toBe(false);
    expect(isAllowedExternalUrl({ url: 'file:///etc/passwd' })).toBe(false);
  });

  it('isAllowedExternalUrl rejects http and unknown hosts', () => {
    expect(isAllowedExternalUrl({ url: 'http://example.com' })).toBe(false);
    expect(isAllowedExternalUrl({ url: 'https://unknown.example.com' })).toBe(false);
  });

  it('shouldAllowNavigation rejects cross-origin navigation', () => {
    expect(
      shouldAllowNavigation({
        url: 'https://app.local/dashboard',
        rendererOrigin: 'https://app.local',
      }),
    ).toBe(true);
    expect(
      shouldAllowNavigation({ url: 'https://evil.com/x', rendererOrigin: 'https://app.local' }),
    ).toBe(false);
  });

  it('utility process defaults deny unsigned libs and auth responses', () => {
    expect(UTILITY_PROCESS_DEFAULT_OPTIONS.allowLoadingUnsignedLibraries).toBe(false);
    expect(UTILITY_PROCESS_DEFAULT_OPTIONS.respondToAuthRequestsFromMainProcess).toBe(false);
  });

  it('allowed domains list is non-empty', () => {
    expect(DEFAULT_ALLOWED_EXTERNAL_DOMAINS.length).toBeGreaterThan(0);
  });

  it('pre-startup checks pass for current platform', () => {
    const r = runPreStartupChecks(process.platform);
    expect(r.ok).toBe(true);
    expect(r.issues.length).toBe(0);
  });

  it('pre-startup checks fail for unsupported platform', () => {
    const r = runPreStartupChecks('aix');
    expect(r.ok).toBe(false);
  });
});

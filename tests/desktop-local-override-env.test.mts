/**
 * Unit coverage for the production-browser guard that neutralizes desktop-only
 * local API overrides (shared/desktop-local-override-env.ts). The end-to-end
 * "the literal never reaches dist/" half lives in
 * tests/browser-bundle-secret-guard.test.mts; this suite pins the gating logic
 * itself: where the guard arms, what it emits, and what it leaves untouched.
 */
import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import {
  DESKTOP_LOCAL_OVERRIDE_ENV,
  desktopLocalOverrideDefines,
} from '../shared/desktop-local-override-env';

const OVERRIDE_KEYS = [
  'import.meta.env.VITE_TAURI_API_BASE_URL',
  'import.meta.env.VITE_TAURI_REMOTE_API_BASE_URL',
] as const;

describe('desktop local override production defines', () => {
  it('emits empty-string defines for both desktop overrides when VERCEL_ENV=production', () => {
    const defines = desktopLocalOverrideDefines({
      VERCEL_ENV: 'production',
      VITE_TAURI_API_BASE_URL: 'http://127.0.0.1:3939',
      VITE_TAURI_REMOTE_API_BASE_URL: 'https://remote.test.example',
    });
    assert.deepEqual(Object.keys(defines).sort(), [...OVERRIDE_KEYS].sort());
    for (const key of OVERRIDE_KEYS) {
      assert.equal(defines[key], JSON.stringify(''), `${key} must serialize to an empty string`);
    }
  });

  it('guards exactly the two classified desktop override variables', () => {
    assert.deepEqual([...DESKTOP_LOCAL_OVERRIDE_ENV], [
      'VITE_TAURI_API_BASE_URL',
      'VITE_TAURI_REMOTE_API_BASE_URL',
    ]);
  });

  it('does not arm outside production regardless of override values', () => {
    for (const vercelEnv of ['preview', 'development', '', undefined]) {
      const defines = desktopLocalOverrideDefines({
        VERCEL_ENV: vercelEnv,
        VITE_TAURI_API_BASE_URL: 'http://127.0.0.1:3939',
        VITE_TAURI_REMOTE_API_BASE_URL: 'https://remote.test.example',
      });
      assert.deepEqual(defines, {}, `VERCEL_ENV=${String(vercelEnv)} must leave defines untouched`);
    }
  });

  it('treats a whitespace-only VERCEL_ENV as unset (empty value means not set)', () => {
    const defines = desktopLocalOverrideDefines({
      VERCEL_ENV: '   ',
      VITE_TAURI_API_BASE_URL: 'http://127.0.0.1:3939',
    });
    assert.deepEqual(defines, {});
  });

  it('still arms in production when no override is configured, so defaults stay unchanged', () => {
    const defines = desktopLocalOverrideDefines({ VERCEL_ENV: 'production' });
    assert.deepEqual(defines, {
      'import.meta.env.VITE_TAURI_API_BASE_URL': JSON.stringify(''),
      'import.meta.env.VITE_TAURI_REMOTE_API_BASE_URL': JSON.stringify(''),
    });
  });

  it('never emits defines for public browser values such as VITE_WS_API_URL', () => {
    const defines = desktopLocalOverrideDefines({
      VERCEL_ENV: 'production',
      VITE_WS_API_URL: 'wss://ws.worldmonitor.app',
    });
    assert.ok(!('import.meta.env.VITE_WS_API_URL' in defines));
  });

  it('accepts a custom env object instead of reading process.env', () => {
    const previous = process.env.VERCEL_ENV;
    process.env.VERCEL_ENV = 'production';
    try {
      assert.deepEqual(desktopLocalOverrideDefines({}), {});
    } finally {
      if (previous === undefined) delete process.env.VERCEL_ENV;
      else process.env.VERCEL_ENV = previous;
    }
  });
});

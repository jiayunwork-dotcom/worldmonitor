/**
 * Production-browser guard for desktop-only local API overrides.
 *
 * `VITE_TAURI_API_BASE_URL` and `VITE_TAURI_REMOTE_API_BASE_URL` exist for
 * desktop sidecar development: a Tauri contributor points them at a local
 * test service through process env or `.env.production.local`, and Vite
 * inlines the literal values into the browser bundle. They are dev-only
 * overrides — scripts/check-desktop-build-env.mjs classifies both as
 * EXCLUDED_DESKTOP_BUILD_ENV ("default is correct in builds").
 *
 * On a Vercel production deploy (`VERCEL_ENV=production`) the published web
 * bundle must therefore never contain either value, regardless of whether it
 * arrived via process env or a local dotenv file. Returning `define` entries
 * that serialize to empty strings makes Vite replace the
 * `import.meta.env.VITE_TAURI_*` reads with `''` before bundling; the runtime
 * code treats an empty value the same as an unset one and falls through to
 * the public defaults, so no override string can reach dist/ and the build
 * never has to parse or validate the override itself (a non-URL value or a
 * 32 KiB value is blanked identically instead of failing or hanging).
 *
 * Dev (`npm run dev`) and every non-production build keep Vite's normal
 * behavior, so the desktop local-debug overrides continue to work.
 */

export const DESKTOP_LOCAL_OVERRIDE_ENV = [
  'VITE_TAURI_API_BASE_URL',
  'VITE_TAURI_REMOTE_API_BASE_URL',
] as const;

export type DesktopLocalOverrideEnvName = (typeof DESKTOP_LOCAL_OVERRIDE_ENV)[number];

type EnvLookup = Record<string, string | undefined>;

/**
 * `define` entries that neutralize desktop-only local API overrides in
 * production browser builds. Empty (or whitespace-only) `VERCEL_ENV` counts
 * as unset — only the literal `production` value arms the guard.
 */
export function desktopLocalOverrideDefines(
  env: EnvLookup = process.env,
): Record<`import.meta.env.${DesktopLocalOverrideEnvName}`, string> {
  const defines = {} as Record<`import.meta.env.${DesktopLocalOverrideEnvName}`, string>;
  if ((env.VERCEL_ENV ?? '').trim() !== 'production') {
    return defines;
  }
  for (const envName of DESKTOP_LOCAL_OVERRIDE_ENV) {
    defines[`import.meta.env.${envName}`] = JSON.stringify('');
  }
  return defines;
}

/**
 * Production sourcemap scrub.
 *
 * A production deploy (VERCEL_ENV=production) must publish zero source maps:
 * no `.map` / `.map.gz` / `.map.br` files, no inline `data:` maps and no
 * `sourceMappingURL` references anywhere in the shipped tree. Maps are still
 * BUILT when Sentry upload is configured (the uploaded artifact keeps matching
 * the published JS through the injected debug id), and preview deploys keep
 * serving public maps — this scrub is the production-only backstop that runs
 * after those consumers:
 *
 *   1. `generateBundle` strips `sourceMappingURL` comments from every emitted
 *      chunk/asset, so files hit the disk already clean. Brotli precompression
 *      and the Workbox precache revisions (both computed later, from disk)
 *      therefore match the published bytes.
 *   2. `writeBundle` strips the same comments from files Vite copied in from
 *      `public/` (they never pass through the bundle), again before the
 *      service worker is generated.
 *   3. `closeBundle` — after the Sentry upload (`writeBundle`, `enforce: pre`)
 *      and after vite-plugin-pwa's `generateSW` (`closeBundle`, normal
 *      enforce) — deletes every remaining map artifact and strips the service
 *      worker's own `sourceMappingURL` comment.
 *
 * Map files are removed by NAME, never opened: an unparseable map or one that
 * reaches 32 MiB cannot fail the build and cannot survive into the release.
 */

import { readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, relative } from 'node:path';

// Structural subset of Vite's Plugin. Declared locally so this module
// typechecks against both Vite 6 (root config) and Vite 7 (pro-test) without
// resolving a 'vite' types import to either install.
interface BundleOutputLike {
  type: string;
  fileName: string;
  code?: string;
  source?: string | Uint8Array;
}

export interface SourcemapScrubPlugin {
  name: string;
  apply: 'build';
  enforce: 'post';
  generateBundle(this: unknown, outputOptions: unknown, bundle: Record<string, BundleOutputLike>): void;
  writeBundle(this: unknown, outputOptions: unknown, bundle: Record<string, BundleOutputLike>): void;
  closeBundle(this: unknown, error?: unknown): void;
}

export interface SourcemapScrubPluginOptions {
  /** Absolute path of the output directory to sweep (Vite `build.outDir`). */
  outDir: string;
  /** Master switch — the root config passes VERCEL_ENV === 'production'. */
  enabled: boolean;
}

export interface ScrubSummary {
  deletedArtifacts: string[];
  strippedFiles: string[];
}

const SOURCEMAP_ARTIFACT_RE = /\.map(?:\.(?:gz|br))?$/i;
const STRIPPABLE_FILE_RE = /\.(?:[cm]?js|css|html?|svg)$/i;

// `//# ...` (and the legacy `//@ ...`) line comment on its own line, including
// an inline `data:` map, plus the CSS block-comment form. Anchored to line
// starts: bundlers always emit the marker on its own final line, and the anchor
// is what keeps a `sourceMappingURL=` mention inside a string literal (or in
// the single-line JSON of a sourcemap's sourcesContent) untouched.
const LINE_COMMENT_RE = /^[ \t]*\/\/[#@][ \t]*sourceMappingURL=[^\n]*\n?/gm;
const BLOCK_COMMENT_RE = /^[ \t]*\/\*[#@][ \t]*sourceMappingURL=[\s\S]*?\*\/[ \t]*\r?\n?/gm;

/** Remove every `sourceMappingURL` comment (file, URL or inline `data:` map). */
export function stripSourceMappingComments(content: string): string {
  if (!content.includes('sourceMappingURL=')) return content;
  return content
    .replace(LINE_COMMENT_RE, '')
    .replace(BLOCK_COMMENT_RE, '');
}

/** True for `.map`, `.map.gz` and `.map.br` paths — matched by name, never opened. */
export function isSourcemapArtifactPath(filePath: string): boolean {
  return SOURCEMAP_ARTIFACT_RE.test(filePath);
}

interface FsLike {
  readdirSync(dir: string, options: { withFileTypes: true; recursive: true }): Array<{
    name: string;
    parentPath: string;
    isFile(): boolean;
  }>;
  readFileSync(path: string, encoding: 'utf8'): string;
  rmSync(path: string, options: { force: true }): void;
  writeFileSync(path: string, content: string): void;
}

const defaultFs: FsLike = { readdirSync, readFileSync, rmSync, writeFileSync };

export interface ScrubTreeOptions {
  /** Delete `.map` / `.map.gz` / `.map.br` files. Default true. */
  deleteArtifacts?: boolean;
  /** Strip `sourceMappingURL` comments from JS/CSS/HTML/SVG files. Default true. */
  stripComments?: boolean;
  /** Out-dir-relative POSIX paths to leave untouched (e.g. fresh bundle outputs). */
  skipPaths?: ReadonlySet<string>;
  /** Injectable for tests; defaults to node:fs. */
  fs?: FsLike;
  warn?: (message: string) => void;
}

/**
 * Sweep one output tree. Per-file failures warn and continue: a single
 * unreadable file must not fail a production build, and the sweep stays
 * safe against maps that are unparseable or tens of MiB large (they are
 * unlinked by name, never read).
 */
export function scrubSourcemapsInTree(rootDir: string, options: ScrubTreeOptions = {}): ScrubSummary {
  const {
    deleteArtifacts = true,
    stripComments = true,
    skipPaths,
    fs = defaultFs,
    warn = (message) => console.warn(message),
  } = options;

  const summary: ScrubSummary = { deletedArtifacts: [], strippedFiles: [] };
  let entries;
  try {
    entries = fs.readdirSync(rootDir, { withFileTypes: true, recursive: true });
  } catch (error) {
    warn(`[sourcemap-scrub] cannot list ${rootDir}: ${String(error)}`);
    return summary;
  }

  for (const entry of entries) {
    // Dirent.isFile() is false for symlinks — never follow them out of the tree.
    if (!entry.isFile()) continue;
    const filePath = join(entry.parentPath, entry.name);
    if (skipPaths) {
      const relativePath = relative(rootDir, filePath).split('\\').join('/');
      if (skipPaths.has(relativePath)) continue;
    }
    if (deleteArtifacts && isSourcemapArtifactPath(entry.name)) {
      try {
        fs.rmSync(filePath, { force: true });
        summary.deletedArtifacts.push(filePath);
      } catch (error) {
        warn(`[sourcemap-scrub] cannot delete ${filePath}: ${String(error)}`);
      }
      continue;
    }
    if (stripComments && STRIPPABLE_FILE_RE.test(entry.name)) {
      let content: string;
      try {
        content = fs.readFileSync(filePath, 'utf8');
      } catch {
        continue; // Unreadable or binary-as-text: leave it for the deploy to serve as-is.
      }
      const stripped = stripSourceMappingComments(content);
      if (stripped === content) continue;
      try {
        fs.writeFileSync(filePath, stripped);
        summary.strippedFiles.push(filePath);
      } catch (error) {
        warn(`[sourcemap-scrub] cannot rewrite ${filePath}: ${String(error)}`);
      }
    }
  }
  return summary;
}

/**
 * Vite plugin wiring the three scrub phases described at the top of this
 * module. Registered LAST in the plugins array and `enforce: 'post'`, so its
 * `closeBundle` runs after vite-plugin-pwa's service-worker generation and its
 * `writeBundle` after the Sentry plugin's (`enforce: 'pre'`) map upload.
 */
export function sourcemapScrubPlugin({ outDir, enabled }: SourcemapScrubPluginOptions): SourcemapScrubPlugin {
  return {
    name: 'wm-sourcemap-scrub',
    apply: 'build',
    enforce: 'post',
    generateBundle(_outputOptions, bundle) {
      if (!enabled) return;
      for (const output of Object.values(bundle)) {
        // Only web assets: a .map output is JSON whose sourcesContent can
        // legitimately contain the marker text, and non-web assets (json,
        // webmanifest, txt) never carry map comments.
        if (!STRIPPABLE_FILE_RE.test(output.fileName)) continue;
        if (output.type === 'chunk' && typeof output.code === 'string') {
          output.code = stripSourceMappingComments(output.code);
        } else if (output.type === 'asset' && typeof output.source === 'string') {
          output.source = stripSourceMappingComments(output.source);
        }
      }
    },
    writeBundle(_outputOptions, bundle) {
      if (!enabled) return;
      // Bundle outputs were already stripped in generateBundle; only files
      // copied from public/ (never part of the bundle) still need the pass.
      // They must be final now: the Workbox precache revisions are hashed
      // from disk after every writeBundle hook has run.
      const skipPaths = new Set(Object.keys(bundle));
      const summary = scrubSourcemapsInTree(outDir, { deleteArtifacts: false, skipPaths });
      if (summary.strippedFiles.length > 0) {
        console.log(`[sourcemap-scrub] stripped sourceMappingURL comments from ${summary.strippedFiles.length} public-dir file(s)`);
      }
    },
    closeBundle(error) {
      // A failed build publishes nothing; leave its partial output alone.
      if (!enabled || error) return;
      // Runs after the Sentry upload (writeBundle, enforce 'pre') and after
      // generateSW (closeBundle, normal enforce): the maps were consumed, the
      // service worker and its map exist, and everything left over is deleted
      // by name — unparseable or 32 MiB maps included.
      const summary = scrubSourcemapsInTree(outDir, { deleteArtifacts: true });
      const deleted = summary.deletedArtifacts.length;
      const stripped = summary.strippedFiles.length;
      if (deleted > 0 || stripped > 0) {
        console.log(`[sourcemap-scrub] removed ${deleted} sourcemap artifact(s), stripped ${stripped} file(s)`);
      }
    },
  };
}

// Regression coverage for the production sourcemap scrub (#7382 follow-up).
//
// A VERCEL_ENV=production build must publish zero source maps: no .map /
// .map.gz / .map.br files, no inline data: maps, no sourceMappingURL comments —
// even when WM_EMIT_SOURCEMAPS=1 or SENTRY_AUTH_TOKEN is set, and even when a
// preview build just ran in the same working directory. Preview deploys keep
// public maps for the main site and the service worker; /pro maps stay
// Sentry-only. These tests pin the scrub helpers, the plugin ordering (maps
// still exist for the Sentry upload at writeBundle time; the Workbox precache
// manifest is hashed from the final stripped bytes), and the config wiring.

import { describe, it, before } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  isSourcemapArtifactPath,
  scrubSourcemapsInTree,
  sourcemapScrubPlugin,
  stripSourceMappingComments,
} from '../shared/sourcemap-scrub.ts';

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, '..');

function walkFiles(root) {
  const out = [];
  for (const entry of readdirSync(root, { withFileTypes: true, recursive: true })) {
    if (entry.isFile()) out.push(join(entry.parentPath, entry.name));
  }
  return out.sort();
}

function makeTempDir(label) {
  return mkdtempSync(join(tmpdir(), label));
}

describe('stripSourceMappingComments', () => {
  it('removes the trailing line comment and its line', () => {
    const input = 'console.log(1);\n//# sourceMappingURL=index-abc.js.map\n';
    assert.equal(stripSourceMappingComments(input), 'console.log(1);\n');
  });

  it('removes the trailing line comment without a final newline', () => {
    const input = 'console.log(1);\n//# sourceMappingURL=index-abc.js.map';
    assert.equal(stripSourceMappingComments(input), 'console.log(1);\n');
  });

  it('keeps a marker that is not on its own line (string-literal safety)', () => {
    // A comment glued to code is indistinguishable from the same text inside a
    // string literal; bundlers never emit that shape, so it is preserved.
    const input = 'console.log(1);//# sourceMappingURL=index-abc.js.map\n';
    assert.equal(stripSourceMappingComments(input), input);
  });

  it('keeps single-line JSON whose sourcesContent mentions the marker', () => {
    const map = JSON.stringify({
      version: 3,
      sources: ['vendor.js'],
      sourcesContent: ['code();\n//# sourceMappingURL=vendor.js.map\n'],
      mappings: 'AAAA',
    });
    assert.equal(stripSourceMappingComments(map), map);
  });

  it('removes inline data: maps', () => {
    const inline = 'data:application/json;base64,eyJ2ZXJzaW9uIjozfQ==';
    const input = `code();\n//# sourceMappingURL=${inline}\n`;
    assert.equal(stripSourceMappingComments(input), 'code();\n');
  });

  it('removes the CSS block comment form', () => {
    const input = 'body{color:red}\n/*# sourceMappingURL=style-abc.css.map */\n';
    assert.equal(stripSourceMappingComments(input), 'body{color:red}\n');
  });

  it('removes consecutive comment lines', () => {
    const input = 'x();\n//# sourceMappingURL=a.map\n//# sourceMappingURL=b.map\nrest();\n';
    assert.equal(stripSourceMappingComments(input), 'x();\nrest();\n');
  });

  it('removes mid-file comment lines and legacy //@ form', () => {
    const input = 'a();\n  //@ sourceMappingURL=mid.map\nb();\n';
    assert.equal(stripSourceMappingComments(input), 'a();\nb();\n');
  });

  it('handles CRLF line endings', () => {
    const input = 'x();\r\n//# sourceMappingURL=win.map\r\n';
    assert.equal(stripSourceMappingComments(input), 'x();\r\n');
  });

  it('keeps debug-id and other comments', () => {
    const input = 'x();\n//# debugId=11111111-2222-3333-4444-555555555555\n';
    assert.equal(stripSourceMappingComments(input), input);
  });

  it('keeps sourceMappingURL mentions that are not comments', () => {
    const input = 'const note = "sourceMappingURL= is a map reference";\n';
    assert.equal(stripSourceMappingComments(input), input);
  });

  it('leaves content without maps untouched', () => {
    const input = 'body { color: red; }\n';
    assert.equal(stripSourceMappingComments(input), input);
  });
});

describe('isSourcemapArtifactPath', () => {
  it('matches map artifacts including precompressed ones', () => {
    for (const name of ['a.js.map', 'b.css.map', 'c.js.map.gz', 'd.js.map.br', 'e.MAP']) {
      assert.equal(isSourcemapArtifactPath(name), true, name);
    }
    for (const name of ['a.js', 'a.css', 'a.map.js', 'a.jsx.mapx', 'a.svg']) {
      assert.equal(isSourcemapArtifactPath(name), false, name);
    }
  });
});

describe('scrubSourcemapsInTree', () => {
  it('deletes map artifacts by name and strips comments, keeping other files', () => {
    const root = makeTempDir('wm-scrub-unit-');
    try {
      mkdirSync(join(root, 'assets'), { recursive: true });
      mkdirSync(join(root, 'nested', 'deep'), { recursive: true });
      writeFileSync(join(root, 'assets', 'app.js'), 'app();\n//# sourceMappingURL=app.js.map\n');
      writeFileSync(join(root, 'assets', 'app.js.map'), '{"version":3}');
      writeFileSync(join(root, 'junk.map'), 'this is not json {{{');
      writeFileSync(join(root, 'nested', 'deep', 'old.js.map.gz'), Buffer.from([0x1f, 0x8b, 0x00]));
      writeFileSync(join(root, 'nested', 'old.js.map.br'), Buffer.from([0x1b, 0x00]));
      writeFileSync(join(root, 'note.css'), 'a{b:c}\n/*# sourceMappingURL=note.css.map */\n');
      writeFileSync(join(root, 'page.html'), '<script>go();\n//# sourceMappingURL=inline.js.map\n</script>\n');
      writeFileSync(join(root, 'keep.txt'), 'sourceMappingURL= stays, not a web asset\n');

      const summary = scrubSourcemapsInTree(root);

      assert.equal(existsSync(join(root, 'assets', 'app.js.map')), false);
      assert.equal(existsSync(join(root, 'junk.map')), false);
      assert.equal(existsSync(join(root, 'nested', 'deep', 'old.js.map.gz')), false);
      assert.equal(existsSync(join(root, 'nested', 'old.js.map.br')), false);
      assert.equal(summary.deletedArtifacts.length, 4);
      assert.equal(readFileSync(join(root, 'assets', 'app.js'), 'utf8'), 'app();\n');
      assert.equal(readFileSync(join(root, 'note.css'), 'utf8'), 'a{b:c}\n');
      assert.ok(!readFileSync(join(root, 'page.html'), 'utf8').includes('sourceMappingURL='));
      // Not a strippable web asset: left byte-identical.
      assert.equal(readFileSync(join(root, 'keep.txt'), 'utf8'), 'sourceMappingURL= stays, not a web asset\n');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('removes a 32 MiB map without reading it and completes', () => {
    const root = makeTempDir('wm-scrub-big-');
    try {
      const big = join(root, 'huge.js.map');
      writeFileSync(big, Buffer.alloc(32 * 1024 * 1024, 0x78));
      const started = Date.now();
      const summary = scrubSourcemapsInTree(root);
      assert.equal(existsSync(big), false);
      assert.deepEqual(summary.deletedArtifacts, [big]);
      assert.ok(Date.now() - started < 10_000, 'sweep must not parse the oversized map');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('honours skipPaths and missing directories', () => {
    const root = makeTempDir('wm-scrub-skip-');
    try {
      writeFileSync(join(root, 'fresh.js'), 'x();\n//# sourceMappingURL=fresh.js.map\n');
      const summary = scrubSourcemapsInTree(root, { skipPaths: new Set(['fresh.js']) });
      assert.equal(summary.strippedFiles.length, 0);
      assert.ok(readFileSync(join(root, 'fresh.js'), 'utf8').includes('sourceMappingURL='));

      const warnings = [];
      const missing = scrubSourcemapsInTree(join(root, 'does-not-exist'), { warn: (m) => warnings.push(m) });
      assert.deepEqual(missing, { deletedArtifacts: [], strippedFiles: [] });
      assert.equal(warnings.length, 1);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

// The full-pipeline proof: a real Vite build with the PWA plugin and a
// Sentry-shaped probe, run once with the scrub enabled (production) and once
// disabled (preview). Fixture output stays inside a tmp root; nothing here
// reads the repository's own build output.
describe('sourcemapScrubPlugin in a real build', { timeout: 240_000 }, () => {
  const fixture = makeTempDir('wm-scrub-build-');
  const prodOut = join(fixture, 'out-production');
  const previewOut = join(fixture, 'out-preview');
  const probe = { mapsAtWriteBundle: [], mainMapContent: null };

  before(() => {
    mkdirSync(join(fixture, 'public', 'nested'), { recursive: true });
    writeFileSync(
      join(fixture, 'index.html'),
      '<!doctype html>\n<html><head><title>fixture</title></head><body><div id="app"></div><script type="module" src="/main.js"></script></body></html>\n',
    );
    writeFileSync(
      join(fixture, 'main.js'),
      "import './style.css';\nexport function fixtureMarker() { return 'fixture-marker-value'; }\nconsole.log(fixtureMarker());\n",
    );
    writeFileSync(join(fixture, 'style.css'), 'body { color: green; }\n');
    // Static assets carrying maps and map-like junk, as a leftover preview
    // build or a committed public/ file would.
    writeFileSync(join(fixture, 'public', 'keep.js'), 'console.log("keep-me");\n//# sourceMappingURL=keep.js.map\n');
    writeFileSync(join(fixture, 'public', 'keep.js.map'), '{"version":3,"sources":["keep.ts"],"mappings":"AAAA"}');
    writeFileSync(join(fixture, 'public', 'junk.map'), 'this is not json {{{');
    writeFileSync(join(fixture, 'public', 'huge.map'), Buffer.alloc(32 * 1024 * 1024, 0x78));
    writeFileSync(join(fixture, 'public', 'nested', 'deep.js.map.gz'), Buffer.from([0x1f, 0x8b, 0x00]));
    writeFileSync(join(fixture, 'public', 'note.css'), 'a{b:c}\n/*# sourceMappingURL=note.css.map */\n');
  });

  function sentryProbePlugin() {
    return {
      name: 'sentry-probe',
      apply: 'build',
      enforce: 'pre',
      writeBundle(options) {
        const dir = options.dir;
        for (const file of walkFiles(dir)) {
          if (isSourcemapArtifactPath(file)) {
            probe.mapsAtWriteBundle.push(file.slice(dir.length + 1).split(sep).join('/'));
          }
        }
        const mainMap = walkFiles(dir).find((f) => /assets[/\\]index-[^/\\]+\.js\.map$/.test(f));
        if (mainMap) probe.mainMapContent = readFileSync(mainMap, 'utf8');
      },
    };
  }

  async function buildFixture(outDir, scrubEnabled, extraPlugins) {
    const [{ build }, { VitePWA }] = await Promise.all([import('vite'), import('vite-plugin-pwa')]);
    await build({
      root: fixture,
      configFile: false,
      logLevel: 'silent',
      build: {
        sourcemap: true,
        outDir,
        rollupOptions: { input: join(fixture, 'index.html') },
      },
      plugins: [
        ...extraPlugins,
        VitePWA({
          registerType: 'autoUpdate',
          injectRegister: false,
          manifest: false,
          workbox: { globPatterns: ['**/*.{js,css,html}'] },
        }),
        sourcemapScrubPlugin({ outDir, enabled: scrubEnabled }),
      ],
    });
  }

  function readPrecacheManifest(swPath) {
    const sw = readFileSync(swPath, 'utf8');
    const match = sw.match(/precacheAndRoute\(\s*(\[[\s\S]*?\])\s*,/);
    assert.ok(match, 'sw.js must register a precache manifest');
    return new Function(`return ${match[1]};`)();
  }

  it('production: dist ships no maps and no map references, precache stays consistent', async () => {
    await buildFixture(prodOut, true, [sentryProbePlugin()]);
    const files = walkFiles(prodOut);

    // 1. No .map / .map.gz / .map.br anywhere, including the planted
    // unparseable and 32 MiB ones — the build completed regardless.
    assert.deepEqual(files.filter(isSourcemapArtifactPath), []);

    // 2. No sourceMappingURL comment or inline map in any shipped text file.
    for (const file of files) {
      if (!/\.(?:[cm]?js|css|html?|svg)$/i.test(file)) continue;
      const content = readFileSync(file, 'utf8');
      assert.ok(!content.includes('sourceMappingURL='), `sourceMappingURL reference left in ${file}`);
    }

    // 3. Pages, styles, scripts and the offline-capable service worker are
    // still delivered.
    assert.ok(files.some((f) => f.endsWith('index.html')), 'page missing');
    assert.ok(files.some((f) => /assets[/\\]index-[^/\\]+\.js$/.test(f)), 'entry chunk missing');
    assert.ok(files.some((f) => /assets[/\\][^/\\]+\.css$/.test(f)), 'stylesheet missing');
    assert.ok(files.some((f) => f.endsWith(`${sep}sw.js`)), 'sw.js missing');
    assert.equal(readFileSync(join(prodOut, 'keep.js'), 'utf8'), 'console.log("keep-me");\n');
    assert.equal(readFileSync(join(prodOut, 'note.css'), 'utf8'), 'a{b:c}\n');

    // 4. The maps existed at Sentry-upload time (writeBundle, enforce 'pre')
    // and the uploaded main-chunk map resolves a minified position back to
    // the source file and line.
    assert.ok(
      probe.mapsAtWriteBundle.some((name) => /^assets\/index-[^/]+\.js\.map$/.test(name)),
      `no entry-chunk map at upload time: ${probe.mapsAtWriteBundle.join(', ')}`,
    );
    assert.ok(probe.mainMapContent, 'probe must capture the entry map before the scrub');
    const mainMap = JSON.parse(probe.mainMapContent);
    assert.ok(mainMap.sources.some((source) => source.endsWith('main.js')), `sources: ${mainMap.sources}`);
    const markerSegment = collectMappings(mainMap).find(
      (segment) => segment.name === 'fixtureMarker',
    );
    assert.ok(markerSegment, 'fixtureMarker must appear in the map names');
    assert.ok(markerSegment.source.endsWith('main.js'), `resolved to ${markerSegment.source}`);
    assert.ok(markerSegment.line >= 0 && Number.isInteger(markerSegment.line));

    // 5. sw.js precache entries point at files in this release; entries with
    // a revision hash the FINAL (stripped) bytes, and revision-less entries
    // reference this build's versioned filenames.
    const manifest = readPrecacheManifest(join(prodOut, 'sw.js'));
    assert.ok(manifest.length > 0, 'precache manifest must not be empty');
    for (const entry of manifest) {
      const target = join(prodOut, entry.url);
      assert.ok(existsSync(target), `precache entry missing from release: ${entry.url}`);
      if (entry.revision != null) {
        const md5 = createHash('md5').update(readFileSync(target)).digest('hex');
        assert.equal(entry.revision, md5, `stale precache revision for ${entry.url}`);
      } else {
        assert.match(entry.url, /-[0-9A-Za-z_-]{6,}\./, `revision-less entry must be versioned: ${entry.url}`);
      }
    }
    // The precache must cover the stripped public file, proving the strip
    // landed before the manifest was hashed.
    assert.ok(manifest.some((entry) => entry.url === 'keep.js'), 'keep.js must be precached');
  });

  it('preview: public maps stay published for the app and the service worker', async () => {
    await buildFixture(previewOut, false, []);
    const files = walkFiles(previewOut);
    assert.ok(files.some((f) => /assets[/\\]index-[^/\\]+\.js\.map$/.test(f)), 'entry map must stay in preview');
    assert.ok(files.some((f) => f.endsWith(`${sep}sw.js.map`)), 'service worker map must stay in preview');
    assert.ok(files.some((f) => f.endsWith(`${sep}keep.js.map`)), 'public-dir map must stay in preview');
    const entry = files.find((f) => /assets[/\\]index-[^/\\]+\.js$/.test(f));
    assert.ok(entry, 'entry chunk must exist');
    assert.ok(readFileSync(entry, 'utf8').includes('sourceMappingURL='), 'preview keeps sourceMappingURL comments');
  });

  it('cleans up the fixture', () => {
    rmSync(fixture, { recursive: true, force: true });
    assert.equal(existsSync(fixture), false);
  });
});

// Minimal sourcemap VLQ decoder — just enough to prove the uploaded map can
// resolve minified positions back to source files and lines.
function collectMappings(map) {
  const chars = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
  const decodeVlq = (mappings, start) => {
    let result = 0;
    let shift = 0;
    let index = start;
    for (; index < mappings.length; index++) {
      const digit = chars.indexOf(mappings[index]);
      const continuation = digit & 32;
      result += (digit & 31) << shift;
      if (!continuation) {
        const negative = result & 1;
        result >>= 1;
        return { value: negative ? -result : result, next: index + 1 };
      }
      shift += 5;
    }
    throw new Error('truncated VLQ segment');
  };
  const segments = [];
  let sourceIndex = 0;
  let sourceLine = 0;
  let sourceColumn = 0;
  let nameIndex = 0;
  for (const line of map.mappings.split(';')) {
    let generatedColumn = 0;
    let position = 0;
    while (position < line.length) {
      const fields = [];
      while (position < line.length && line[position] !== ',') {
        const decoded = decodeVlq(line, position);
        fields.push(decoded.value);
        position = decoded.next;
      }
      position += 1;
      if (fields.length >= 4) {
        generatedColumn += fields[0];
        sourceIndex += fields[1];
        sourceLine += fields[2];
        sourceColumn += fields[3];
        if (fields.length >= 5) nameIndex += fields[4];
        segments.push({
          source: map.sources[sourceIndex],
          line: sourceLine,
          column: sourceColumn,
          generatedColumn,
          name: fields.length >= 5 ? map.names[nameIndex] : undefined,
        });
      }
    }
  }
  return segments;
}

describe('production sourcemap wiring', () => {
  const viteConfigSource = readFileSync(resolve(repoRoot, 'vite.config.ts'), 'utf8');
  const proViteConfigSource = readFileSync(resolve(repoRoot, 'pro-test', 'vite.config.ts'), 'utf8');

  it('gates public maps off in production even with WM_EMIT_SOURCEMAPS=1', () => {
    assert.match(viteConfigSource, /const isProductionDeploy = process\.env\.VERCEL_ENV === 'production'/);
    assert.match(viteConfigSource, /const publishSourceMapsPublicly = emitPublicSourceMaps && !isProductionDeploy/);
    assert.match(viteConfigSource, /filesToDeleteAfterUpload:\s*publishSourceMapsPublicly \? \[\] : \['dist\/\*\*\/\*\.map'\]/);
  });

  it('registers the scrub as the last root build plugin, production-only', () => {
    assert.match(
      viteConfigSource,
      /sourcemapScrubPlugin\(\{\s*outDir: resolve\(__dirname, 'dist'\),\s*enabled: isProductionDeploy,?\s*\}\)/,
    );
    // The scrub must run after the service worker is generated.
    assert.ok(
      viteConfigSource.indexOf('VitePWA({') < viteConfigSource.indexOf('sourcemapScrubPlugin({'),
      'scrub plugin must be registered after VitePWA',
    );
  });

  it('keeps /pro maps Sentry-only in every environment', () => {
    assert.match(proViteConfigSource, /sourcemap:\s*uploadSourceMapsToSentry/);
    assert.match(proViteConfigSource, /filesToDeleteAfterUpload:\s*\['\.\.\/public\/pro\/\*\*\/\*\.map'\]/);
    assert.match(
      proViteConfigSource,
      /sourcemapScrubPlugin\(\{\s*outDir: path\.resolve\(__dirname, '\.\.\/public\/pro'\),\s*enabled: true,?\s*\}\)/,
    );
  });
});

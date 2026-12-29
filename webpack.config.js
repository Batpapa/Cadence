const path = require('path');
const fs = require('fs');
const crypto = require('crypto');
const { execFile, execFileSync } = require('child_process');
const { lazyParts } = require('./scripts/lazy-parts.js');
const webpack = require('webpack');
const HtmlWebpackPlugin = require('html-webpack-plugin');
const MiniCssExtractPlugin = require('mini-css-extract-plugin');
const CopyPlugin = require('copy-webpack-plugin');

const TEMPLATE = './src/index.html';

/** The Session widget (src/thesessionEmbed/main.tsx): its own entry and its
 *  own page, two folders down from the app. Only its HTML lives there — its
 *  bundle, the worker and the WASM sit at the root with everything else, and
 *  the page finds them through thesessionEmbed/publicPath.ts. */
const EMBED_ENTRY = 'thesessionEmbed';
const EMBED_PAGE = 'TuneAnalyser/thesession-embed/index.html';

/** The standalone pages (src/standalone/, 2026-10-26; Transcription/ since
 *  2026-11-28): the app's modules for using once, one folder down from the app, their bundles at the
 *  root beside the rest as the widget's are. */
const STANDALONE = [
  {
    entry: 'standaloneAnalyser', file: 'standalone-analyser', src: './src/standalone/analyser.tsx', page: 'TuneAnalyser/index.html',
    title: 'Tune analyser — Cadence',
    description: 'Name the Irish tunes being played: listen with the microphone, or open a recording. Free, nothing to sign up for.',
  },
  {
    entry: 'standaloneTrending', file: 'standalone-trending', src: './src/standalone/trending.tsx', page: 'Trending/index.html',
    title: 'Trending tunes — Cadence',
    description: "The tunes gaining ground on The Session, week by week, from its members' tunebooks.",
  },
  {
    entry: 'standaloneTranscription', file: 'standalone-transcription', src: './src/standalone/transcription.tsx', page: 'Transcription/index.html',
    title: 'Transcription — Cadence',
    description: 'Turn a recording of a tune into ABC sheet music, to listen to, correct and export. Free, nothing to sign up for.',
  },
];

/** A bundle's name, by its entry: the app's and its chunks keep exactly the
 *  names they had with a single entry. */
function bundleName(chunkName, isDev) {
  const own = chunkName === EMBED_ENTRY ? 'thesession-embed'
    : STANDALONE.find(s => s.entry === chunkName)?.file;
  const base = own ?? 'bundle';
  return isDev ? `${base}.js` : `${base}.[contenthash].js`;
}

const CSP_PLACEHOLDER = '%CSP%';

/**
 * CSP hashes for every inline script in the FINAL html.
 *
 * The theme bootstrap has to run before the first paint (it paints the
 * background so a light-theme user does not get a dark flash), so it cannot
 * move into the bundle, and an inline script needs an explicit hash once
 * 'unsafe-inline' is gone.
 *
 * Hashing the emitted markup rather than the template is not a detail: in
 * production html-webpack-plugin minifies the document and strips the
 * whitespace around inline script bodies, so a hash taken from src/index.html
 * does not match what the browser ends up parsing — which would block the
 * script and leave every user on an unstyled flash. Measured, not assumed.
 *
 * The HTML parser also normalises CRLF to LF before the script text reaches the
 * DOM, so hash the LF form — otherwise this breaks on a Windows checkout only.
 */
function inlineScriptHashes(html) {
  return [...html.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)]
    .map(m => `'sha256-${crypto.createHash('sha256').update(m[1].replace(/\r\n/g, '\n'), 'utf8').digest('base64')}'`);
}

/**
 * Deliberately narrow: no `default-src`, so connect/img/media/frame/font/style
 * stay exactly as permissive as they are today. This is a second line of
 * defence behind the sanitiser in markdown.ts, not a rewrite of the app's
 * network policy — and a wrong `connect-src` would break Drive sync or the
 * tune imports for real users, which is a far worse outcome than the narrower
 * policy. The four directives here are the ones that actually blunt an
 * injected payload:
 *   - script-src without 'unsafe-inline' kills inline event handlers
 *     (`<img src=x onerror=…>`, the realistic vector through imported notes);
 *   - object-src 'self' blob: kills <object>/<embed> payloads from anywhere
 *     else. Not 'none', which it was from 2026-09-06 to 14: the file viewer
 *     shows a PDF attachment in an <embed> fed by a blob: URL, and 'none'
 *     blocked every one of them — an empty frame, for every user, on every
 *     browser (confirmed in Chrome with this exact policy; field report from
 *     a user whose PDFs "mostly" stopped opening);
 *   - base-uri 'self' stops an injected <base> from redirecting every
 *     relative URL, including the bundle;
 *   - form-action 'self' stops an injected form from sending what is typed in
 *     it to another site. Cadence itself has no form to submit.
 *
 * `blob:` is required by the PCM AudioWorklet, which loads its processor from
 * an object URL (session/audio/pcmWorklet.ts). It is a real limit on what this
 * policy can promise — code that can already run could still execute a blob —
 * so the sanitiser, not this, is what closes the hole.
 *
 * 'wasm-unsafe-eval' is required by the transcriptor (decoder and index
 * search), ABC reader (abccontour) and web-demuxer WASM modules; without it the Sessions
 * feature stops working entirely.
 *
 * 'unsafe-eval' is required too, and in production, not only for dev's
 * eval-source-map. web-demuxer runs its demuxer in a worker built from a blob
 * (base64 inside its bundle), and a blob worker inherits THIS policy; its
 * emscripten/embind glue builds its invokers with `new Function`. Without it
 * the demuxer dies on load, every file import silently falls back to decoding
 * the whole recording in one go, and a long one then fails for lack of memory.
 * That shipped for a week (2026-09-06 → 13) unnoticed: a grep of the bundles
 * for eval cannot see into the base64, short files still decode whole, and dev
 * — which always had 'unsafe-eval' — never showed it. What this gives up is
 * string-to-code sinks for code that is already running; the vector the policy
 * exists for, inline handlers, stays blocked. And dev is now genuinely the
 * same policy as production, which is the point: a CSP that only exists in
 * production is first tested by users.
 */
function contentSecurityPolicy(html) {
  const script = [
    "'self'",
    "'wasm-unsafe-eval'",
    'blob:',
    ...inlineScriptHashes(html),
    // Google Identity Services, the only outside script (driveService.ts):
    // Google documents /gsi/client, and the whole /gsi/ folder is let through
    // in case that script calls a neighbour — a blocked one means users
    // silently lose Drive sync. Not the three Google domains it was until
    // 2026-12-28: accounts.google.com and www.gstatic.com also serve scripts
    // listed as ways around a CSP (Google's csp-evaluator).
    'https://accounts.google.com/gsi/',
    "'unsafe-eval'",
  ].join(' ');
  return [`script-src ${script}`, "object-src 'self' blob:", "base-uri 'self'", "form-action 'self'"].join('; ');
}

/** Substitutes the real policy into index.html once the document is final —
 *  after html-webpack-plugin has injected the bundle tags and minified, which
 *  is the only point where the inline scripts can be hashed correctly. Throws
 *  rather than shipping the placeholder: a page whose CSP never got filled in
 *  is a page with no policy at all, and that should fail the build loudly. */
class CspPlugin {
  apply(compiler) {
    compiler.hooks.compilation.tap('CspPlugin', (compilation) => {
      HtmlWebpackPlugin.getHooks(compilation).beforeEmit.tapAsync('CspPlugin', (data, cb) => {
        if (!data.html.includes(CSP_PLACEHOLDER)) {
          cb(new Error(`index.html: ${CSP_PLACEHOLDER} not found — the Content-Security-Policy meta would ship empty`));
          return;
        }
        data.html = data.html.replace(CSP_PLACEHOLDER, contentSecurityPolicy(data.html));
        cb(null, data);
      });
    });
  }
}

// Runs ts-prune after compilation and injects unused-export lines as webpack errors.
// Skipped in dev mode (too slow for watch). Lines marked "(used in module)" are filtered
// out — they are type-only exports erased at compile time and rarely a real problem.
class TsPrunePlugin {
  apply(compiler) {
    compiler.hooks.afterEmit.tapAsync('TsPrunePlugin', (compilation, callback) => {
      // vendor/ is generated code (wasm-bindgen output) — not ours to prune.
      // transcriptor/src exports what its Node benches read too, and its `.ts` imports are
      // beyond ts-prune's TypeScript (4.x): every one would read as unused (.ts-prunerc).
      execFile(process.execPath, [require.resolve('ts-prune/lib/index.js'), '--ignore', 'vendor|transcriptor.src'], { cwd: __dirname }, (err, stdout) => {
        const lines = stdout.trim().split('\n').filter(l => l && !l.includes('(used in module)'));
        for (const line of lines) {
          compilation.errors.push(new compilation.compiler.webpack.WebpackError(`[ts-prune] ${line.replace(/\\/g, '/')}`));
        }
        // Unused exports are no failure of the tool's: without this, one that
        // no longer starts would read as "nothing unused".
        if (err) compilation.errors.push(new compilation.compiler.webpack.WebpackError(`[ts-prune] ${err.message}`));
        callback();
      });
    });
  }
}

/**
 * What this build is, shown to people (Settings → About, the welcome screen)
 * and compared by the running app against the deployed version.json.
 *
 * `version` is the date of the last commit, not of the build: two builds of the
 * same code say the same thing, and "the version from Monday" is something a
 * user can repeat back. `commit` is what support actually needs — it names the
 * exact code. There is no hand-bumped number: package.json said 1.0.0 across
 * 439 commits, and a number someone has to remember to change is a number that
 * lies.
 *
 * `build` is what the update check compares, and it is unique per build on
 * purpose. The comparison asks "is the deployed app a different one from this
 * one", never "is it newer" — so it needs no ordering. A redeploy of the same
 * commit, as every Monday, is told by `commit` and offered to nobody.
 */
function buildInfo() {
  const git = (...args) => execFileSync('git', args, { cwd: __dirname, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim();
  let info;
  try {
    info = {
      version: git('log', '-1', '--format=%cs').replace(/-/g, '.'),
      commit:  git('rev-parse', '--short=7', 'HEAD'),
      dirty:   git('status', '--porcelain') !== '',
    };
  } catch {
    // No git (a source zip): still a valid build, just an anonymous one.
    info = { version: '0000.00.00', commit: 'unknown', dirty: true };
  }
  return { ...info, build: `${info.commit}-${Date.now().toString(36)}` };
}

/** Emits version.json: this build's identity, the files it boots from (so a
 *  running older app can fetch them BEFORE offering to reload), and every file
 *  it ships (so the app can drop from the service worker's cache whatever no
 *  longer belongs to any live build) — see services/updateService.ts. At the
 *  REPORT stage, after RealContentHashPlugin has settled the final
 *  contenthashed names. */
/** The Drive format older code must have to touch the Drive at all (see
 *  src/services/driveFormat.ts): null = no requirement, the check inactive.
 *  3 since the notes became a list (2026-12-15): the builds from 2026-12-06
 *  to 2026-12-11 know this check but not the forced update. Next planned:
 *  before lifting identityPolicy's ONE_IDENTITY_PER_ACCOUNT. Never above the
 *  build's own DRIVE_FORMAT (checked below): the deployed version would stop
 *  itself. */
const MIN_DRIVE_FORMAT = 3;

/** This build's DRIVE_FORMAT (src/services/driveFormat.ts), read from the
 *  file as schemaVersion() reads its number. */
function driveFormat() {
  const text = fs.readFileSync(path.join(__dirname, 'src/services/driveFormat.ts'), 'utf8');
  const found = /export const DRIVE_FORMAT = (\d+);/.exec(text);
  if (!found) throw new Error('src/services/driveFormat.ts: DRIVE_FORMAT not found as a plain number');
  return Number(found[1]);
}

/** MIN_DRIVE_FORMAT as version.json carries it, or nothing. */
function minDriveFormat() {
  if (MIN_DRIVE_FORMAT === null) return {};
  if (MIN_DRIVE_FORMAT > driveFormat()) throw new Error('MIN_DRIVE_FORMAT is above this build\'s DRIVE_FORMAT: the deployed version would stop itself');
  return { minDriveFormat: MIN_DRIVE_FORMAT };
}

/** The state version this build writes (src/services/schemaVersion.ts), read
 *  from the file rather than restated: in version.json, it is what makes an
 *  older running build stop for the update (src/services/updateRequired.ts). */
function schemaVersion() {
  const text = fs.readFileSync(path.join(__dirname, 'src/services/schemaVersion.ts'), 'utf8');
  const found = /export const SCHEMA_VERSION = (\d+);/.exec(text);
  if (!found) throw new Error('src/services/schemaVersion.ts: SCHEMA_VERSION not found as a plain number');
  return Number(found[1]);
}

/** The manual lever (src/services/updateRequired.ts): every build made before
 *  this moment must update, for an emergency — a bug that must not stay on
 *  anyone's device. An ISO date-time, e.g. '2026-12-11T09:00:00Z', no later
 *  than the deploy carrying it (a build made after it is not held); null =
 *  none. It holds for as long as it stays here. */
const MANDATORY_SINCE = null;

/** MANDATORY_SINCE as version.json carries it, or nothing. Refused at build:
 *  a time with no zone (read as the build machine's local time, which the CI's
 *  UTC is not), and a time to come — later than this very build, it would hold
 *  the deployed version itself, with nothing to move to. */
function mandatorySince(builtAt) {
  if (MANDATORY_SINCE === null) return {};
  if (!/(Z|[+-]\d\d:\d\d)$/.test(MANDATORY_SINCE)) throw new Error('MANDATORY_SINCE needs a zone: end it with Z or an offset');
  const at = Date.parse(MANDATORY_SINCE);
  if (Number.isNaN(at)) throw new Error('MANDATORY_SINCE is not a date');
  if (at > builtAt) throw new Error('MANDATORY_SINCE is later than this build: the deployed version would hold itself');
  return { minBuiltAt: at };
}

class VersionPlugin {
  constructor(info) { this.info = info; }
  apply(compiler) {
    compiler.hooks.thisCompilation.tap('VersionPlugin', (compilation) => {
      compilation.hooks.processAssets.tap(
        { name: 'VersionPlugin', stage: webpack.Compilation.PROCESS_ASSETS_STAGE_REPORT },
        () => {
          const assets = [...compilation.entrypoints.get('main').getFiles()].filter(f => /\.(js|css)$/.test(f));
          const files = Object.keys(compilation.assets).filter(f => !f.endsWith('.LICENSE.txt'));
          const drive = minDriveFormat();
          const mandatory = mandatorySince(parseInt(this.info.build.slice(this.info.build.lastIndexOf('-') + 1), 36));
          compilation.emitAsset('version.json', new webpack.sources.RawSource(JSON.stringify({ ...this.info, assets, files, parts: lazyParts(compilation, 'main', files), ...drive, schemaVersion: schemaVersion(), ...mandatory })));
        },
      );
    });
  }
}

module.exports = (env, argv) => {
  const isDev = argv.mode === 'development';
  const info = buildInfo();

  return {
    name: 'cadence',
    entry: {
      main: './src/main.ts',
      [EMBED_ENTRY]: './src/thesessionEmbed/main.tsx',
      ...Object.fromEntries(STANDALONE.map(s => [s.entry, s.src])),
    },
    output: {
      path:       path.resolve(__dirname, 'dist'),
      // A function only to give the widget its own name: the app's bundle and
      // chunks keep exactly the names they had with a single entry — chunkFilename
      // is what webpack inferred from 'bundle.js' / 'bundle.[contenthash].js', and
      // a function filename would otherwise turn it into '[id].js'.
      filename:   ({ chunk }) => bundleName(chunk?.name, isDev),
      chunkFilename: isDev ? '[id].bundle.js' : 'bundle.[contenthash].js',
      clean:      true,
      publicPath: isDev ? undefined : '',
    },
    resolve: {
      extensions: ['.tsx', '.ts', '.js'],
      // transcriptor/src's imports, written `./x.ts` and emitted `./x.js` (tsconfig's
      // rewriteRelativeImportExtensions): the `.ts` file first
      extensionAlias: { '.js': ['.ts', '.js'] },
      // Signalsmith Stretch's file, imported as text (`?raw`) and run untouched
      // from a Blob URL (see audioPlayer.ts). Through an alias because the
      // package's `exports` map refuses a query on its entry point.
      alias: {
        'signalsmith-stretch.mjs$': path.resolve(__dirname, 'node_modules/signalsmith-stretch/SignalsmithStretch.mjs'),
      },
    },
    module: {
      rules: [
        // `import src from '…?raw'`: the file's text, as a string — Vite's
        // spelling, so vitest reads the same import. For code run from a Blob
        // URL (Signalsmith Stretch, see audioPlayer.ts): a separate file
        // would be one the service worker does not precache.
        {
          resourceQuery: /raw/,
          type: 'asset/source',
        },
        {
          test: /\.tsx?$/,
          use: 'ts-loader',
          exclude: /node_modules/,
        },
        // libheif-js's WASM bundle (services/heicWorker.ts) asks `typeof
        // __filename` to find out whether it runs under Node. In an ES module
        // webpack answers "string" to that test but leaves the name itself
        // undefined, and the worker died on load ("__filename is not
        // defined", 2026-11-08). Left alone, the test says "undefined" in a
        // browser, as it should.
        {
          test: /[\\/]libheif-js[\\/]libheif-wasm[\\/].*\.mjs$/,
          parser: { node: false },
        },
        {
          test: /\.css$/,
          use: [
            isDev ? 'style-loader' : MiniCssExtractPlugin.loader,
            'css-loader',
            'postcss-loader',
          ],
        },
        {
          test: /\.(woff2?|ttf)$/,
          type: 'asset/resource',
          generator: { filename: 'fonts/[name].[hash:8][ext]' },
        },
      ],
    },
    plugins: [
      // `chunks`: by default each page would load every entry.
      new HtmlWebpackPlugin({ template: TEMPLATE, chunks: ['main'] }),
      // publicPath: the page's own links to the bundle and the stylesheet,
      // relative to where it sits. What the bundle loads after that is
      // publicPath.ts's business.
      new HtmlWebpackPlugin({
        template: './src/thesessionEmbed/index.html',
        filename: EMBED_PAGE,
        chunks: [EMBED_ENTRY],
        publicPath: '../../',
      }),
      ...STANDALONE.map(s => new HtmlWebpackPlugin({
        template: './src/standalone/page.html',
        filename: s.page,
        chunks: [s.entry],
        publicPath: '../',
        title: s.title,
        description: s.description,
      })),
      new CspPlugin(),
      new webpack.DefinePlugin({ __APP_VERSION__: JSON.stringify(info) }),
      new VersionPlugin(info),
      ...(!isDev ? [new TsPrunePlugin()] : []),
      ...(!isDev ? [new MiniCssExtractPlugin({ filename: 'styles.[contenthash].css' })] : []),
      ...(!isDev ? [new CopyPlugin({
        patterns: [
          { from: 'src/icons',         to: 'icons' },
          { from: 'src/manifest.json', to: 'manifest.json' },
          { from: 'src/sw.js',         to: 'sw.js' },
          { from: 'src/privacy.html',  to: 'privacy.html' },
          { from: 'src/terms.html',    to: 'terms.html' },
          { from: 'src/robots.txt',    to: 'robots.txt' },
          { from: 'src/sitemap.xml',   to: 'sitemap.xml' },
          { from: 'src/googleadb03431aeef178b.html', to: 'googleadb03431aeef178b.html' },
          // pdf.js's data for the PDF fallback (src/components/pdfCanvas.ts),
          // fetched only by a PDF that needs it on a browser with no viewer of
          // its own. Not the PDF-scripting engine (quickjs): nothing here runs
          // a PDF's scripts. The licences travel with the binaries.
          { from: 'node_modules/pdfjs-dist/standard_fonts', to: 'pdfjs/standard_fonts' },
          { from: 'node_modules/pdfjs-dist/wasm', to: 'pdfjs/wasm', globOptions: { ignore: ['**/quickjs-eval.*'] } },
        ],
      })] : []),
    ],
    devServer: {
      port: 3002,
      hot: true,
      // A save that failed has already been shown to the user by saveHealth,
      // which tags the error; the rejection that `void mutate(…)` leaves is not
      // a crash, and the full-screen overlay would say it is one.
      client: {
        overlay: {
          runtimeErrors: (error) => !(error && error[Symbol.for('cadence.saveReported')]),
        },
      },
      // Mirrors the CopyPlugin patterns above (which only run in production) —
      // without this, static files like privacy.html/terms.html 404 in dev.
      // pdf.js's fonts and decoders are served from the package itself, at the
      // same /pdfjs/ paths the CopyPlugin gives them in production.
      static: [
        { directory: path.resolve(__dirname, 'src') },
        { directory: path.resolve(__dirname, 'node_modules/pdfjs-dist'), publicPath: '/pdfjs' },
      ],
    },
    devtool: isDev ? 'eval-source-map' : false,
  };
};

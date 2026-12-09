/* Cadence — diagnostic page for a phone whose browser cannot start a recording.
 *
 * 2026-12-09, /e/OS on a Fairphone 3 (WebView 158.0.8127.42+e1, and the same in
 * its browser on the site): `audioWorklet.addModule(blob:…)` fails with
 * « Failed to load worklet module script: blob:… (Network error) »
 * (session/audio/pcmWorklet.ts), and the recognition index, a large IndexedDB
 * value, cannot be read back (« Failed to read large IndexedDB value »). This
 * page tries each way of loading code and of storing a large value, once under
 * the app's own CSP (index.html) and once without one (sans-csp.html, in a
 * hidden frame), and shows a report to copy. Nothing is sent anywhere; the
 * test database is deleted at the end.
 *
 * Kept under icons/ because that folder is copied to the site as it is
 * (webpack.config.js's CopyPlugin): no build change for a temporary page.
 * Delete the folder once the question is settled. */
'use strict';

const TIMEOUT_MS = 20000;
const FRAME_TIMEOUT_MS = 180000;
const WITH_CSP = document.documentElement.dataset.variant === 'csp';
const IN_FRAME = window.parent !== window;
const KB = 1024;
const MB = 1024 * 1024;

function errorText(e) {
  if (e && typeof e === 'object' && 'name' in e && 'message' in e) return e.name + ': ' + e.message;
  return String(e);
}

function withTimeout(promise, ms) {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, reject) => {
      timer = setTimeout(() => reject(new Error('délai dépassé (' + ms / 1000 + ' s)')), ms);
    }),
  ]).finally(() => clearTimeout(timer));
}

/** Random, so that nothing compresses it below the size where Chromium keeps
 *  an IndexedDB value apart, as a blob (64 KB). */
function randomBytes(n) {
  const bytes = new Uint8Array(n);
  for (let i = 0; i < n; i += 65536) crypto.getRandomValues(bytes.subarray(i, Math.min(n, i + 65536)));
  return bytes;
}

const sizeText = n => (n >= MB ? n / MB + ' Mo' : n / KB + ' Ko');

// ── Blobs ─────────────────────────────────────────────────────────────────────

async function readBlob(size) {
  const buf = await new Blob([randomBytes(size)]).arrayBuffer();
  if (buf.byteLength !== size) throw new Error(buf.byteLength + ' octets lus au lieu de ' + size);
  return sizeText(size) + ' lus';
}

async function fetchBlob(size) {
  const url = URL.createObjectURL(new Blob([randomBytes(size)]));
  try {
    const buf = await (await fetch(url)).arrayBuffer();
    if (buf.byteLength !== size) throw new Error(buf.byteLength + ' octets lus au lieu de ' + size);
    return sizeText(size) + ' lus';
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function workerFromBlob() {
  const url = URL.createObjectURL(new Blob(["postMessage('pong');"], { type: 'application/javascript' }));
  const worker = new Worker(url);
  try {
    return await new Promise((resolve, reject) => {
      worker.onmessage = e => resolve('réponse : ' + e.data);
      worker.onerror = e => { e.preventDefault(); reject(new Error(e.message || 'erreur du worker')); };
    });
  } finally {
    worker.terminate();
    URL.revokeObjectURL(url);
  }
}

async function importFromBlob() {
  const url = URL.createObjectURL(new Blob(['export const answer = 42;'], { type: 'text/javascript' }));
  try {
    const mod = await import(url);
    return 'module lu (answer = ' + mod.answer + ')';
  } finally {
    URL.revokeObjectURL(url);
  }
}

// ── Worklets ──────────────────────────────────────────────────────────────────
// Each in its own AudioContext, closed after: a processor name registers once
// per context. No microphone: the module fails before any sound is involved.

let processorCount = 0;

async function workletFrom(where) {
  const name = where === 'file' ? 'diag-file-processor' : 'diag-processor-' + (++processorCount);
  const source = "registerProcessor('" + name + "', class extends AudioWorkletProcessor { process() { return true; } });";
  let url;
  let revoke = () => {};
  if (where === 'file') {
    url = new URL('worklet.js', location.href).href;
  } else if (where === 'data') {
    url = 'data:text/javascript;base64,' + btoa(source);
  } else {
    // 'application/javascript' is what the app gives (pcmWorklet.ts).
    url = URL.createObjectURL(new Blob([source], { type: where }));
    revoke = () => URL.revokeObjectURL(url);
  }
  const ctx = new AudioContext();
  try {
    await ctx.audioWorklet.addModule(url);
    new AudioWorkletNode(ctx, name);
    return 'module chargé, processeur créé';
  } finally {
    revoke();
    await ctx.close().catch(() => { /* nothing to free */ });
  }
}

// ── IndexedDB ─────────────────────────────────────────────────────────────────
// A database of its own, never the app's. Written, closed, opened again, read:
// the read the app does at the start of a recording.

const DB_NAME = 'cadence-diagnostic-' + (WITH_CSP ? 'csp' : 'sans-csp');

function request(req) {
  return new Promise((resolve, reject) => {
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error);
  });
}

function openDb() {
  const req = indexedDB.open(DB_NAME, 1);
  req.onupgradeneeded = () => req.result.createObjectStore('kv');
  return request(req);
}

function finished(tx) {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
    tx.onabort = () => reject(tx.error || new Error('transaction annulée'));
  });
}

async function idbRoundTrip(value, check) {
  let db = await openDb();
  try {
    const tx = db.transaction('kv', 'readwrite');
    tx.objectStore('kv').put(value, 'v');
    await finished(tx);
  } finally {
    db.close();
  }
  db = await openDb();
  try {
    const got = await request(db.transaction('kv').objectStore('kv').get('v'));
    return await check(got);
  } finally {
    db.close();
  }
}

function idbBytes(size) {
  const bytes = randomBytes(size);
  return idbRoundTrip({ bytes }, got => {
    if (!got || !got.bytes || got.bytes.length !== size || got.bytes[size - 1] !== bytes[size - 1]) {
      throw new Error('valeur relue différente');
    }
    return sizeText(size) + ' écrits puis relus';
  });
}

function idbBlob(size) {
  return idbRoundTrip(new Blob([randomBytes(size)]), async got => {
    const buf = await got.arrayBuffer();
    if (buf.byteLength !== size) throw new Error(buf.byteLength + ' octets relus au lieu de ' + size);
    return 'Blob de ' + sizeText(size) + ' écrit puis relu';
  });
}

// ── The run ───────────────────────────────────────────────────────────────────

const TESTS = [
  ['Blob 1 Ko, lu directement', () => readBlob(KB)],
  ['Blob 5 Mo, lu directement', () => readBlob(5 * MB)],
  ['fetch(blob:) 1 Ko', () => fetchBlob(KB)],
  ['fetch(blob:) 5 Mo', () => fetchBlob(5 * MB)],
  ['Worker depuis blob:', workerFromBlob],
  ['import() depuis blob:', importFromBlob],
  ["Worklet depuis blob: (comme l'appli)", () => workletFrom('application/javascript')],
  ['Worklet depuis blob: (text/javascript)', () => workletFrom('text/javascript')],
  ['Worklet depuis data:' + (WITH_CSP ? " (refusé par la politique de l'appli : normal)" : ''), () => workletFrom('data')],
  ['Worklet depuis un fichier', () => workletFrom('file')],
  ['IndexedDB 1 Ko', () => idbBytes(KB)],
  ['IndexedDB 100 Ko', () => idbBytes(100 * KB)],
  ['IndexedDB 1 Mo', () => idbBytes(MB)],
  ['IndexedDB 8 Mo', () => idbBytes(8 * MB)],
  ['IndexedDB Blob 1 Mo', () => idbBlob(MB)],
];

async function runTests(onLine) {
  const lines = [];
  const say = line => { lines.push(line); onLine(line); };
  for (const [name, fn] of TESTS) {
    const t0 = performance.now();
    let line;
    try {
      const detail = await withTimeout(Promise.resolve().then(fn), TIMEOUT_MS);
      line = 'OK     ' + name + ' : ' + detail;
    } catch (e) {
      line = 'ÉCHEC  ' + name + ' : ' + errorText(e);
    }
    say(line + ' (' + Math.round(performance.now() - t0) + ' ms)');
  }
  try {
    await withTimeout(request(indexedDB.deleteDatabase(DB_NAME)), TIMEOUT_MS);
  } catch (e) {
    say('(base de test non supprimée : ' + errorText(e) + ')');
  }
  return lines;
}

async function environment() {
  const lines = [];
  lines.push('Navigateur : ' + navigator.userAgent);
  const uad = navigator.userAgentData;
  if (uad && uad.getHighEntropyValues) {
    try {
      const h = await uad.getHighEntropyValues(['fullVersionList', 'platformVersion', 'model']);
      if (h.fullVersionList) lines.push('Moteur : ' + h.fullVersionList.map(b => b.brand + ' ' + b.version).join(', '));
      lines.push('Système : ' + (h.platform || '') + ' ' + (h.platformVersion || '') + (h.model ? ', ' + h.model : ''));
    } catch { /* not given: the user agent above says enough */ }
  }
  if (navigator.deviceMemory) lines.push('Mémoire (approx.) : ' + navigator.deviceMemory + ' Go');
  if (navigator.storage && navigator.storage.estimate) {
    try {
      const e = await navigator.storage.estimate();
      lines.push('Stockage du site : ' + Math.round(e.usage / MB) + ' Mo utilisés sur ' + Math.round(e.quota / MB) + ' Mo permis');
    } catch (e) {
      lines.push('Stockage du site : ' + errorText(e));
    }
  }
  lines.push('Service worker : ' + (navigator.serviceWorker && navigator.serviceWorker.controller ? 'actif' : 'aucun'));
  return lines;
}

/** The same tests, without a policy: sans-csp.html in a hidden frame. */
function runInFrame() {
  return new Promise(resolve => {
    const frame = document.createElement('iframe');
    const timer = setTimeout(() => { cleanup(); resolve(['ÉCHEC  la page sans politique n\'a pas répondu']); }, FRAME_TIMEOUT_MS);
    function onMessage(e) {
      if (e.origin !== location.origin || !e.data || e.data.type !== 'cadence-diagnostic') return;
      cleanup();
      resolve(e.data.lines);
    }
    function cleanup() {
      clearTimeout(timer);
      window.removeEventListener('message', onMessage);
      frame.remove();
    }
    window.addEventListener('message', onMessage);
    frame.style.cssText = 'width:0;height:0;border:0;position:absolute';
    frame.src = 'sans-csp.html';
    document.body.appendChild(frame);
  });
}

if (IN_FRAME) {
  runTests(() => {}).then(lines => window.parent.postMessage({ type: 'cadence-diagnostic', lines }, location.origin));
} else {
  const runButton = document.getElementById('run');
  const report = document.getElementById('report');
  const actions = document.getElementById('actions');
  const copyButton = document.getElementById('copy');
  const shareButton = document.getElementById('share');
  const add = line => { report.textContent += line + '\n'; };

  runButton.addEventListener('click', async () => {
    runButton.disabled = true;
    runButton.textContent = 'Diagnostic en cours…';
    actions.hidden = true;
    report.textContent = '';
    add('Diagnostic Cadence du ' + new Date().toLocaleString('fr-FR'));
    for (const line of await environment()) add(line);
    add('');
    add("— Avec la politique de sécurité de l'appli —");
    await runTests(add);
    add('');
    add('— Sans politique de sécurité —');
    for (const line of await runInFrame()) add(line);
    runButton.disabled = false;
    runButton.textContent = 'Relancer le diagnostic';
    actions.hidden = false;
    if (!navigator.share) shareButton.hidden = true;
  });

  copyButton.addEventListener('click', async () => {
    try {
      await navigator.clipboard.writeText(report.textContent);
      copyButton.textContent = 'Copié';
    } catch {
      // No clipboard here: the report selected, for a long press to copy.
      const range = document.createRange();
      range.selectNodeContents(report);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
      copyButton.textContent = 'Sélectionné : appui long pour copier';
    }
  });

  shareButton.addEventListener('click', () => {
    navigator.share({ text: report.textContent }).catch(() => { /* closed, nothing to do */ });
  });
}

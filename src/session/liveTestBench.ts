// What a test of the real live recording needs of a browser: imported first,
// it stands in for the storages, the document and MediaRecorder.

// ── The browser the store and the database expect ────────────────────────────
class MemStorage {
  map = new Map<string, string>();
  get length() { return this.map.size; }
  key(i: number) { return [...this.map.keys()][i] ?? null; }
  getItem(k: string) { return this.map.get(k) ?? null; }
  setItem(k: string, v: string) { this.map.set(k, String(v)); }
  removeItem(k: string) { this.map.delete(k); }
  clear() { this.map.clear(); }
}
const g = globalThis as Record<string, unknown>;
const define = (k: string, value: unknown) => Object.defineProperty(g, k, { value, configurable: true, writable: true });
define('localStorage', new MemStorage());
define('sessionStorage', new MemStorage());
define('window', g);
const target = new EventTarget();
g.addEventListener ??= target.addEventListener.bind(target);
g.removeEventListener ??= target.removeEventListener.bind(target);
define('document', {
  addEventListener() {}, removeEventListener() {}, visibilityState: 'visible', hidden: false,
  documentElement: { classList: { toggle() {}, add() {}, remove() {} }, style: {} },
  createElement: () => ({ style: {}, classList: { add() {} } }),
});
define('location', { href: 'https://x/', pathname: '/', search: '', hash: '', origin: 'https://x' });
define('history', { state: null, replaceState() {}, pushState() {} });

export class FakeMediaRecorder {
  static last: FakeMediaRecorder;
  static isTypeSupported() { return true; }
  state = 'inactive';
  mimeType = 'audio/webm;codecs=opus';
  ondataavailable: ((e: { data: Blob }) => void) | null = null;
  onstop: (() => void) | null = null;
  constructor() { FakeMediaRecorder.last = this; }
  private whole = false;
  start(timeslice?: number) { this.state = 'recording'; this.whole = timeslice === undefined; }
  /** Asked for no pieces (recordedSample), it gives what it has at the end. */
  stop() {
    this.state = 'inactive';
    setTimeout(() => { if (this.whole) this.ondataavailable?.({ data: webmChunks(1)[0]! }); this.onstop?.(); }, 0);
  }
}
define('MediaRecorder', FakeMediaRecorder);

/** A WebM as MediaRecorder writes it, 5 s a piece: the header is in the first. */
export function webmChunks(count: number): Blob[] {
  const UNKNOWN = [1, 255, 255, 255, 255, 255, 255, 255];
  const size = (n: number) => (n < 0x7f ? [0x80 | n] : [0x40 | (n >> 8), n & 255]);
  const el = (id: number[], d: number[]) => [...id, ...size(d.length), ...d];
  const uint = (n: number) => { const o: number[] = []; do { o.unshift(n & 255); n = Math.floor(n / 256); } while (n > 0); return o; };
  const str = (s: string) => [...new TextEncoder().encode(s)];
  const head = [
    ...el([0x1a, 0x45, 0xdf, 0xa3], [...el([0x42, 0x86], [1]), ...el([0x42, 0xf7], [1]), ...el([0x42, 0xf2], [4]), ...el([0x42, 0xf3], [8]), ...el([0x42, 0x82], str('webm')), ...el([0x42, 0x87], [4]), ...el([0x42, 0x85], [2])]),
    0x18, 0x53, 0x80, 0x67, ...UNKNOWN,
    ...el([0x15, 0x49, 0xa9, 0x66], [...el([0x2a, 0xd7, 0xb1], uint(1_000_000)), ...el([0x4d, 0x80], str('Chrome')), ...el([0x57, 0x41], str('Chrome'))]),
    ...el([0x16, 0x54, 0xae, 0x6b], el([0xae], [...el([0xd7], [1]), ...el([0x73, 0xc5], [1]), ...el([0x83], [2]), ...el([0x86], str('A_OPUS')), ...el([0x63, 0xa2], [...str('OpusHead'), 1, 1, 0x38, 1, 0x80, 0xbb, 0, 0, 0, 0, 0]), ...el([0xe1], [...el([0xb5], [0x47, 0x3b, 0x80, 0]), ...el([0x9f], [1])])])),
  ];
  return Array.from({ length: count }, (_, c) => {
    const b: number[] = c === 0 ? [...head] : [];
    b.push(0x1f, 0x43, 0xb6, 0x75, ...UNKNOWN, ...el([0xe7], uint(c * 4980)));
    for (let k = 0; k < 83; k++) {
      const rel = k * 60;
      b.push(...el([0xa3], [0x81, rel >> 8, rel & 255, 0x80, 0xfb, 3, ...Array.from({ length: 60 }, (_, i) => (c * 83 + k + i) & 255)]));
    }
    return new Blob([Uint8Array.from(b)]);
  });
}

export async function packets(file: Blob): Promise<number> {
  const mb = await import('mediabunny');
  const input = new mb.Input({ formats: mb.ALL_FORMATS, source: new mb.BlobSource(file) });
  const track = await input.getPrimaryAudioTrack();
  let n = 0;
  for await (const _ of new mb.EncodedPacketSink(track!).packets()) n++;
  return n;
}

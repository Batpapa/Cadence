import { initAbcContour, settingContour } from './abcContour';
import type { ContourInput } from './contourPool';

// ── One of the workers a first build of TheSession's index shares its contours
// among (contourPool.ts): a batch of settings in, their contours out, in order.

export interface ContourWorkerRequest { items: ContourInput[] }
export type ContourWorkerResponse = { contours: (string | null)[] } | { failed: string };

const ctx = self as unknown as {
  postMessage(msg: ContourWorkerResponse): void;
  onmessage: ((e: MessageEvent<ContourWorkerRequest>) => void) | null;
};

ctx.onmessage = e => {
  void initAbcContour().then(
    () => ctx.postMessage({ contours: e.data.items.map(settingContour) }),
  ).catch((err: unknown) => ctx.postMessage({ failed: String(err) }));
};

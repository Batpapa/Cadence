// The unified front-end bench's vitest runs (bounds-*-unified.test.ts, tempo-unified.test.ts).
export default {
  root: 'C:/Perso/IrishMusicExperiments/Cadence',
  define: {
    __APP_VERSION__: JSON.stringify({ version: '0000.00.00', commit: 'test', dirty: false, build: 'test' }),
  },
  test: {
    include: ['experiments/score-follow/*-unified.test.ts'],
    testTimeout: 36000000,
    disableConsoleIntercept: true,
  },
  server: { fs: { allow: ['C:/'] } },
};

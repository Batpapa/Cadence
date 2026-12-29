import { describe, expect, it } from 'vitest';
import { parseBackup } from './fullBackup';
import { readCardPackage } from './importExport';
import { importSessionFile } from './sessionShareService';
import { readZipBlob } from './zip';
import { describeFailure } from './networkRequest';
import { t } from './i18nService';

const said = (work: Promise<unknown>) => work.then(() => 'imported', e => describeFailure(e, words => words));
const file = (name: string, text = 'hello') => new File([text], name);

/** A zip of one compressed entry (method 8), as an ordinary archiver makes it. */
function deflated(name: string): Blob {
  const n = new TextEncoder().encode(name);
  const cd = new DataView(new ArrayBuffer(46 + n.length));
  cd.setUint32(0, 0x02014b50, true); cd.setUint16(10, 8, true); cd.setUint16(28, n.length, true);
  new Uint8Array(cd.buffer).set(n, 46);
  const end = new DataView(new ArrayBuffer(22));
  end.setUint32(0, 0x06054b50, true); end.setUint16(8, 1, true); end.setUint16(10, 1, true); end.setUint32(12, cd.byteLength, true);
  return new Blob([cd.buffer, end.buffer]);
}

describe('a file that cannot be imported', () => {
  it('is told in words, never in the code\'s', async () => {
    const unreadable = t('common.badFile.unreadable');
    expect(await said(parseBackup(file('x.cdb')))).toBe(unreadable);
    expect(await said(parseBackup(file('x.cdbf')))).toBe(unreadable);
    expect(await said(parseBackup(file('x.cdb', '{"a":1}')))).toBe(unreadable);
    expect(await said(readCardPackage(file('x.cdc')))).toBe(unreadable);
    expect(await said(importSessionFile(file('x.cds'), true, null))).toBe(unreadable);
    expect(await said(parseBackup(file('x.pdf')))).toContain('.cdbf');
    expect(await said(readCardPackage(file('x.pdf')))).toContain('.cdd');
    expect(await said(importSessionFile(file('x.pdf'), true, null))).toContain('.cds');
  });

  it('is told apart when another program zipped it again', async () => {
    expect(await said(readZipBlob(deflated('data.cdb')))).toBe(t('common.badFile.recompressed'));
  });
});

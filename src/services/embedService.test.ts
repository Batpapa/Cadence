import { describe, it, expect } from 'vitest';
import { embedAutoTitle, linkFileType } from './embedService';

describe('linkFileType', () => {
  const DRIVE = 'https://drive.google.com/file/d/1--C1FaXnyAlw5JfOZPhHPe--QLJDrLcP/view?usp=sharing';

  it('reads the type off the URL', () => {
    expect(linkFileType({ id: 'e', url: 'https://x.org/reel.abc', title: 'Reel' })).toBe('text/vnd.abc');
  });

  it('reads a Drive link by the name Drive gave when it was added, not by the label typed over it', () => {
    expect(linkFileType({ id: 'e', url: DRIVE, title: 'My reel', autoTitle: 'reel.abc' })).toBe('text/vnd.abc');
    expect(linkFileType({ id: 'e', url: DRIVE, title: 'Tune', autoTitle: 'tune.mp3' })).toBe('audio/mpeg');
  });

  it('says nothing for a Drive link with no name, or any link without an extension', () => {
    expect(linkFileType({ id: 'e', url: DRIVE, title: '', mode: 'link' })).toBe('');
    expect(linkFileType({ id: 'e', url: 'https://x.org/s/abc123', title: 'reel.abc' })).toBe('');
  });
});

describe('embedAutoTitle', () => {
  it('reads the stored platform name, not the label typed over it', () => {
    expect(embedAutoTitle({
      id: 'e', url: 'https://youtu.be/x', mode: 'embed',
      title: 'Nightride - Brian Finnegan', autoTitle: 'Nightride',
    })).toBe('Nightride');
  });

  it('takes the title of an embed stored before autoTitle existed', () => {
    expect(embedAutoTitle({ id: 'e', url: 'https://youtu.be/x', title: 'Nightride' })).toBe('Nightride');
    expect(embedAutoTitle({ id: 'e', url: 'https://youtu.be/x', title: 'Nightride', mode: 'embed' })).toBe('Nightride');
  });

  it('gives none for an external link, whose title was always typed', () => {
    expect(embedAutoTitle({ id: 'e', url: 'https://thesession.org', title: 'Forum', mode: 'link' })).toBeUndefined();
  });
});

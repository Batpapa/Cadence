import { describe, it, expect } from 'vitest';
import { detectPlatform, embedAutoTitle, linkFileType, playerUrl } from './embedService';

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

describe('detectPlatform', () => {
  it('knows a platform by its own domains only', () => {
    expect(detectPlatform('https://youtu.be/x')).toBe('youtube');
    expect(detectPlatform('https://music.youtube.com/watch?v=x')).toBe('youtube');
    expect(detectPlatform('https://open.spotify.com/track/1')).toBe('spotify');
    expect(detectPlatform('https://youtube.com.example.org/x')).toBeNull();
    expect(detectPlatform('https://notdeezer.com/x')).toBeNull();
  });
});

describe('playerUrl', () => {
  const player = (url: string, embedUrl?: string) => playerUrl({ id: 'e', url, title: 't', ...(embedUrl ? { embedUrl } : {}) });

  it('gives each platform its player, which is not on the host of the link', () => {
    for (const [url, embedUrl] of [
      ['https://youtu.be/x', 'https://www.youtube.com/embed/x?feature=oembed'],
      ['https://open.spotify.com/track/1', 'https://open.spotify.com/embed/track/1?utm_source=oembed'],
      ['https://www.deezer.com/track/1', 'https://widget.deezer.com/widget/auto/track/1'],
      ['https://soundcloud.com/a/b', 'https://w.soundcloud.com/player/?visual=true&url=x'],
    ] as const) expect(player(url, embedUrl)).toBe(embedUrl);
  });

  it('refuses any other page under a platform link', () => {
    expect(player('https://youtu.be/x', 'https://example.org/google-login')).toBeNull();
    expect(player('https://youtu.be/x', 'https://open.spotify.com/embed/track/1')).toBeNull();
    expect(player('https://youtu.be/x', 'javascript:alert(1)')).toBeNull();
    expect(player('https://youtu.be/x')).toBeNull();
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

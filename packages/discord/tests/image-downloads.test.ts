import { DiscordImageDownloads, ImageDownloadError, MAX_IMAGE_BYTES, type UploadedAttachment } from '@picket/discord';

const png = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);
const file: UploadedAttachment = {
  id: '800000000000000001', filename: 'screenshot.png', size: png.length, contentType: 'image/png',
  url: 'https://cdn.discordapp.com/ephemeral-attachments/1/2/screenshot.png?hm=PRIVATE',
};

describe('DiscordImageDownloads', () => {
  it('downloads a supported image with redirects disabled, validates bytes and generates its own filename', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(png));
    const result = await new DiscordImageDownloads().download(file, MAX_IMAGE_BYTES);
    expect(result).toEqual({ filename: 'image.png', contentType: 'image/png', bytes: png });
    expect(fetcher).toHaveBeenCalledWith(new URL(file.url), expect.objectContaining({ redirect: 'error', signal: expect.any(AbortSignal) }));
  });

  it.each([
    { filename: 'photo.jpg', bytes: new Uint8Array([255, 216, 255]), type: 'image/jpeg', generated: 'image.jpg' },
    { filename: 'guide.gif', bytes: new TextEncoder().encode('GIF89a'), type: 'image/gif', generated: 'image.gif' },
    { filename: 'guide.webp', bytes: new TextEncoder().encode('RIFF0000WEBP'), type: 'image/webp', generated: 'image.webp' },
  ])('recognizes the supported format $type from its signature', async ({ filename, bytes, type, generated }) => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(bytes));
    expect(await new DiscordImageDownloads().download({ ...file, filename, contentType: type, size: bytes.length }, MAX_IMAGE_BYTES))
      .toEqual({ filename: generated, contentType: type, bytes });
  });

  it.each([
    'http://cdn.discordapp.com/attachments/1/2/a.png', 'https://example.com/image.png',
    'https://cdn.discordapp.com.evil.example/attachments/1/2/a.png',
    'https://user:pass@cdn.discordapp.com/attachments/1/2/a.png',
    'https://cdn.discordapp.com:444/attachments/1/2/a.png',
    'https://cdn.discordapp.com/attachments/../other.png', 'file:///tmp/image.png',
  ])('rejects an untrusted source %s before performing any request', async url => {
    const fetcher = jest.spyOn(globalThis, 'fetch');
    await expect(new DiscordImageDownloads().download({ ...file, url }, MAX_IMAGE_BYTES)).rejects.toMatchObject({ reason: 'invalid_image' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('refuses oversized metadata without fetching', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch');
    await expect(new DiscordImageDownloads().download({ ...file, size: MAX_IMAGE_BYTES + 1 }, MAX_IMAGE_BYTES)).rejects.toMatchObject({ reason: 'too_large' });
    expect(fetcher).not.toHaveBeenCalled();
  });

  it('bounds actual response bytes even when metadata and Content-Length are absent or dishonest', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(new Uint8Array(20)));
    await expect(new DiscordImageDownloads().download(file, 10)).rejects.toMatchObject({ reason: 'too_large' });
  });

  it('rejects a response advertised as too large before consuming it', async () => {
    jest.spyOn(globalThis, 'fetch').mockResolvedValue(new Response(png, { headers: { 'content-length': String(MAX_IMAGE_BYTES + 1) } }));
    await expect(new DiscordImageDownloads().download(file, MAX_IMAGE_BYTES)).rejects.toMatchObject({ reason: 'too_large' });
  });

  it('rejects text disguised as an image and incomplete responses', async () => {
    const fetcher = jest.spyOn(globalThis, 'fetch').mockResolvedValueOnce(new Response('<script>'));
    await expect(new DiscordImageDownloads().download(file, MAX_IMAGE_BYTES)).rejects.toMatchObject({ reason: 'invalid_image' });
    fetcher.mockResolvedValueOnce(new Response(png.slice(0, 3)));
    await expect(new DiscordImageDownloads().download(file, MAX_IMAGE_BYTES)).rejects.toMatchObject({ reason: 'unavailable' });
  });

  it('does not retain signed URLs or original causes in a network error', async () => {
    jest.spyOn(globalThis, 'fetch').mockRejectedValue(new Error(file.url));
    try { await new DiscordImageDownloads().download(file, MAX_IMAGE_BYTES); throw new Error('Expected failure'); }
    catch (error) {
      expect(error).toBeInstanceOf(ImageDownloadError);
      expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain('PRIVATE');
      expect((error as Error).cause).toBeUndefined();
    }
  });
});

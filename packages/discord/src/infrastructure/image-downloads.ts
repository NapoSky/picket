import { ImageDownloadError, validImageUpload, type ImageDownloads } from '../application/image-downloads';
import type { UploadedAttachment } from '../application/interaction';
import type { MessageFile } from '../application/messaging';

/** Identify supported image formats from bytes rather than trusting an extension or MIME header. */
function imageFormat(bytes: Uint8Array): { extension: string; contentType: string } | null {
  if ([137, 80, 78, 71, 13, 10, 26, 10].every((value, i) => bytes[i] === value)) return { extension: 'png', contentType: 'image/png' };
  if (bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255) return { extension: 'jpg', contentType: 'image/jpeg' };
  const ascii = (start: number, end: number) => String.fromCharCode(...bytes.slice(start, end));
  if (['GIF87a', 'GIF89a'].includes(ascii(0, 6))) return { extension: 'gif', contentType: 'image/gif' };
  if (ascii(0, 4) === 'RIFF' && ascii(8, 12) === 'WEBP') return { extension: 'webp', contentType: 'image/webp' };
  return null;
}

/** Bounded downloads from Discord only; redirects cannot turn an upload into an arbitrary HTTP fetch. */
export class DiscordImageDownloads implements ImageDownloads {
  async download(file: UploadedAttachment, maxBytes: number): Promise<MessageFile> {
    if (!validImageUpload(file)) throw new ImageDownloadError('invalid_image');
    if (file.size > maxBytes) throw new ImageDownloadError('too_large');
    try {
      const url = new URL(file.url);
      if (url.protocol !== 'https:' || !['cdn.discordapp.com', 'media.discordapp.net'].includes(url.hostname) ||
        url.username || url.password || url.port || !/^\/(?:ephemeral-)?attachments\//u.test(url.pathname)) throw new ImageDownloadError('invalid_image');
      const response = await fetch(url, { signal: AbortSignal.timeout(10_000), redirect: 'error' });
      if (!response.ok || !response.body) {
        await response.body?.cancel(); throw new ImageDownloadError('unavailable');
      }
      if (Number(response.headers.get('content-length')) > maxBytes) {
        await response.body.cancel(); throw new ImageDownloadError('too_large');
      }
      const reader = response.body.getReader(), chunks: Uint8Array[] = [];
      let total = 0;
      try {
        for (;;) {
          const next = await reader.read();
          if (next.done) break;
          total += next.value.byteLength;
          if (total > maxBytes) { await reader.cancel(); throw new ImageDownloadError('too_large'); }
          chunks.push(next.value);
        }
      } finally { reader.releaseLock(); }
      if (total !== file.size) throw new ImageDownloadError('unavailable');
      const bytes = new Uint8Array(total);
      let offset = 0;
      for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
      const format = imageFormat(bytes);
      if (!format) throw new ImageDownloadError('invalid_image');
      return { bytes, filename: `image.${format.extension}`, contentType: format.contentType };
    } catch (error) {
      if (error instanceof ImageDownloadError) throw error;
      throw new ImageDownloadError('unavailable');
    }
  }
}

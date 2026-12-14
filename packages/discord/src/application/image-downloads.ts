import type { UploadedAttachment } from './interaction';
import type { MessageFile } from './messaging';

export type ImageDownloadFailure = 'invalid_image' | 'too_large' | 'unavailable';

/** Contains no source URL or original network error: modal CDN URLs are signed credentials. */
export class ImageDownloadError extends Error {
  constructor(readonly reason: ImageDownloadFailure) { super(`Image download failed: ${reason}`); }
}

export interface ImageDownloads {
  download(file: UploadedAttachment, maxBytes: number): Promise<MessageFile>;
}

export const SUPPORTED_IMAGE_EXTENSIONS = ['.png', '.jpg', '.jpeg', '.gif', '.webp'] as const;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;

export function validImageUpload(file: UploadedAttachment): boolean {
  return Number.isSafeInteger(file.size) && file.size > 0 &&
    SUPPORTED_IMAGE_EXTENSIONS.some(extension => file.filename.toLowerCase().endsWith(extension)) &&
    (file.contentType === null || ['image/png', 'image/jpeg', 'image/gif', 'image/webp', 'application/octet-stream'].includes(file.contentType.toLowerCase()));
}

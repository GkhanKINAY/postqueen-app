import {
  BadRequestException,
  Injectable,
  PipeTransform,
} from '@nestjs/common';
import {
  detectUploadType,
  discardTempFile,
  MAX_UPLOAD_BYTES,
} from '@gitroom/nestjs-libraries/upload/uploaded.file';

// What users may put in the media library, whether by multipart upload or
// from a remote URL; narrower than what storage itself accepts (no audio)
export const UPLOAD_ALLOWED_MIME = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  // Converted to an mp4 in the background; see MediaService.saveUploadedFile.
  'video/quicktime',
]);

@Injectable()
export class CustomFileValidationPipe implements PipeTransform {
  async transform(value: any) {
    if (!value || typeof value !== 'object') {
      return value;
    }

    // Skip non-file parameters (org, body, query, etc.)
    if (!('buffer' in value) && !('mimetype' in value) && !('fieldname' in value)) {
      return value;
    }

    // Rejecting here means the route handler never runs, so the `finally` that
    // deletes a spooled file never runs either. Multer only cleans up after
    // limits it enforces itself, and a file refused for its type or size is not
    // one of those — so without this, every rejected upload stays on disk.
    try {
      // Held in memory, or spooled to disk when the file came to us rather than
      // straight to storage. Either is valid; neither being present is not.
      if (value.buffer ? !Buffer.isBuffer(value.buffer) : !value.path) {
        throw new BadRequestException('Invalid file upload.');
      }

      const detected = await detectUploadType(value);
      if (!detected || !UPLOAD_ALLOWED_MIME.has(detected.mime)) {
        throw new BadRequestException('Unsupported file type.');
      }

      if (value.size > getMaxSize(detected.mime)) {
        throw new BadRequestException(tooLargeMessage(detected.mime));
      }

      value.mimetype = detected.mime;
      const safeBase = (value.originalname || 'upload')
        .replace(/\.[^./\\]*$/, '')
        .replace(/[\\/]/g, '_')
        .slice(0, 100) || 'upload';
      value.originalname = `${safeBase}.${detected.ext}`;

      return value;
    } catch (err) {
      await discardTempFile(value);
      throw err;
    }
  }

}

// An image may be stored up to 10 MB, as upstream allows. The uploader takes
// up to 30 MB of an image it compresses before sending (JPEG, PNG, WebP), and
// 10 MB of any other, so what it sends fits here (see new.uploader.tsx).
export const MAX_IMAGE_UPLOAD_BYTES = 10 * 1024 * 1024;

// What an API, MCP, CLI or URL-import caller is told when a file is over its
// limit: which kind of file, and the limit, in words a person can act on.
export function tooLargeMessage(mimeType: string): string {
  return mimeType.startsWith('image/')
    ? 'This image is too large. Images can be up to 10 MB.'
    : 'This video is too large. Videos can be up to 1 GB.';
}

export function getMaxSize(mimeType: string): number {
  // Videos share the ceiling multer enforces while reading.
  //
  // Note this is the limit on what may be *stored*. Social networks impose
  // their own, often smaller limits on what they will publish.
  if (mimeType.startsWith('image/')) {
    return MAX_IMAGE_UPLOAD_BYTES;
  }
  if (mimeType.startsWith('video/')) {
    return MAX_UPLOAD_BYTES;
  }

  throw new BadRequestException('Unsupported file type.');
}

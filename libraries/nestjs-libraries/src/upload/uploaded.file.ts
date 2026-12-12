import {
  createReadStream,
  createWriteStream,
  mkdirSync,
  promises as fsp,
  statSync,
} from 'fs';
import { basename, dirname, join } from 'path';
import { randomUUID } from 'crypto';
import { Readable, Transform } from 'stream';
import { pipeline } from 'stream/promises';
import { tmpdir } from 'os';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { ssrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { FileInterceptor } from '@nestjs/platform-express';
import { diskStorage } from 'multer';
import { fileTypeFromBuffer } from 'file-type';
import { parseDataUrl } from '@gitroom/nestjs-libraries/upload/data.url';

/**
 * An upload arrives in one of two shapes: held in memory, or spooled to disk.
 *
 * Memory is the default and is fine for the sizes multipart uploads leave us —
 * but when the browser posts the whole file to us instead of to storage
 * directly, a single 1 GB video would be read into RAM in full before anything
 * gets to check its size. In a 4 GB container marked oom_score_adj 100, that is
 * an authenticated user's way of restarting the app.
 *
 * So the server-side path spools to disk, and everything downstream reads the
 * file through the helpers here rather than reaching for `.buffer` and finding
 * `undefined`.
 */

/** Where spooled uploads live until they have been handed to storage. */
export function uploadTempDir(): string {
  return process.env.UPLOAD_TMP_DIR || tmpdir();
}

/**
 * The ceiling multer enforces *while reading*, so an oversized upload is cut
 * off mid-stream rather than after the fact. It matches the largest type we
 * accept at all (video); CustomFileValidationPipe then narrows it per type —
 * images are held to far less — and rejects what does not belong.
 */
export const MAX_UPLOAD_BYTES = 1024 * 1024 * 1024;

/**
 * Accepts an upload onto disk instead of into memory. Use this wherever the
 * file is posted to us rather than to storage directly.
 *
 * `defParamCharset`: browsers, curl and Node's FormData send a file name as
 * raw UTF-8 bytes in `filename="…"`, and multer 2 reads those as latin1 unless
 * told otherwise, so "çiçek.png" was saved as "Ã§iÃ§ek.png". A name sent
 * with an explicit charset (`filename*=UTF-8''…`) is read by that charset
 * either way.
 */
export function spooledFileInterceptor(field = 'file') {
  return FileInterceptor(field, {
    storage: diskStorage({
      destination: (_req, _file, cb) => {
        const dir = uploadTempDir();
        try {
          mkdirSync(dir, { recursive: true });
          cb(null, dir);
        } catch (err) {
          cb(err as Error, dir);
        }
      },
    }),
    limits: { fileSize: MAX_UPLOAD_BYTES },
    defParamCharset: 'utf8',
  });
}

/**
 * How much of a file is enough to identify it. Every type we accept declares
 * itself in the first few bytes; file-type's own minimum is 4100.
 */
const SNIFF_BYTES = 64 * 1024;

/**
 * The declared mime type is never trusted — neither the browser's nor the
 * extension's. This sniffs the real one from the leading bytes, whichever shape
 * the file arrived in.
 *
 * Only a bounded prefix is examined, and that bound is the point. Handed a
 * whole file, file-type walks a PNG's chunk structure to tell APNG apart from
 * PNG — and when the header is valid but the body is not, that walk runs to the
 * end of the file. A megabyte of that took 26 seconds; tens of megabytes never
 * finished. Since anyone who can upload can choose the bytes, the cost of
 * identifying a file cannot be allowed to scale with its size.
 */
export async function detectUploadType(
  file: Express.Multer.File
): Promise<{ ext: string; mime: string } | undefined> {
  if (file?.buffer) {
    return fileTypeFromBuffer(file.buffer.subarray(0, SNIFF_BYTES));
  }

  if (file?.path) {
    const handle = await fsp.open(file.path, 'r');
    try {
      const prefix = Buffer.alloc(SNIFF_BYTES);
      const { bytesRead } = await handle.read(prefix, 0, SNIFF_BYTES, 0);
      return fileTypeFromBuffer(prefix.subarray(0, bytesRead));
    } finally {
      await handle.close();
    }
  }

  return undefined;
}

/**
 * A body S3 will accept. Spooled files are streamed rather than read, which is
 * the entire point of spooling them — pair it with `uploadLength` below, since
 * a stream body carries no length of its own.
 */
export function uploadBody(file: Express.Multer.File) {
  return file.buffer ?? createReadStream(file.path);
}

export function uploadLength(file: Express.Multer.File): number | undefined {
  return file.buffer ? file.buffer.length : file.size;
}

/**
 * Deleting the spooled file is the caller's job and belongs in a `finally`:
 * multer also leaves one behind when it aborts a request for exceeding the size
 * limit, which is exactly the case where we least want the disk to fill up.
 * Never throws — a failed cleanup must not turn a successful upload into an
 * error response.
 */
export async function discardTempFile(
  file?: Express.Multer.File
): Promise<void> {
  if (!file?.path) {
    return;
  }
  await fsp.unlink(file.path).catch(() => undefined);
}

/**
 * A file already on disk, in the shape the storage providers take: what an
 * ffmpeg output or a downloaded source is to `uploadFile`, without a request
 * behind it. The provider streams it from `path` and reads `size` for the
 * length, exactly as it does for a spooled upload.
 */
export function spooledFile(
  path: string,
  mimetype: string,
  originalname: string
): Express.Multer.File {
  return {
    path,
    size: statSync(path).size,
    mimetype,
    originalname,
    fieldname: 'file',
    encoding: '',
    destination: dirname(path),
    filename: basename(path),
    stream: undefined as unknown as Readable,
    buffer: undefined as unknown as Buffer,
  };
}

/**
 * What `MediaService.uploadFromUrl` answers when the URL itself could not be
 * fetched (DNS, connection, the SSRF guard), as opposed to a file it fetched
 * and refused. The agent's upload tool reads it to say which URLs work.
 */
export const URL_FETCH_FAILED = 'Failed to fetch URL';

/**
 * What `downloadToFile` throws for a body past `maxBytes`, declared or
 * counted, so a caller can tell "too large" apart from "could not fetch".
 */
export class DownloadTooLargeError extends Error {
  constructor() {
    super('The file is larger than the upload limit');
  }
}

/**
 * Streams a public https URL to a file without holding it in memory, and
 * refuses anything past `maxBytes` whether the server said so up front or
 * not, or after `timeoutMs` (five minutes unless given).
 *
 * `allowHttp` is passed by MediaService.uploadFromUrl, which serves the public
 * /upload-from-url route (its DTO already requires https) and the agent's
 * uploadFromUrlTool, which has always taken a plain http URL: that one skips
 * the https pre-check and relies on the SSRF-safe dispatcher alone, which
 * checks every address it connects to.
 */
export async function downloadToFile(
  url: string,
  dest: string,
  maxBytes = MAX_UPLOAD_BYTES,
  options: { allowHttp?: boolean; timeoutMs?: number } = {}
): Promise<void> {
  const plainHttp = options.allowHttp && /^http:\/\//i.test(url);
  if (!plainHttp && !(await isSafePublicHttpsUrl(url))) {
    throw new Error('Unsafe URL');
  }
  const response = await fetch(url, {
    // @ts-ignore — undici option, not in lib.dom fetch types
    dispatcher: ssrfSafeDispatcher,
    signal: AbortSignal.timeout(options.timeoutMs ?? 5 * 60 * 1000),
  });
  if (!response.ok || !response.body) {
    throw new Error(`Could not download ${url}: HTTP ${response.status}`);
  }
  const declared = Number(response.headers.get('content-length'));
  if (declared && declared > maxBytes) {
    // Let go of the connection instead of leaving the body unread
    await response.body.cancel().catch(() => undefined);
    throw new DownloadTooLargeError();
  }
  let received = 0;
  const counted = new Transform({
    transform(chunk, _encoding, callback) {
      received += chunk.length;
      if (received > maxBytes) {
        callback(new DownloadTooLargeError());
        return;
      }
      callback(null, chunk);
    },
  });
  await pipeline(
    Readable.fromWeb(response.body as any),
    counted,
    createWriteStream(dest)
  );
}

/** How much `uploadSimple` fetches, and for how long, before it gives up. */
export type SimpleUploadLimits = { maxBytes: number; timeoutMs: number };

/**
 * What `uploadSimple` takes unless its caller says otherwise: a picture (a
 * channel's avatar, a generated image), up to what an image may be stored at
 * (MAX_IMAGE_UPLOAD_BYTES), within a minute. Written out rather than
 * imported: custom.upload.validation.ts imports this file.
 */
export const SIMPLE_UPLOAD_PICTURE: SimpleUploadLimits = {
  maxBytes: 10 * 1024 * 1024,
  timeoutMs: 60 * 1000,
};

/**
 * A video a generator or a third party left at an address of its own: up to
 * the upload ceiling, within the five minutes `downloadToFile` gives by default.
 */
export const SIMPLE_UPLOAD_VIDEO: SimpleUploadLimits = {
  maxBytes: MAX_UPLOAD_BYTES,
  timeoutMs: 5 * 60 * 1000,
};

/**
 * The file `uploadSimple` stores, in the shape `uploadFile` takes: the bytes
 * of a data URL, or a public https URL streamed to a spooled file by
 * `downloadToFile`. Either is refused past `limits.maxBytes`, and a download
 * is given up on after `limits.timeoutMs`. It used to read any response into
 * memory whole, with no limit and no timeout. Delete it with
 * `discardTempFile` once it is stored.
 */
export async function loadSimpleUpload(
  path: string,
  limits: SimpleUploadLimits
): Promise<Express.Multer.File> {
  const dataUrl = path.startsWith('data:') ? parseDataUrl(path) : null;
  if (dataUrl) {
    if (dataUrl.buffer.length > limits.maxBytes) {
      throw new DownloadTooLargeError();
    }
    return {
      buffer: dataUrl.buffer,
      size: dataUrl.buffer.length,
      mimetype: '',
      originalname: 'upload',
      fieldname: 'file',
    } as Express.Multer.File;
  }

  const dir = uploadTempDir();
  await fsp.mkdir(dir, { recursive: true });
  const dest = join(dir, `simple-${randomUUID()}`);
  try {
    await downloadToFile(path, dest, limits.maxBytes, {
      timeoutMs: limits.timeoutMs,
    });
  } catch (err) {
    await fsp.unlink(dest).catch(() => undefined);
    throw err;
  }
  return spooledFile(dest, '', 'upload');
}

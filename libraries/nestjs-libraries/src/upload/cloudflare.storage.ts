import {
  DeleteObjectCommand,
  GetObjectCommand,
  PutObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import 'multer';
import { Readable } from 'stream';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import mime from 'mime-types';
import { IUploadProvider } from './upload.interface';
import axios from 'axios';
import { isSafePublicHttpsUrl } from '@gitroom/nestjs-libraries/dtos/webhooks/webhook.url.validator';
import { ssrfSafeDispatcher } from '@gitroom/nestjs-libraries/dtos/webhooks/ssrf.safe.dispatcher';
import { parseDataUrl } from '@gitroom/nestjs-libraries/upload/data.url';
import {
  R2_WRITER_TIMEOUTS,
  r2Endpoint,
} from '@gitroom/nestjs-libraries/upload/r2.endpoint';
import {
  detectUploadType,
  uploadBody,
  uploadLength,
} from '@gitroom/nestjs-libraries/upload/uploaded.file';
import { fileTypeFromBuffer } from 'file-type';

const ALLOWED_MIME_TYPES = new Set<string>([
  'image/jpeg',
  'image/png',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/bmp',
  'image/tiff',
  'video/mp4',
  // Accepted only to be converted: the normalizer turns it into an mp4 and
  // the original is removed. The uploads route never serves a .mov.
  'video/quicktime',
  'audio/mpeg',
  'audio/mp4',
  'audio/wav',
  'audio/ogg',
]);

// Keys as this storage writes them: makeId(10) plus an extension. The saved
// URL's last segment is only ever used as a key when it has this shape.
const KEY = /^[A-Za-z0-9_-]{1,120}\.[a-z0-9]{1,5}$/i;

class CloudflareStorage implements IUploadProvider {
  private _client: S3Client;

  constructor(
    accountID: string,
    accessKey: string,
    secretKey: string,
    private region: string,
    private _bucketName: string,
    private _uploadUrl: string,
    jurisdiction?: string
  ) {
    this._client = new S3Client({
      endpoint: r2Endpoint(accountID, jurisdiction),
      region,
      credentials: {
        accessKeyId: accessKey,
        secretAccessKey: secretKey,
      },
      requestChecksumCalculation: 'WHEN_REQUIRED',
      requestHandler: R2_WRITER_TIMEOUTS,
    });

    this._client.middlewareStack.add(
      (next) =>
        async (args): Promise<any> => {
          const request = args.request as RequestInit;

          // Remove checksum headers
          const headers = request.headers as Record<string, string>;
          delete headers['x-amz-checksum-crc32'];
          delete headers['x-amz-checksum-crc32c'];
          delete headers['x-amz-checksum-sha1'];
          delete headers['x-amz-checksum-sha256'];
          request.headers = headers;

          Object.entries(request.headers).forEach(
            // @ts-ignore
            ([key, value]: [string, string]): void => {
              if (!request.headers) {
                request.headers = {};
              }
              (request.headers as Record<string, string>)[key] = value;
            }
          );

          return next(args);
        },
      { step: 'build', name: 'customHeaders' }
    );
  }

  async uploadSimple(path: string) {
    const dataUrl = path.startsWith('data:') ? parseDataUrl(path) : null;

    let body: Buffer;
    if (dataUrl) {
      body = dataUrl.buffer;
    } else {
      if (!(await isSafePublicHttpsUrl(path))) {
        throw new Error('Unsafe URL');
      }
      const loadImage = await fetch(path, {
        // @ts-ignore — undici option, not in lib.dom fetch types
        dispatcher: ssrfSafeDispatcher,
      });
      body = Buffer.from(await loadImage.arrayBuffer());
    }
    const detected = await fileTypeFromBuffer(body);
    if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
      throw new Error('Unsupported file type.');
    }
    const extension = detected.ext;
    const safeContentType = detected.mime;
    const id = makeId(10);

    // No ChecksumMode: it asks GetObject and HeadObject for the stored
    // checksum, and PutObject has no such input
    // (https://docs.aws.amazon.com/AmazonS3/latest/API/API_GetObject.html).
    const command = new PutObjectCommand({
      Bucket: this._bucketName,
      Key: `${id}.${extension}`,
      Body: body,
      ContentType: safeContentType,
    });
    await this._client.send(command);

    return `${this._uploadUrl}/${id}.${extension}`;
  }

  async uploadFile(file: Express.Multer.File): Promise<any> {
    try {
      const detected = await detectUploadType(file);
      if (!detected || !ALLOWED_MIME_TYPES.has(detected.mime)) {
        throw new Error('Unsupported file type.');
      }
      const id = makeId(10);
      const extension = detected.ext;
      const safeContentType = detected.mime;

      // Create the PutObjectCommand to upload the file to Cloudflare R2.
      // A spooled file is streamed rather than read into memory, which means
      // no length is implied by the body and S3 needs to be told it outright.
      // No ACL: R2 has no object ACLs, so x-amz-acl is not supported on
      // PutObject (https://developers.cloudflare.com/r2/api/s3/api/); the
      // bucket's own setting decides who can read it.
      const command = new PutObjectCommand({
        Bucket: this._bucketName,
        Key: `${id}.${extension}`,
        Body: uploadBody(file),
        ContentLength: uploadLength(file),
        ContentType: safeContentType,
      });

      await this._client.send(command);

      return {
        filename: `${id}.${extension}`,
        mimetype: file.mimetype,
        size: file.size,
        buffer: file.buffer,
        originalname: `${id}.${extension}`,
        fieldname: 'file',
        path: `${this._uploadUrl}/${id}.${extension}`,
        destination: `${this._uploadUrl}/${id}.${extension}`,
        encoding: '7bit',
        stream: file.buffer as any,
      };
    } catch (err) {
      console.error('Error uploading file to Cloudflare R2:', err);
      throw err;
    }
  }

  // The saved URL names the object by its last segment, whichever host the
  // upload URL pointed at when the row was written (the bucket, or our own
  // /uploads route in front of it).
  private keyOf(path: string) {
    const key = path.split(/[?#]/)[0].split('/').pop() || '';
    if (!KEY.test(key)) {
      throw new Error('Not a file of this storage');
    }
    return key;
  }

  // Stricter than keyOf, which reads the last segment of any host: the URL
  // has to be a key directly under the upload URL this storage writes.
  isOwnFile(path: string) {
    if (!this._uploadUrl) {
      return false;
    }
    const base = `${this._uploadUrl.replace(/\/+$/, '')}/`;
    return (
      path.startsWith(base) &&
      KEY.test(path.slice(base.length).split(/[?#]/)[0])
    );
  }

  async readFile(path: string): Promise<Readable> {
    const object = await this._client.send(
      new GetObjectCommand({ Bucket: this._bucketName, Key: this.keyOf(path) })
    );
    if (!object.Body) {
      throw new Error('The file is not in storage');
    }
    return object.Body as Readable;
  }

  // Presigned URLs for work done elsewhere (the clipping processor, the
  // transcriber): they read and write this bucket without its credentials.
  // Three hours covers the longest job that is handed one.
  async signDownloadUrl(fileName: string) {
    return getSignedUrl(
      this._client,
      new GetObjectCommand({ Bucket: this._bucketName, Key: fileName }),
      { expiresIn: 3 * 3600 }
    );
  }

  async signUploadUrl(fileName: string, contentType: string) {
    return getSignedUrl(
      this._client,
      new PutObjectCommand({
        Bucket: this._bucketName,
        Key: fileName,
        ContentType: contentType,
      }),
      { expiresIn: 3 * 3600 }
    );
  }

  publicUrl(fileName: string) {
    return `${this._uploadUrl}/${fileName}`;
  }

  async writeFile(fileName: string, body: string, contentType: string) {
    await this._client.send(
      new PutObjectCommand({
        Bucket: this._bucketName,
        Key: fileName,
        Body: body,
        ContentType: contentType,
      })
    );
  }

  async removeFile(path: string): Promise<void> {
    await this._client.send(
      new DeleteObjectCommand({ Bucket: this._bucketName, Key: this.keyOf(path) })
    );
  }
}

export { CloudflareStorage };
export default CloudflareStorage;

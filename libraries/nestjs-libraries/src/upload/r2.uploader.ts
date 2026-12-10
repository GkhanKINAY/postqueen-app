import {
  UploadPartCommand,
  S3Client,
  ListPartsCommand,
  CreateMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  AbortMultipartUploadCommand,
  PutObjectCommand,
  GetObjectCommand,
  DeleteObjectCommand,
  HeadObjectCommand,
} from '@aws-sdk/client-s3';
import { getSignedUrl } from '@aws-sdk/s3-request-presigner';
import { Request, Response } from 'express';
import crypto from 'crypto';
import path from 'path';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  R2_WRITER_TIMEOUTS,
  r2Endpoint,
} from '@gitroom/nestjs-libraries/upload/r2.endpoint';
import { fileTypeFromBuffer } from 'file-type';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import {
  getMaxSize,
  tooLargeMessage,
} from '@gitroom/nestjs-libraries/upload/custom.upload.validation';

const ALLOWED_EXT_TO_MIME: Record<string, string> = {
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.png': 'image/png',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.avif': 'image/avif',
  '.bmp': 'image/bmp',
  '.tif': 'image/tiff',
  '.tiff': 'image/tiff',
  '.mp4': 'video/mp4',
  // Converted to an mp4 once it is in the bucket; see MediaService.saveUploadedFile.
  '.mov': 'video/quicktime',
};

// What the browser gets when a storage call fails. It used to be the SDK's
// error object itself (request ids, the bucket, the endpoint), which belongs in
// the log, where it still goes.
const UPLOAD_FAILED = { message: 'Upload failed.' };

function normalizeExtension(filename: string): string | null {
  const ext = path.extname(filename || '').toLowerCase();
  return ALLOWED_EXT_TO_MIME[ext] ? ext : null;
}

/**
 * The browser uploads the parts straight to the bucket, so nothing here sees
 * their bytes. What a file may be stored at (images 10 MB, videos 1 GB, as
 * the other upload routes hold it) is held three ways: the size the browser
 * declares, the part numbers it may have signed, and the object as stored
 * once it is complete.
 *
 * Every part but the last is at least 5 MiB, as S3 and R2 require and Uppy
 * sends (its MultipartUploader's minimum), so a file within its limit never
 * needs more parts than this.
 */
const MIN_PART_BYTES = 5 * 1024 * 1024;
const maxPartsOf = (key: string) => {
  const ext = normalizeExtension(key || '');
  return ext
    ? Math.ceil(getMaxSize(ALLOWED_EXT_TO_MIME[ext]) / MIN_PART_BYTES)
    : 0;
};
const isPartNumberOf = (key: string, number: unknown) =>
  Number.isInteger(number) &&
  (number as number) >= 1 &&
  (number as number) <= maxPartsOf(key);

const tooLarge = (res: Response, key: string) =>
  res.status(400).json({
    message: tooLargeMessage(
      ALLOWED_EXT_TO_MIME[normalizeExtension(key || '') || ''] || ''
    ),
  });

const {
  CLOUDFLARE_ACCOUNT_ID,
  CLOUDFLARE_ACCESS_KEY,
  CLOUDFLARE_SECRET_ACCESS_KEY,
  CLOUDFLARE_BUCKETNAME,
  CLOUDFLARE_BUCKET_URL,
  CLOUDFLARE_JURISDICTION,
} = process.env;

const R2 = new S3Client({
  region: 'auto',
  endpoint: r2Endpoint(CLOUDFLARE_ACCOUNT_ID!, CLOUDFLARE_JURISDICTION),
  credentials: {
    accessKeyId: CLOUDFLARE_ACCESS_KEY!,
    secretAccessKey: CLOUDFLARE_SECRET_ACCESS_KEY!,
  },
  // These URLs are signed here and uploaded to by the browser. Since v3.729 the
  // SDK computes a CRC32 for every UploadPart and folds it into the signature —
  // but at signing time there is no body, so what gets signed is the checksum of
  // nothing. The browser then sends the real bytes, R2 compares them against
  // that checksum, and rejects the part; Uppy retries and gives up. Nothing in
  // the logs points at the cause: every request the app itself makes returns
  // 200. cloudflare.storage.ts carries the same guard for its direct uploads.
  requestChecksumCalculation: 'WHEN_REQUIRED',
  requestHandler: R2_WRITER_TIMEOUTS,
});

// Function to generate a random string
function generateRandomString() {
  return makeId(20);
}

/**
 * Who owns an in-flight multipart upload.
 *
 * `create-multipart-upload` mints the key server-side, but the five endpoints
 * that follow it read the key back out of the request body and passed it
 * straight to R2. Nothing tied a key to the organization that started it, so
 * the only thing standing between one tenant and another tenant's upload was
 * not knowing the key — which is a secret, but it is the wrong kind of control
 * to rely on, and it does nothing about a key that was never an upload of ours
 * at all. `abort` and `list-parts` in particular would happily be pointed at an
 * arbitrary object name.
 *
 * Recorded in Redis rather than a table because it is scratch state with a
 * natural expiry, the same way the OAuth handshake keys are held. Without
 * REDIS_URL `ioRedis` is an in-process map, which is still correct for a
 * single-process install: the create and the follow-ups share the process.
 */
const OWNER_PREFIX = 'r2upload:';
const OWNER_TTL_SECONDS = 24 * 60 * 60;

const rememberUploadOwner = (key: string, orgId: string) =>
  ioRedis.set(OWNER_PREFIX + key, orgId, 'EX', OWNER_TTL_SECONDS);

const forgetUploadOwner = (key: string) => ioRedis.del(OWNER_PREFIX + key);

async function ownsUpload(key: string, orgId: string) {
  if (!key || !orgId) {
    return false;
  }

  return (await ioRedis.get(OWNER_PREFIX + key)) === orgId;
}

export default async function handleR2Upload(
  endpoint: string,
  req: Request,
  res: Response,
  orgId: string
) {
  if (endpoint === 'create-multipart-upload') {
    return createMultipartUpload(req, res, orgId);
  }

  // Every other endpoint acts on a key someone else minted, so it has to prove
  // the key is one of theirs first. `prepare-upload-parts` nests it a level
  // deeper than the rest.
  const key =
    endpoint === 'prepare-upload-parts'
      ? req.body?.partData?.key
      : req.body?.key;

  switch (endpoint) {
    case 'prepare-upload-parts':
    case 'complete-multipart-upload':
    case 'list-parts':
    case 'abort-multipart-upload':
    case 'sign-part':
      if (!(await ownsUpload(key, orgId))) {
        return res.status(403).json({ message: 'Unknown upload.' });
      }
      break;
    default:
      return res.status(404).end();
  }

  switch (endpoint) {
    case 'prepare-upload-parts':
      return prepareUploadParts(req, res);
    case 'complete-multipart-upload':
      return completeMultipartUpload(req, res);
    case 'list-parts':
      return listParts(req, res);
    case 'abort-multipart-upload':
      return abortMultipartUpload(req, res);
    case 'sign-part':
      return signPart(req, res);
  }
  return res.status(404).end();
}

export async function simpleUpload(
  data: Buffer,
  originalFilename: string,
  _contentType: string
) {
  const detected = await fileTypeFromBuffer(data);
  if (!detected || !Object.values(ALLOWED_EXT_TO_MIME).includes(detected.mime)) {
    throw new Error('Unsupported file type.');
  }
  const fileExtension = `.${detected.ext}`;
  const safeContentType = detected.mime;
  const randomFilename = generateRandomString() + fileExtension;

  const params = {
    Bucket: CLOUDFLARE_BUCKETNAME,
    Key: randomFilename,
    Body: data,
    ContentType: safeContentType,
  };

  const command = new PutObjectCommand({ ...params });
  await R2.send(command);

  return CLOUDFLARE_BUCKET_URL + '/' + randomFilename;
}

export async function createMultipartUpload(
  req: Request,
  res: Response,
  orgId: string
) {
  const { file, fileHash } = req.body;
  const safeExt = normalizeExtension(file?.name || '');
  if (!safeExt) {
    return res.status(400).json({ message: 'Unsupported file type.' });
  }
  const safeContentType = ALLOWED_EXT_TO_MIME[safeExt];
  const randomFilename = generateRandomString() + safeExt;

  // The size Uppy sends with the file; the parts and the stored object are
  // held to the limit as well, whatever was declared here.
  const declared = Number(file?.size);
  if (Number.isFinite(declared) && declared > getMaxSize(safeContentType)) {
    return res
      .status(400)
      .json({ message: tooLargeMessage(safeContentType) });
  }

  try {
    const params = {
      Bucket: CLOUDFLARE_BUCKETNAME,
      Key: `${randomFilename}`,
      ContentType: safeContentType,
      Metadata: {
        'x-amz-meta-file-hash': fileHash,
      },
    };

    const command = new CreateMultipartUploadCommand({ ...params });
    const response = await R2.send(command);

    if (response.Key) {
      await rememberUploadOwner(response.Key, orgId);
    }

    return res.status(200).json({
      uploadId: response.UploadId,
      key: response.Key,
    });
  } catch (err) {
    console.log('Error', err);
    return res.status(500).json({ source: { status: 500 } });
  }
}

export async function prepareUploadParts(req: Request, res: Response) {
  const { partData } = req.body;

  const parts = partData.parts;

  if (
    !Array.isArray(parts) ||
    parts.some((part: any) => !isPartNumberOf(partData.key, part?.number))
  ) {
    return tooLarge(res, partData.key);
  }

  const response = {
    presignedUrls: {},
  };

  for (const part of parts) {
    try {
      const params = {
        Bucket: CLOUDFLARE_BUCKETNAME,
        Key: partData.key,
        PartNumber: part.number,
        UploadId: partData.uploadId,
      };
      const command = new UploadPartCommand({ ...params });
      const url = await getSignedUrl(R2, command, { expiresIn: 3600 });

      // @ts-ignore
      response.presignedUrls[part.number] = url;
    } catch (err) {
      console.log('Error', err);
      return res.status(500).json(UPLOAD_FAILED);
    }
  }

  return res.status(200).json(response);
}

export async function listParts(req: Request, res: Response) {
  const { key, uploadId } = req.body;

  try {
    const params = {
      Bucket: CLOUDFLARE_BUCKETNAME,
      Key: key,
      UploadId: uploadId,
    };
    const command = new ListPartsCommand({ ...params });
    const response = await R2.send(command);

    return res.status(200).json(response['Parts']);
  } catch (err) {
    console.log('Error', err);
    return res.status(500).json(UPLOAD_FAILED);
  }
}

export async function completeMultipartUpload(req: Request, res: Response) {
  const { key, uploadId, parts } = req.body;

  try {
    // More parts than a file within its limit has: the upload is dropped, so
    // its parts stop taking room in the bucket.
    if (!Array.isArray(parts) || parts.length > maxPartsOf(key)) {
      await R2.send(
        new AbortMultipartUploadCommand({
          Bucket: CLOUDFLARE_BUCKETNAME,
          Key: key,
          UploadId: uploadId,
        })
      );
      await forgetUploadOwner(key);
      return tooLarge(res, key);
    }

    const command = new CompleteMultipartUploadCommand({
      Bucket: CLOUDFLARE_BUCKETNAME,
      Key: key,
      UploadId: uploadId,
      MultipartUpload: { Parts: parts },
    });
    const response = await R2.send(command);

    const safeExt = normalizeExtension(key || '');
    if (!safeExt) {
      await R2.send(
        new DeleteObjectCommand({ Bucket: CLOUDFLARE_BUCKETNAME, Key: key })
      );
      // The object is gone, so the ownership record has nothing left to guard.
      // The day-long expiry would clear it eventually; leaving it until then
      // just makes the two stores disagree.
      await forgetUploadOwner(key);
      return res.status(400).json({ message: 'Unsupported file type.' });
    }
    const expectedMime = ALLOWED_EXT_TO_MIME[safeExt];

    // Nothing bounded the bytes each signed part carried: the object as
    // stored is what is held to the limit.
    const stored = await R2.send(
      new HeadObjectCommand({ Bucket: CLOUDFLARE_BUCKETNAME, Key: key })
    );
    if ((stored.ContentLength ?? 0) > getMaxSize(expectedMime)) {
      await R2.send(
        new DeleteObjectCommand({ Bucket: CLOUDFLARE_BUCKETNAME, Key: key })
      );
      await forgetUploadOwner(key);
      return tooLarge(res, key);
    }

    const head = await R2.send(
      new GetObjectCommand({
        Bucket: CLOUDFLARE_BUCKETNAME,
        Key: key,
        Range: 'bytes=0-4100',
      })
    );
    const chunks: Buffer[] = [];
    // @ts-ignore
    for await (const chunk of head.Body as AsyncIterable<Buffer>) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    const prefix = Buffer.concat(chunks);
    const detected = await fileTypeFromBuffer(prefix);

    // .mov and .mp4 are the same ISO BMFF family: a .mov with an ISO brand
    // sniffs as video/mp4 and a QuickTime-brand file is often named .mp4.
    // Either goes through the normalizer (MediaService.saveUploadedFile),
    // which reads both and always writes an mp4.
    const acceptedMimes =
      safeExt === '.mov' || safeExt === '.mp4'
        ? ['video/quicktime', 'video/mp4']
        : [expectedMime];
    if (!detected || !acceptedMimes.includes(detected.mime)) {
      await R2.send(
        new DeleteObjectCommand({ Bucket: CLOUDFLARE_BUCKETNAME, Key: key })
      );
      await forgetUploadOwner(key);
      return res
        .status(400)
        .json({ message: 'File contents do not match declared type.' });
    }

    // The upload is finished, so the ownership record has done its job.
    await forgetUploadOwner(key);

    response.Location =
      process.env.CLOUDFLARE_BUCKET_URL +
      '/' +
      response?.Location?.split('/').at(-1);
    return response;
  } catch (err) {
    console.log('Error', err);
    return res.status(500).json(UPLOAD_FAILED);
  }
}

export async function abortMultipartUpload(req: Request, res: Response) {
  const { key, uploadId } = req.body;

  try {
    const params = {
      Bucket: CLOUDFLARE_BUCKETNAME,
      Key: key,
      UploadId: uploadId,
    };
    const command = new AbortMultipartUploadCommand({ ...params });
    const response = await R2.send(command);

    await forgetUploadOwner(key);

    return res.status(200).json(response);
  } catch (err) {
    console.log('Error', err);
    return res.status(500).json(UPLOAD_FAILED);
  }
}

export async function signPart(req: Request, res: Response) {
  const { key, uploadId } = req.body;
  const partNumber = parseInt(req.body.partNumber);
  if (!isPartNumberOf(key, partNumber)) {
    return tooLarge(res, key);
  }

  const params = {
    Bucket: CLOUDFLARE_BUCKETNAME,
    Key: key,
    PartNumber: partNumber,
    UploadId: uploadId,
    Expires: 3600,
  };

  const command = new UploadPartCommand({ ...params });
  const url = await getSignedUrl(R2, command, { expiresIn: 3600 });

  return res.status(200).json({
    url: url,
  });
}

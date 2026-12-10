import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { Readable } from 'node:stream';
import { before, beforeEach, describe, it, mock } from 'node:test';
import {
  AbortMultipartUploadCommand,
  CompleteMultipartUploadCommand,
  CreateMultipartUploadCommand,
  DeleteObjectCommand,
  GetObjectCommand,
  HeadObjectCommand,
  S3Client,
} from '@aws-sdk/client-s3';

// The library uploads a file to the bucket in parts the browser sends there
// itself (r2.uploader.ts). What a file may be stored at, images 10 MB and
// videos 1 GB, holds there as it does on the other upload routes.

// As in uploaded.file.spec.ts: `file-type` pointed at the package's entry.
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

// Each spec file runs in a process of its own, so these stay in this one;
// the uploader reads them when it loads.
process.env.CLOUDFLARE_ACCOUNT_ID = 'account';
process.env.CLOUDFLARE_ACCESS_KEY = 'access-key-marker';
process.env.CLOUDFLARE_SECRET_ACCESS_KEY = 'secret-key-marker';
process.env.CLOUDFLARE_BUCKETNAME = 'bucket';
process.env.CLOUDFLARE_BUCKET_URL = 'https://uploads.example';

let handleR2Upload: any;
let ioRedis: any;
before(async () => {
  if (canLoad) {
    ({ default: handleR2Upload } = await import('./r2.uploader.ts'));
    ({ ioRedis } = await import('../redis/redis.service.ts'));
  }
});

const MB = 1024 * 1024;
let owners: Map<string, string>;
let sent: unknown[];
let storedLength: number;

beforeEach(() => {
  mock.restoreAll();
  owners = new Map([
    ['video.mp4', 'org-1'],
    ['image.png', 'org-1'],
  ]);
  sent = [];
  storedLength = 3 * MB;
  mock.method(ioRedis, 'get', async (key: string) =>
    owners.get(key.replace('r2upload:', '')) ?? null
  );
  mock.method(ioRedis, 'set', async (key: string, value: string) => {
    owners.set(key.replace('r2upload:', ''), value);
    return 'OK';
  });
  mock.method(ioRedis, 'del', async (key: string) =>
    owners.delete(key.replace('r2upload:', '')) ? 1 : 0
  );
  mock.method(S3Client.prototype, 'send', async (command: any) => {
    sent.push(command);
    if (command instanceof CreateMultipartUploadCommand) {
      return { Key: command.input.Key, UploadId: 'upload-1' };
    }
    if (command instanceof CompleteMultipartUploadCommand) {
      return { Location: `https://bucket.r2/${command.input.Key}` };
    }
    if (command instanceof HeadObjectCommand) {
      return { ContentLength: storedLength };
    }
    if (command instanceof GetObjectCommand) {
      // the first bytes of an mp4
      return {
        Body: Readable.from([
          Buffer.from('000000206674797069736f6d0000020069736f6d69736f32', 'hex'),
        ]),
      };
    }
    return {};
  });
});

const call = async (endpoint: string, body: Record<string, unknown>) => {
  const res: any = {
    statusCode: 200,
    body: undefined,
    headersSent: false,
    status(code: number) {
      res.statusCode = code;
      return res;
    },
    json(value: unknown) {
      res.body = value;
      res.headersSent = true;
      return res;
    },
    end() {
      res.headersSent = true;
      return res;
    },
  };
  const answer = await handleR2Upload(endpoint, { body } as any, res, 'org-1');
  return { res, answer };
};

const of = (type: abstract new (...args: any[]) => unknown) =>
  sent.filter((command) => command instanceof type);

describe('starting an upload to the bucket', { skip: !canLoad }, () => {
  it('refuses a file declared over its limit, and starts nothing', async () => {
    const video = await call('create-multipart-upload', {
      file: { name: 'clip.mp4', size: 1024 * MB + 1 },
    });
    assert.equal(video.res.statusCode, 400);
    assert.match(video.res.body.message, /Videos can be up to 1 GB/);

    const image = await call('create-multipart-upload', {
      file: { name: 'photo.png', size: 10 * MB + 1 },
    });
    assert.equal(image.res.statusCode, 400);
    assert.match(image.res.body.message, /Images can be up to 10 MB/);
    assert.deepEqual(sent, []);
  });

  it('starts a file within its limit', async () => {
    const { res } = await call('create-multipart-upload', {
      file: { name: 'clip.mp4', size: 1024 * MB },
    });
    assert.equal(res.statusCode, 200);
    assert.equal(res.body.uploadId, 'upload-1');
    assert.equal(owners.get(res.body.key), 'org-1');
  });
});

describe('signing the parts of an upload', { skip: !canLoad }, () => {
  // Parts are at least 5 MiB but the last: 205 make 1 GB, 2 make 10 MB.
  it('signs the parts a file within its limit can have', async () => {
    for (const [key, partNumber] of [
      ['video.mp4', 205],
      ['image.png', 2],
    ] as const) {
      const { res } = await call('sign-part', {
        key,
        uploadId: 'upload-1',
        partNumber,
      });
      assert.equal(res.statusCode, 200, key);
      assert.match(res.body.url, /partNumber=/);
    }
  });

  it('refuses a part number past them, or none at all', async () => {
    for (const [key, partNumber] of [
      ['video.mp4', 206],
      ['image.png', 3],
      ['video.mp4', 0],
      ['video.mp4', 'one'],
    ] as const) {
      const { res } = await call('sign-part', {
        key,
        uploadId: 'upload-1',
        partNumber,
      });
      assert.equal(res.statusCode, 400, `${key} ${partNumber}`);
    }
  });

  it('refuses a batch with any part past them', async () => {
    const { res } = await call('prepare-upload-parts', {
      partData: {
        key: 'image.png',
        uploadId: 'upload-1',
        parts: [{ number: 1 }, { number: 3 }],
      },
    });
    assert.equal(res.statusCode, 400);
  });
});

describe('completing an upload', { skip: !canLoad }, () => {
  const parts = (count: number) =>
    Array.from({ length: count }, (_, i) => ({
      PartNumber: i + 1,
      ETag: `"etag-${i + 1}"`,
    }));

  it('drops an upload with more parts than its limit allows', async () => {
    const { res } = await call('complete-multipart-upload', {
      key: 'image.png',
      uploadId: 'upload-1',
      parts: parts(3),
    });
    assert.equal(res.statusCode, 400);
    assert.equal(of(AbortMultipartUploadCommand).length, 1);
    assert.equal(of(CompleteMultipartUploadCommand).length, 0);
    assert.equal(owners.has('image.png'), false);
  });

  it('deletes a stored file over its limit, whatever its parts carried', async () => {
    storedLength = 1024 * MB + 1;
    const { res } = await call('complete-multipart-upload', {
      key: 'video.mp4',
      uploadId: 'upload-1',
      parts: parts(2),
    });
    assert.equal(res.statusCode, 400);
    assert.match(res.body.message, /Videos can be up to 1 GB/);
    const [deleted] = of(DeleteObjectCommand) as any[];
    assert.equal(deleted.input.Key, 'video.mp4');
    assert.equal(owners.has('video.mp4'), false);
  });

  it('keeps a file within its limit', async () => {
    const { res, answer } = await call('complete-multipart-upload', {
      key: 'video.mp4',
      uploadId: 'upload-1',
      parts: parts(2),
    });
    assert.equal(res.headersSent, false);
    assert.equal(answer.Location, 'https://uploads.example/video.mp4');
    assert.equal(of(DeleteObjectCommand).length, 0);
  });
});

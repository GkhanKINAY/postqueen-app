import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { BadRequestException } from '@nestjs/common';
import { UploadFromUrlTool } from './upload.from.url.tool.ts';

const contextFor = (organizationId: string, ui?: string) => {
  const values = new Map([
    ['organization', JSON.stringify({ id: organizationId })],
    ...(ui ? [['ui', ui] as [string, string]] : []),
  ]);
  return {
    requestContext: {
      get: (key: string) => values.get(key),
      set: (key: string, value: string) => values.set(key, value),
    },
  };
};

// An upload from a URL is one POST /public/v1/upload-from-url on the REST API, and
// counts in its hourly allowance (UPLOAD_LIMIT)
describe('MCP uploads from a URL and the public API allowance', () => {
  const upload = async (allowance: string | undefined, ui?: string) => {
    const fetched: string[] = [];
    const taken: [string, string][] = [];
    const tool = new UploadFromUrlTool(
      {
        uploadFromUrl: async (_org: string, url: string) => {
          fetched.push(url);
          return {
            id: 'media-1',
            name: 'a.png',
            path: 'https://uploads.example/a.png',
            status: 'ready',
          };
        },
      } as any,
      {
        take: async (org: string, counter: string) => {
          taken.push([org, counter]);
          return allowance;
        },
      } as any
    );
    const result = await (tool.run() as any).execute(
      { url: 'https://example.com/a.png' },
      contextFor('org-1', ui)
    );
    return { result, fetched, taken };
  };

  it('counts each upload in the uploads allowance of the workspace', async () => {
    const { result, fetched, taken } = await upload(undefined);
    assert.deepEqual(taken, [['org-1', 'uploads']]);
    assert.deepEqual(fetched, ['https://example.com/a.png']);
    assert.equal(result.id, 'media-1');
  });

  it('fetches nothing once the hour is used up, and tells the agent', async () => {
    const { result, fetched } = await upload('used up');
    assert.deepEqual(fetched, []);
    assert.deepEqual(result, { error: 'used up' });
  });

  it("leaves the app's Copilot out of it", async () => {
    const { fetched, taken } = await upload('used up', 'true');
    assert.deepEqual(taken, []);
    assert.equal(fetched.length, 1);
  });
});

describe('MCP uploads from a URL that fail', () => {
  const failWith = async (err: Error) => {
    const tool = new UploadFromUrlTool(
      {
        uploadFromUrl: async () => {
          throw err;
        },
      } as any,
      { take: async () => undefined } as any
    );
    return (tool.run() as any).execute(
      { url: 'https://example.com/a.png' },
      contextFor('org-1')
    );
  };

  // The URL was fetched: the file itself was refused
  it('passes a refusal of the file on as it is, without the URL hint', async () => {
    for (const err of [
      new BadRequestException(
        'This image is too large. Images can be up to 10 MB.'
      ),
      new BadRequestException('File is too large.', {
        cause: new Error('The file is larger than the upload limit'),
      }),
      new BadRequestException('Unsupported file type.'),
    ]) {
      assert.deepEqual(await failWith(err), {
        error: `Failed to upload media from URL: ${err.message}`,
      });
    }
  });

  it('says which URLs work when the URL could not be fetched', async () => {
    const { error } = await failWith(
      new BadRequestException('Failed to fetch URL', {
        cause: new Error('Blocked IP'),
      })
    );
    assert.match(
      error,
      /^Failed to upload media from URL: Failed to fetch URL \(Blocked IP\)\. Only public http\(s\) URLs work/
    );
  });
});

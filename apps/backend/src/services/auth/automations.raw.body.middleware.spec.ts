import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, it } from 'node:test';
import { automationsRawBody } from './automations.raw.body.middleware.ts';

const KEYS = ['AUTOMATIONS_VERIFY_TOKEN', 'AUTOMATIONS_WEBHOOKS_ONLY'];
const previous = Object.fromEntries(KEYS.map((key) => [key, process.env[key]]));

// A POST whose body is only there to be read: reading it is what costs
const request = (body: string) => {
  let read = false;
  const req: any = Readable.from(
    (function* () {
      read = true;
      yield Buffer.from(body);
    })(),
  );
  req.method = 'POST';
  req.headers = {
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)),
  };
  return { req, wasRead: () => read };
};

const run = (req: any) =>
  new Promise<any>((resolve) => automationsRawBody(req, {}, resolve));

describe('the comment automations raw body', () => {
  beforeEach(() => {
    for (const key of KEYS) {
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of KEYS) {
      if (previous[key] === undefined) {
        delete process.env[key];
      } else {
        process.env[key] = previous[key];
      }
    }
  });

  it('reads nothing while comment automations are off', async () => {
    const { req, wasRead } = request('{"entry":[]}');
    assert.equal(await run(req), undefined);
    assert.equal(wasRead(), false);
    assert.equal(req.rawBody, undefined);
  });

  it('keeps the bytes as they came once the webhooks are answered', async () => {
    for (const only of ['', 'true']) {
      process.env.AUTOMATIONS_VERIFY_TOKEN = 'verify';
      process.env.AUTOMATIONS_WEBHOOKS_ONLY = only;
      const body = '{"object": "page","entry":[]}';
      const { req } = request(body);
      assert.equal(await run(req), undefined);
      assert.equal(req.rawBody.toString('utf8'), body);
    }
  });
});

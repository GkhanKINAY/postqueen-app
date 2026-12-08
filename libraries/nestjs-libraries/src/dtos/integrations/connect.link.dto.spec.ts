import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validate } from 'class-validator';
import { ConnectLinkDto } from './connect.link.dto.ts';

const refused = async (body: Record<string, unknown>) =>
  (await validate(plainToInstance(ConnectLinkDto, body))).map(
    (error) => error.property
  );

describe('ConnectLinkDto allowMultiple', () => {
  it('is optional, and takes a boolean', async () => {
    assert.deepEqual(await refused({ integration: 'facebook' }), []);
    for (const allowMultiple of [true, false]) {
      assert.deepEqual(
        await refused({ integration: 'facebook', allowMultiple }),
        []
      );
    }
  });

  it('refuses anything that is not a boolean', async () => {
    for (const allowMultiple of ['true', 1, 'yes', {}]) {
      assert.deepEqual(
        await refused({ integration: 'facebook', allowMultiple }),
        ['allowMultiple']
      );
    }
  });
});

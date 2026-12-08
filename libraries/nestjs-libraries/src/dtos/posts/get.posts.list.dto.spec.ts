import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { GetPostsListDto } from './get.posts.list.dto.ts';

// What GET /posts/list accepts, read the way the global ValidationPipe
// (transform: true) reads a query string.
const read = (query: Record<string, unknown>) => {
  const dto = plainToInstance(GetPostsListDto, query);
  const failed = validateSync(dto).map((error) => error.property);
  return { dto, failed };
};

describe('GetPostsListDto channel filter', () => {
  it('reads comma-separated channel ids', () => {
    const { dto, failed } = read({ integrations: 'ch-1,ch-2' });
    assert.deepEqual(failed, []);
    assert.deepEqual(dto.integrations, ['ch-1', 'ch-2']);
  });

  // A repeated `integrations=` arrives as an array. String() joins it with
  // commas before the split, so it reads like the comma form (no 500).
  it('reads a repeated parameter, each entry split on commas', () => {
    const { dto, failed } = read({ integrations: ['ch-1', 'ch-2,ch-3', ''] });
    assert.deepEqual(failed, []);
    assert.deepEqual(dto.integrations, ['ch-1', 'ch-2', 'ch-3']);
  });

  it('filters on nothing when the parameter is empty or missing', () => {
    assert.deepEqual(read({ integrations: '' }).dto.integrations, []);
    assert.deepEqual(read({ integrations: ',,' }).dto.integrations, []);
    const { dto, failed } = read({});
    assert.deepEqual(failed, []);
    assert.equal(dto.integrations, undefined);
  });
});

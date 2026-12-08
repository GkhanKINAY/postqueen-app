import 'reflect-metadata';
import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { validateSync } from 'class-validator';
import { SearchPostsDto } from './search.posts.dto.ts';

// What GET /posts/search accepts, read the way the global ValidationPipe
// (transform: true) reads a query string.
const read = (query: Record<string, unknown>) => {
  const dto = plainToInstance(SearchPostsDto, query);
  const failed = validateSync(dto).map((error) => error.property);
  return { dto, failed };
};

describe('SearchPostsDto', () => {
  it('needs at least 2 characters after trimming', () => {
    assert.deepEqual(read({ keywords: ' a ' }).failed, ['keywords']);
    assert.deepEqual(read({}).failed, ['keywords']);
    const { dto, failed } = read({ keywords: '  ab ' });
    assert.deepEqual(failed, []);
    assert.equal(dto.keywords, 'ab');
  });

  it('refuses keywords longer than 200 characters', () => {
    assert.deepEqual(read({ keywords: 'a'.repeat(200) }).failed, []);
    assert.deepEqual(read({ keywords: 'a'.repeat(201) }).failed, ['keywords']);
  });

  it('refuses keywords sent twice', () => {
    assert.deepEqual(read({ keywords: ['ab', 'cd'] }).failed, ['keywords']);
  });

  it('reads the channel ids from a string or from a repeated parameter', () => {
    assert.deepEqual(
      read({ keywords: 'ab', integrations: 'ch-1,ch-2' }).dto.integrations,
      ['ch-1', 'ch-2']
    );
    const repeated = read({ keywords: 'ab', integrations: ['ch-1', 'ch-2,ch-3'] });
    assert.deepEqual(repeated.failed, []);
    assert.deepEqual(repeated.dto.integrations, ['ch-1', 'ch-2', 'ch-3']);
    assert.deepEqual(
      read({ keywords: 'ab', integrations: '' }).dto.integrations,
      []
    );
  });

  it('takes a non-negative whole cursor only', () => {
    assert.equal(read({ keywords: 'ab', cursor: '40' }).dto.cursor, 40);
    assert.equal(read({ keywords: 'ab' }).dto.cursor, 0);
    assert.deepEqual(read({ keywords: 'ab', cursor: '-1' }).failed, ['cursor']);
    assert.deepEqual(read({ keywords: 'ab', cursor: 'x' }).failed, ['cursor']);
    assert.deepEqual(read({ keywords: 'ab', cursor: '2147483647' }).failed, []);
    assert.deepEqual(read({ keywords: 'ab', cursor: '2147483648' }).failed, [
      'cursor',
    ]);
  });

  it('takes ISO dates only', () => {
    assert.deepEqual(
      read({
        keywords: 'ab',
        startDate: '2026-11-01T00:00:00Z',
        endDate: '2026-11-30T23:59:59Z',
      }).failed,
      []
    );
    assert.deepEqual(read({ keywords: 'ab', startDate: 'soon' }).failed, [
      'startDate',
    ]);
  });
});

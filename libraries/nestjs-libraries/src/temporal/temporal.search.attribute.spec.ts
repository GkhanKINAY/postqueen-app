import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { TypedSearchAttributes } from '@temporalio/common';
import {
  hasSearchAttribute,
  organizationId,
  postId,
} from './temporal.search.attribute';

// Elasticsearch matches a TEXT attribute word by word, so a visibility query
// for one organization's id also returns runs of another organization whose
// id shares one hyphen-separated part. Only an exact value may be acted on.
describe('hasSearchAttribute', () => {
  const ours = '3f2c9a10-4b7e-4c1d-9e2f-0a1b2c3d4e5f';
  const theirs = '7d8e9f00-4b7e-4aaa-8bbb-111122223333';

  it('keeps a run whose typed attribute is exactly the value', () => {
    const run = {
      typedSearchAttributes: new TypedSearchAttributes([
        { key: organizationId, value: ours },
      ]),
    };
    assert.equal(hasSearchAttribute(run, organizationId, ours), true);
  });

  it('drops a run of another organization that only shares a part of the id', () => {
    const run = {
      typedSearchAttributes: new TypedSearchAttributes([
        { key: organizationId, value: theirs },
      ]),
    };
    assert.equal(hasSearchAttribute(run, organizationId, ours), false);
  });

  it('reads the untyped attributes of runs listed without typed ones', () => {
    assert.equal(
      hasSearchAttribute({ searchAttributes: { postId: ['p1'] } }, postId, 'p1'),
      true
    );
    assert.equal(
      hasSearchAttribute({ searchAttributes: { postId: ['p10'] } }, postId, 'p1'),
      false
    );
  });

  it('keeps nothing when the run carries no such attribute', () => {
    assert.equal(hasSearchAttribute({}, organizationId, ours), false);
  });
});

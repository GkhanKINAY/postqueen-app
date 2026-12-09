import 'reflect-metadata';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { plainToInstance } from 'class-transformer';
import { minLength, validateSync } from 'class-validator';
import { SearchPostsDto } from '../../../../../libraries/nestjs-libraries/src/dtos/posts/search.posts.dto.ts';

const modal = readFileSync(
  new URL('./search.posts.modal.tsx', import.meta.url),
  'utf8'
);
const filters = readFileSync(new URL('./filters.tsx', import.meta.url), 'utf8');

const serverTakes = (keywords: string) =>
  !validateSync(plainToInstance(SearchPostsDto, { keywords })).some(
    (error) => error.property === 'keywords'
  );

describe('The search dialog', () => {
  it('searches only for what the server accepts, counting as it counts', () => {
    assert.match(modal, /const MIN_KEYWORDS = 2;/);
    assert.match(
      modal,
      /const searching = minLength\(debouncedKeywords, MIN_KEYWORDS\);/
    );
    // An emoji is two UTF-16 units: `.length` said 2, the server said 1 and
    // answered 400, and Try again asked again.
    for (const keywords of ['a', 'ab', '😀', '😀😀', '❤️', '❤️❤️', 'é', '👍🏽', 'İs']) {
      assert.equal(minLength(keywords, 2), serverTakes(keywords), keywords);
    }
    assert.equal(serverTakes('😀'), false);
  });

  // CLAUDE.md: never keepPreviousData on a key carrying an entity id. The
  // key carries the customer and the channels as well as the keywords.
  it('keeps the last results only while the customer and channels stay', () => {
    assert.match(modal, /keepPreviousData: true,/);
    assert.match(
      modal,
      /return \['customer', 'integrations'\]\.every\(\s*\(name\) => first\.get\(name\) === second\.get\(name\)\s*\);/
    );
    assert.match(
      modal,
      /const data =\s*answer && sameEntities\(answer\.query, query\) \? answer : undefined;/
    );
    // the dialog sends them under these names
    assert.match(modal, /\.\.\.\(customer \? \{ customer \} : \{\}\),/);
    assert.match(modal, /\{ integrations: channelFilter\.join\(','\) \}/);
  });

  it('draws its loading rows as tall as a result row on each screen', () => {
    // ListItem withDate: header and two lines of text, and on a phone the
    // chips wrap under the date.
    assert.match(modal, /mobile \? 'h-\[125px\]' : 'h-\[99px\]'/);
  });
});

describe('The calendar toolbar', () => {
  it('wraps its controls onto a second row instead of running past the page', () => {
    assert.match(filters, /md:flex-row md:flex-wrap md:items-center/);
  });
});

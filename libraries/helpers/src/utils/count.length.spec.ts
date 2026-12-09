import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { countLength, textSlicer } from './count.length.ts';

describe('countLength', () => {
  it('counts Threads in characters, not UTF-8 bytes', () => {
    assert.equal(countLength('threads', 'café'), 4);
    // Cyrillic and CJK are two and three bytes a character in UTF-8.
    assert.equal(countLength('threads', 'привет'), 6);
    assert.equal(countLength('threads', '你好'), 2);
  });

  // "Emojis are counted as the number of UTF-8 bytes"
  // (https://developers.facebook.com/docs/threads/posts).
  it('counts an emoji on Threads as its UTF-8 bytes', () => {
    assert.equal(countLength('threads', 'a😀'), 5);
    // a thumbs up with a skin tone, and a heart with its variation selector
    assert.equal(countLength('threads', '👍🏽'), 8);
    assert.equal(countLength('threads', '❤️'), 6);
    // a family: four people and three joiners
    assert.equal(countLength('threads', '👨‍👩‍👧‍👦'), 25);
    // a flag is two regional letters
    assert.equal(countLength('threads', '🇹🇷'), 8);
  });

  it('counts a joiner outside an emoji once, as in Persian or Hindi text', () => {
    assert.equal(countLength('threads', 'ب\u200dا'), 3);
  });

  it('leaves the other networks as they were', () => {
    assert.equal(countLength('linkedin', 'a😀'), 3);
    assert.equal(countLength('instagram', '👍🏽'), 4);
  });
});

describe('textSlicer for Threads', () => {
  it('crops after the limit in characters, as the counter does', () => {
    assert.deepEqual(textSlicer('threads', 3, 'éééé'), { start: 0, end: 3 });
    assert.deepEqual(textSlicer('threads', 3, 'привет'), {
      start: 0,
      end: 3,
    });
  });

  it('never cuts an emoji in half, and crops before one that does not fit', () => {
    const { end } = textSlicer('threads', 5, 'a😀😀');
    assert.equal(end, 3);
    assert.equal('a😀😀'.slice(0, end), 'a😀');
    assert.equal(textSlicer('threads', 4, 'a😀😀').end, 1);
  });

  it('crops where the counter passes the limit', () => {
    const text = 'a😀é你b😀';
    for (let limit = 0; limit <= countLength('threads', text); limit++) {
      const { end } = textSlicer('threads', limit, text);
      const kept = countLength('threads', text.slice(0, end));
      assert.ok(kept <= limit, `${kept} > ${limit}`);
      if (end < text.length) {
        // the next character would have gone past the limit
        const next = String.fromCodePoint(text.codePointAt(end)!);
        assert.ok(countLength('threads', text.slice(0, end) + next) > limit);
      }
    }
  });

  it('leaves text that fits alone', () => {
    assert.deepEqual(textSlicer('threads', 500, 'hello'), {
      start: 0,
      end: 500,
    });
  });
});

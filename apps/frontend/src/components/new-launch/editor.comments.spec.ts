import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (path: string) =>
  readFileSync(fileURLToPath(new URL(path, import.meta.url)), 'utf8');

const editor = read('./editor.tsx');
const thread = editor.slice(
  editor.indexOf('{items.map((g, index) => ('),
  editor.indexOf('export const Editor: FC<')
);

describe('composer comments', () => {
  it('are written in the same editor as the post, as upstream does', () => {
    // every entry of the thread is an Editor: formatting, emoji, media
    assert.match(thread, /<Editor\s+comments=\{comments\}/);
    assert.match(thread, /value=\{g\.content\}/);
    assert.match(thread, /setImages=\{changeImages\(index\)\}/);
    // the plain textarea card is gone
    for (const gone of [
      'firstCommentMode',
      'ComposeFirstComment',
      'compose.first.comment',
      'plainToEditorHtml',
      'commentDraftOpen',
    ]) {
      assert.doesNotMatch(editor, new RegExp(gone), gone);
    }
  });

  it('adds the next one under the last, with order, delete and delay beside each', () => {
    assert.match(editor, /const lastVisibleIndex = items\.length - 1;/);
    assert.match(
      thread,
      /comments && canEdit && index === lastVisibleIndex \? \(\s*<AddPostButton/
    );
    assert.match(thread, /<UpDownArrow/);
    assert.match(thread, /onClick=\{deletePost\(index\)\}/);
    assert.match(thread, /<DelayComponent currentIndex=\{index\} currentDelay=\{g\.delay\} \/>/);
    assert.match(thread, /<ConnectionLineIcon \/>/);
  });

  it('brings a new comment into view without jumping to Settings', () => {
    assert.match(thread, /data-pq="composer-thread-item"/);
    assert.match(editor, /querySelectorAll\('\[data-pq="composer-thread-item"\]'\)/);
    assert.match(editor, /const added = items\[index \+ 1\];/);
    assert.match(editor, /scrollIntoView\(\{ block: 'nearest', inline: 'nearest' \}\)/);
    assert.doesNotMatch(editor, /\.scrollHeight/);
  });

  it('does not preview or publish empty follow-up comments', () => {
    const hop = read('./providers/high.order.provider.tsx');
    const strip = read(
      '../../../../../libraries/helpers/src/utils/strip.html.validation.ts'
    );
    assert.match(strip, /export const dropEmptyFollowUps/);
    assert.match(hop, /dropEmptyFollowUps\(value\)/);
  });
});

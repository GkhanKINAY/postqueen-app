import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const actions = read('./agent.draft.actions.tsx');
const composer = read('../new-launch/manage.modal.tsx');
const editor = read('../new-launch/add.edit.modal.tsx');
const postsService = read(
  '../../../../../libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts'
);
const postsRepository = read(
  '../../../../../libraries/nestjs-libraries/src/database/prisma/posts/posts.repository.ts'
);

// Save changes on an Update post card goes through POST /posts like the
// composer's Update. The server writes the post's tags, its repeat and its
// settings from what it gets, so the card has to send back what it does not
// show, the way the composer does.
describe('Saving an existing post from the Copilot card', () => {
  it('keeps the tags and the repeat of the post', () => {
    // Read with the post's rows at the moment of the action, from the same
    // GET /posts/:id, as the composer reads them for an edit.
    assert.match(editor, /label: p\.tag\.name,\s*value: p\.tag\.name/);
    assert.match(actions, /tags: tagsToPostPayload\([\s\S]{0,120}?first\.tags[\s\S]{0,120}?p\?\.tag \|\| \{\}/);
    assert.match(actions, /inter: first\.intervalInDays \|\| undefined/);
    // That read is GET /posts/:id, which carries the root row's tags.
    assert.match(actions, /fetch\(`\/posts\/\$\{id\}`\)/);
    assert.match(postsService, /getPostsRecursively\(id, true,/);
    assert.match(postsRepository, /\.\.\.\(includeIntegration\s*\?\s*\{[\s\S]{0,400}?tags: \{/);
    // Sent the way the composer sends them; a new post has neither.
    assert.match(composer, /\.\.\.\(repeater \? \{ inter: repeater \} : \{\}\),\s*tags,/);
    assert.match(
      actions,
      /type: action,[\s\S]{0,200}\.\.\.\(current\?\.inter \? \{ inter: current\.inter \} : \{\}\),\s*tags: current\?\.tags \|\| \[\],/
    );
    assert.doesNotMatch(actions, /tags: \[\],/);
  });

  it('keeps the settings the card was not given, under the card\'s own', () => {
    // The stored settings first, the card's over them.
    assert.match(actions, /= \{ \.\.\.stored, \.\.\.card \};/);
    assert.match(
      actions,
      /settings: current\s*\? existingSettings\(current\.settings, group\.settingsById\[id\]\)\s*: group\.settingsById\[id\] \|\| \{\},/
    );
    // Only the save of an existing post reads them: validating a draft and a
    // new post send the card's settings as before.
    assert.match(actions, /posts: postsPayload\(known, makeId\(10\)\),/);
    assert.match(actions, /postsPayload\(known, current\?\.group \|\| makeId\(10\), current\)/);
  });

  it('never writes the comment automation into the settings', () => {
    // GET /posts/:id hands it out inside the settings for the editor; the
    // composer takes it out before it saves, and so does the card. Without a
    // top-level automationId the server keeps the one the post has.
    assert.match(composer, /const \{ automationId, \.\.\.settings \} = post\.settings \|\| \{\};/);
    assert.match(
      actions,
      /const \{ automationId, \.\.\.settings \} = \{ \.\.\.stored, \.\.\.card \};\s*return settings;/
    );
    assert.doesNotMatch(actions, /automationId:/);
  });
});

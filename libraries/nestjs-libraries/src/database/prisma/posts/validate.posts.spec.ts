import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { publishedText } from '../../../../../helpers/src/utils/strip.html.validation.ts';
import { sanitizePostContent } from '../../../../../helpers/src/utils/sanitize.post.content.ts';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const service = read('./posts.service.ts');
const validate = service.slice(service.indexOf('async validatePosts('));
const activity = read(
  '../../../../../../apps/orchestrator/src/activities/post.activity.ts'
);
const contract = read(
  '../../../integrations/social/social.integrations.interface.ts'
);

describe('validatePosts hands each entry its text', () => {
  it('measures every entry once, as it will be posted, for the empty and too-long checks', () => {
    // Every check runs on the thread as it will be saved, finisher included.
    assert.match(validate, /const value = this\.withThreadFinisher\(post\)\.value;/);
    assert.match(
      validate,
      /const texts = value\.map\(\(p\) => publishedText\('normal', p\.content \|\| ''\)\);/
    );
    assert.match(validate, /const strip = texts\[index\];/);
    assert.match(validate, /const tooLong = texts\.some\(\(strip\) =>/);
  });

  it('gives the provider the message the publish activity will send', () => {
    // Each publishedText(...) call, read up to its own closing parenthesis.
    const calls = (source: string) => {
      const found: string[] = [];
      let at = source.indexOf('publishedText(');
      while (at !== -1) {
        let depth = 0;
        let end = at + 'publishedText'.length;
        do {
          depth += source[end] === '(' ? 1 : source[end] === ')' ? -1 : 0;
          end++;
        } while (depth > 0);
        found.push(source.slice(at, end).replace(/\s+/g, ' ').replace(/, \)$/, ' )'));
        at = source.indexOf('publishedText(', end);
      }
      return found;
    };
    const messages = validate.slice(validate.indexOf('const messages'));
    const [inValidation] = calls(messages);
    // The post itself, the call that also passes inline images.
    const inActivity = calls(activity).find((c) => c.includes('inlineImages'));
    assert.ok(inValidation && inActivity);
    // The comments go out the same way, without pictures inside.
    assert.ok(
      calls(activity).some(
        (c) => c.replace(/\s+/g, '') === 'publishedText(getIntegration.editor,p.content,getIntegration.mentionFormat)'
      )
    );
    // Same arguments, only the variable names differ: the activity reads
    // the settings from the saved row.
    assert.equal(
      inValidation
        ?.replace(/provider\./g, 'X.')
        .replace(/p\.content \|\| ''/g, 'p.content'),
      inActivity
        ?.replace(/getIntegration\./g, 'X.')
        .replace("JSON.parse(p.settings || '{}')", 'settings')
    );
    assert.match(
      validate,
      /provider\.checkValidity\(\s*media,\s*settings,\s*additionalSettings,\s*messages\s*\)/
    );
  });

  it('reads plain API text as it was sent, for the length and for the provider', () => {
    // No markup, as the public API and MCP send it; stored escaped once it
    // holds a "<". "Tom & Jerry <3" used to count 22 characters, not 14.
    const stored = sanitizePostContent('Tom & Jerry <3');
    assert.equal(stored, 'Tom &amp; Jerry &lt;3');
    assert.equal(publishedText('normal', stored), 'Tom & Jerry <3');
    assert.equal(publishedText('normal', 'a > b'), 'a > b');
  });

  it('refuses a channel whose provider the build no longer has', () => {
    // Like a missing channel, instead of a 500 on `provider.editor`.
    assert.match(validate, /if \(!integration \|\| !provider\) \{/);
  });

  it('keeps the parameter optional so media-only providers are untouched', () => {
    assert.match(contract, /additionalSettings: any\[\],\s*texts\?: string\[\],/);
  });
});

// The composer's check before it saves (/posts/valid), the public API and
// Copilot cards read it per channel: a channel that repeats another one's
// text on a network that forbids it gets that as its error, after its own.
describe('validatePosts and the same text on two accounts', () => {
  it('compares the channels of the request as they were sent', () => {
    assert.match(
      validate,
      /const repeated = this\.repeatedTextChannels\(\s*results\.map\(\(result, index\) => \(\{\s*id: result\.id,\s*identifier: result\.identifier,\s*settings: posts\[index\]\?\.settings,\s*value: posts\[index\]\?\.value,/
    );
    // with the way to fix it in Create Post, which shows it before saving
    assert.match(
      validate,
      /result\.errors === true && repeated\.has\(result\.id\)\s*\? \{\s*\.\.\.result,\s*errors: `\$\{repeated\.get\(result\.id\)\} In Create Post, select this channel and choose "Write a separate version"\.`,/
    );
  });
});

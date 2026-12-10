import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { hasLinks, schemeUrl, stripLinks } from './strip.links.ts';
import { convertToAscii, publishedText } from './strip.html.validation.ts';

// One URL pattern finds the links to shorten, the links X strips and the links
// bold text keeps in plain characters (upstream b84d72c3a).
describe('the link pattern', () => {
  const found = (text: string) =>
    text.match(new RegExp(schemeUrl.source, 'gu')) || [];

  it('keeps the characters a path can hold, and a stored &amp;', () => {
    assert.deepEqual(found('see https://www.google.com/maps/place/@1,2,3z!4m;x=1 now'), [
      'https://www.google.com/maps/place/@1,2,3z!4m;x=1',
    ]);
    assert.deepEqual(found("https://a.co/a'b*$c"), ["https://a.co/a'b*$c"]);
    assert.deepEqual(found('https://a.co/?a=1&amp;b=2.'), ['https://a.co/?a=1&amp;b=2']);
  });

  it('stops before another entity, a possessive and the sentence around it', () => {
    assert.deepEqual(found('https://a.co/x&nbsp;next'), ['https://a.co/x']);
    assert.deepEqual(found("https://a.co/postiz-app's repo"), ['https://a.co/postiz-app']);
    for (const end of ['.', ',', '?', '!']) {
      assert.deepEqual(found(`read https://a.co/x${end} then`), ['https://a.co/x'], end);
    }
    assert.deepEqual(found('https://a.co/1,https://b.co/2'), [
      'https://a.co/1',
      'https://b.co/2',
    ]);
  });

  it('takes parentheses in pairs only', () => {
    assert.deepEqual(found('https://en.wikipedia.org/wiki/Foo_(bar) ok'), [
      'https://en.wikipedia.org/wiki/Foo_(bar)',
    ]);
    assert.deepEqual(found('(see https://a.co/x)'), ['https://a.co/x']);
  });

  it('takes the letters of scripts written with spaces, not of those without', () => {
    assert.deepEqual(found('https://he.wikipedia.org/wiki/שלום.'), [
      'https://he.wikipedia.org/wiki/שלום',
    ]);
    assert.deepEqual(found('https://ru.wikipedia.org/wiki/Москва'), [
      'https://ru.wikipedia.org/wiki/Москва',
    ]);
    // Chinese runs on right after the link, as X reads it
    assert.deepEqual(found('https://a.co/x你好'), ['https://a.co/x']);
  });

  it('strips a link with the punctuation right after it', () => {
    assert.equal(stripLinks('Visit https://a.co/x. Then rest.'), 'Visit Then rest.');
    assert.equal(stripLinks('Go to postiz.com, please'), 'Go to please');
    assert.equal(hasLinks('no link here'), false);
    assert.equal(hasLinks('bit.ly/abc'), true);
  });
});

// Inputs that make a backtracking pattern take seconds or minutes. Each runs
// in milliseconds; the budget only catches a pattern that went quadratic or
// worse, with room for a slow CI machine.
describe('the link pattern on hostile text', () => {
  const BUDGET_MS = 1500;
  const hostile: Record<string, string> = {
    ampRun: 'https://a.co/' + '&a'.repeat(50000),
    ampLong: 'https://a.co/' + ('&' + 'a'.repeat(1000)).repeat(50),
    parens: 'https://a.co/' + '('.repeat(20000) + 'x',
    parens2: 'https://a.co/' + '(a'.repeat(20000),
    commas: 'https://a.co/' + ',a'.repeat(30000) + ',',
    dots: 'https://a.co/' + '.'.repeat(50000) + '!',
    manyUrls: 'https://a.co/x. '.repeat(10000),
    apos: 'https://a.co/' + "'s".repeat(30000),
    nonLatin: 'https://he.wikipedia.org/wiki/' + 'ש'.repeat(50000) + '.',
    mixed: 'https://a.co/' + 'a.'.repeat(50000),
    noScheme: 'a.com/' + '(.'.repeat(30000),
    longDomain: 'aaaa.'.repeat(20000) + 'x',
    domPath: 'a.com/' + "a'".repeat(30000) + 's',
    semi: 'https://a.co/' + ';https:/'.repeat(10000),
    entity: 'https://a.co/' + '&#'.repeat(30000),
    letters: 'https://a.co/' + 'éa('.repeat(20000),
    urlsNoSpace: 'https://a.co/x,'.repeat(10000),
    html: '<p>see https://a.co/x_(y)&amp;z=1, and b.io/c.</p>'.repeat(3000),
    // the cleanup of an anchor a removed link left empty
    unclosedAnchors: 'https://a.co ' + '<a '.repeat(30000),
  };
  const timed = (run: () => unknown) => {
    const started = performance.now();
    run();
    return performance.now() - started;
  };

  for (const [name, text] of Object.entries(hostile)) {
    it(`strips and finds links in ${name} quickly`, () => {
      const took = Math.max(
        timed(() => stripLinks(text)),
        timed(() => hasLinks(text)),
        timed(() => text.match(new RegExp(schemeUrl.source, 'gu')))
      );
      assert.ok(took < BUDGET_MS, `${name} took ${Math.round(took)} ms`);
    });
  }

  // Bold text is walked tag by tag: one pattern for tags, anchors, mentions
  // and links scanned the rest of the text from every unclosed "<a".
  const hostileBold: Record<string, string> = {
    unclosedAnchors: '<strong>' + '<a '.repeat(30000) + '</strong>',
    unclosedMentions: '<strong>' + '<span data-mention-id="1" '.repeat(20000) + '</strong>',
    openers: '<strong>' + '<'.repeat(60000) + '</strong>',
    anchors: '<strong>' + '<a>x'.repeat(30000) + '</strong>',
    links: '<strong>' + 'https://a.co/x,'.repeat(10000) + '</strong>',
    nonLatin: '<strong>https://he.wikipedia.org/wiki/' + 'ש'.repeat(50000) + '.</strong>',
  };
  for (const [name, text] of Object.entries(hostileBold)) {
    it(`bolds ${name} quickly`, () => {
      const took = timed(() => convertToAscii(text));
      assert.ok(took < BUDGET_MS, `${name} took ${Math.round(took)} ms`);
    });
  }
});

// What a plain-text network (X, Bluesky, Threads...) is sent for the editor's
// bold and underline: Unicode letters, except where they would stop a link,
// a link's address or a mention from working.
describe('bold and underlined links on plain-text networks', () => {
  const sent = (html: string) => publishedText('normal', html);

  it('keeps a typed link clickable inside bold text', () => {
    assert.equal(
      sent('<p><strong>Read https://a.co/x now</strong></p>'),
      '𝗥𝗲𝗮𝗱 https://a.co/x 𝗻𝗼𝘄'
    );
    assert.equal(sent('<p><strong>see a.co/x</strong></p>'), '𝘀𝗲𝗲 a.co/x');
  });

  it('keeps the address of a bold or underlined link in plain letters', () => {
    assert.equal(
      sent('<p><strong>Go <a href="https://a.co/x">here</a></strong></p>'),
      '𝗚𝗼 https://a.co/x'
    );
    assert.equal(
      sent('<p><u>Go <a href="https://a.co/x">here</a></u></p>'),
      'G̲o̲ https://a.co/x'
    );
  });

  it('bolds a single letter', () => {
    assert.equal(sent('<p><strong>s</strong>tart</p>'), '𝘀tart');
  });

  it('leaves text outside bold alone', () => {
    assert.equal(sent('<p>plain https://a.co/x</p>'), 'plain https://a.co/x');
  });
});

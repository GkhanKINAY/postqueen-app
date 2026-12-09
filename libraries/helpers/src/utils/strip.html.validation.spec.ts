import assert from 'node:assert/strict';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { parseFragment } from 'parse5';
import { escape } from 'lodash';
import {
  hasHtmlTag,
  plugPostText,
  previewText,
  publishedText,
  startsWithBlockTag,
  stripHtmlValidation,
} from './strip.html.validation.ts';
import { countLength } from './count.length.ts';
import {
  sanitizePostContent,
  sanitizePreviewHtml,
} from './sanitize.post.content.ts';

// Every element of a fragment with its attribute names, as a browser would
// read the HTML a channel publishes.
const elements = (html: string) => {
  const out: { tag: string; attrs: string[] }[] = [];
  const walk = (nodes: any[]) => {
    for (const node of nodes) {
      if (node.tagName) {
        out.push({
          tag: node.tagName,
          attrs: (node.attrs || []).map((a: any) => a.name),
        });
      }
      walk(node.childNodes || []);
    }
  };
  walk((parseFragment(html) as any).childNodes);
  return out;
};

const inlineHtml = (value: string) =>
  stripHtmlValidation('html', value, true, false, false, undefined, true);

// The editor writes paragraphs and headings as <p dir="auto"> and
// <h1 dir="auto"> so right-to-left text lines up on its own. Every output
// type has to read them the same as the bare tags older posts carry.
describe('stripHtmlValidation with dir="auto"', () => {
  const bare = '<p>Hello</p><p>World</p>';
  const auto = '<p dir="auto">Hello</p><p dir="auto">World</p>';

  it('splits paragraphs into lines for the plain text types', () => {
    assert.equal(stripHtmlValidation('normal', auto), 'Hello\nWorld');
    assert.equal(
      stripHtmlValidation('normal', auto),
      stripHtmlValidation('normal', bare)
    );
    assert.equal(stripHtmlValidation('normal', auto, true), 'Hello\nWorld');
    assert.equal(stripHtmlValidation('normal', auto, false, true), 'Hello\nWorld');
  });

  it('converts headings and paragraphs to markdown', () => {
    assert.equal(
      stripHtmlValidation(
        'markdown',
        '<h1 dir="auto">Title</h1><h2 dir="auto">Sub</h2><p dir="auto">Body</p>'
      ),
      stripHtmlValidation('markdown', '<h1>Title</h1><h2>Sub</h2><p>Body</p>')
    );
    assert.equal(
      stripHtmlValidation('markdown', '<h3 dir="auto">Small</h3>'),
      '### Small\n'
    );
  });

  it('still treats text without a paragraph tag as plain text', () => {
    assert.equal(stripHtmlValidation('normal', 'Just text'), 'Just text');
  });
});

describe('stripHtmlValidation html with inline images', () => {
  const body =
    '<p dir="auto">Intro</p><img src="https://cdn.example.com/a.png" alt="A" class="x" onerror="alert(1)"><p dir="auto">End</p>';

  it('drops pictures for a channel that takes attachments only', () => {
    assert.doesNotMatch(stripHtmlValidation('html', body), /<img/);
  });

  it('keeps only the src and alt of a picture for a channel that takes them inline', () => {
    const html = stripHtmlValidation('html', body, true, false, false, undefined, true);
    assert.match(html, /<img src="https:\/\/cdn\.example\.com\/a\.png" alt="A">/);
    assert.doesNotMatch(html, /onerror|class=/);
  });

  it('drops a picture that does not point to an http(s) file', () => {
    const html = stripHtmlValidation(
      'html',
      '<p>a</p><img src="data:image/png;base64,AAAA"><img src="/uploads/b.png">',
      true,
      false,
      false,
      undefined,
      true
    );
    assert.doesNotMatch(html, /<img/);
  });

  it('drops a picture from outside where uploads are allowed', () => {
    const before = process.env.RESTRICT_UPLOAD_DOMAINS;
    process.env.RESTRICT_UPLOAD_DOMAINS = 'uploads.example.com';
    try {
      const html = stripHtmlValidation(
        'html',
        '<img src="https://uploads.example.com/a.png"><img src="https://elsewhere.test/b.png">',
        true,
        false,
        false,
        undefined,
        true
      );
      assert.match(html, /uploads\.example\.com\/a\.png/);
      assert.doesNotMatch(html, /elsewhere\.test/);
    } finally {
      if (before === undefined) {
        delete process.env.RESTRICT_UPLOAD_DOMAINS;
      } else {
        process.env.RESTRICT_UPLOAD_DOMAINS = before;
      }
    }
  });

  for (const [name, payload] of [
    [
      'an encoded quote',
      '<img src="https://cdn.example.com/a.png" alt="&amp;quot; onerror=&amp;quot;alert(1)">',
    ],
    [
      'a double-encoded quote',
      '<img src="https://cdn.example.com/a.png" alt="&amp;amp;quot; onerror=&amp;amp;quot;alert(1)">',
    ],
    [
      'an encoded quote in the src',
      '<img src="https://cdn.example.com/a.png?&amp;quot; onerror=&amp;quot;alert(1)">',
    ],
  ]) {
    it(`cannot be given an attribute through ${name}`, () => {
      for (const element of elements(inlineHtml(payload))) {
        assert.deepEqual(
          element.attrs.filter((a) => !['src', 'alt'].includes(a)),
          [],
          `${element.tag} gained an attribute`
        );
      }
    });
  }

  it('keeps a query string in a picture src', () => {
    assert.match(
      inlineHtml('<img src="https://cdn.example.com/a.png?w=1&amp;h=2">'),
      /<img src="https:\/\/cdn\.example\.com\/a\.png\?w=1&amp;h=2">/
    );
  });
});

describe('stripHtmlValidation html links', () => {
  it('cannot be given an attribute through an encoded quote in the href', () => {
    for (const payload of [
      '<p><a href="https://example.com/&amp;quot; onclick=&amp;quot;alert(1)">x</a></p>',
      '<p><a href="https://example.com/&amp;amp;quot; onclick=&amp;amp;quot;alert(1)">x</a></p>',
    ]) {
      const html = stripHtmlValidation('html', payload);
      for (const element of elements(html)) {
        assert.ok(!element.attrs.includes('onclick'), html);
      }
    }
  });

});

// What the composer stores for text someone typed is encoded, and the html
// path is published as HTML, so it has to stay encoded: text stays text.
describe('stripHtmlValidation html text', () => {
  const html = (value: string) => stripHtmlValidation('html', value);

  it('publishes a typed <script> as text, not a tag', () => {
    const out = html('<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    assert.equal(out, '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
    assert.deepEqual(
      elements(out).map((e) => e.tag),
      ['p']
    );
  });

  it('keeps an ampersand encoded, once', () => {
    assert.equal(
      html('<p>Tom &amp; Jerry &quot;live&quot;</p>'),
      '<p>Tom &amp; Jerry "live"</p>'
    );
  });

  it('keeps typed angle brackets encoded', () => {
    assert.equal(html('<p>a &lt; b &gt; c</p>'), '<p>a &lt; b &gt; c</p>');
  });

  it('does not decode or encode a typed entity twice', () => {
    assert.equal(
      html('<p>&amp;lt; &amp;amp; &amp;nbsp; &amp;quot;</p>'),
      '<p>&amp;lt; &amp;amp; &amp;nbsp; &amp;quot;</p>'
    );
    assert.doesNotMatch(html('<p>Tom &amp; Jerry</p>'), /&amp;amp;/);
  });

  it('turns &nbsp; into a space', () => {
    assert.equal(html('<p>a&nbsp;b</p>'), '<p>a b</p>');
  });

  it('keeps links and formatting', () => {
    assert.equal(
      html(
        '<p dir="auto">Read <a href="https://example.com/?a=1&amp;b=2">this &amp; that</a> <strong>now</strong></p>'
      ),
      '<p dir="auto">Read <a href="https://example.com/?a=1&amp;b=2">this &amp; that</a> <strong>now</strong></p>'
    );
  });

  it('keeps pictures', () => {
    assert.equal(
      inlineHtml(
        '<p>a &amp; b</p><img src="https://cdn.example.com/a.png" alt="Tom &amp; Jerry">'
      ),
      '<p>a &amp; b</p><img src="https://cdn.example.com/a.png" alt="Tom &amp; Jerry">'
    );
  });
});

// Shift+Enter in the editor writes a <br> inside the paragraph: a line break
// that is not a new paragraph.
describe('stripHtmlValidation soft line breaks', () => {
  const soft = '<p dir="auto">one<br>two</p><p dir="auto">three</p>';

  it('is a newline in plain text, with or without unicode bold', () => {
    assert.equal(stripHtmlValidation('normal', soft), 'one\ntwo\nthree');
    assert.equal(stripHtmlValidation('normal', soft, true), 'one\ntwo\nthree');
    assert.equal(
      stripHtmlValidation('normal', soft, false, true),
      'one\ntwo\nthree'
    );
    assert.equal(stripHtmlValidation('none', '<p>one<br>two</p>'), 'one\ntwo');
  });

  it('is a newline in markdown', () => {
    assert.equal(stripHtmlValidation('markdown', soft), 'one\ntwo\nthree\n');
  });

  it('stays a <br> for a channel that takes HTML', () => {
    assert.equal(stripHtmlValidation('html', soft), soft);
    assert.equal(
      stripHtmlValidation('html', '<p>one<br/>two<br />three</p>'),
      '<p>one<br>two<br>three</p>'
    );
  });

  it('reads every spelling of the tag, one newline each', () => {
    for (const spelling of ['<br>', '<br/>', '<br />', '<BR>', '<br class="x">']) {
      assert.equal(
        stripHtmlValidation('normal', `<p>one${spelling}two</p>`, true),
        'one\ntwo'
      );
    }
    assert.equal(
      stripHtmlValidation('normal', '<p>one<br><br><br>two</p>', true),
      'one\n\n\ntwo'
    );
  });

  it('is a space inside a list item, whose lines are joined', () => {
    const list = '<ul><li><p dir="auto">one<br>two</p></li></ul>';
    assert.equal(stripHtmlValidation('normal', list, true), '\n- one two\n');
    assert.equal(stripHtmlValidation('markdown', list), '- one two\n');
    assert.equal(stripHtmlValidation('none', list), 'one two');
    // in an item that holds a nested list too
    assert.match(
      stripHtmlValidation(
        'normal',
        '<ul><li><p>a<br>b</p><ul><li><p>c</p></li></ul></li></ul>',
        true
      ),
      /- a b/
    );
  });

  it('keeps bold and underline that span it', () => {
    assert.equal(
      stripHtmlValidation(
        'normal',
        '<p><strong>ab<br>cd</strong> <u>ef<br>gh</u></p>',
        true
      ),
      '𝗮𝗯\n𝗰𝗱 e̲f̲\ng̲h̲'
    );
    assert.equal(
      stripHtmlValidation('markdown', '<p><strong>ab<br>cd</strong></p>'),
      '**ab\ncd**\n'
    );
  });

  it('does not carry bold or underline from an empty tag into later text', () => {
    assert.equal(
      stripHtmlValidation(
        'normal',
        '<p><strong></strong>x</p><p>y <strong>z</strong></p>',
        true
      ),
      'x\ny 𝘇'
    );
    assert.equal(
      stripHtmlValidation('normal', '<p><u></u>x</p><p>y <u>z</u></p>', true),
      'x\ny z̲'
    );
  });

  it('is a space inside a markdown heading, which covers one line', () => {
    assert.equal(
      stripHtmlValidation(
        'markdown',
        '<h1 dir="auto">a<br>b</h1><h2>c<br>d</h2><h3>e<br>f</h3><p>g<br>h</p>'
      ),
      '# a b\n## c d\n### e f\ng\nh\n'
    );
    // plain text has no heading syntax to keep on one line
    assert.equal(stripHtmlValidation('normal', '<h2>a<br>b</h2>', true), 'a\nb');
  });

  it('leaves a "<br>" inside an attribute value alone', () => {
    assert.equal(
      stripHtmlValidation(
        'normal',
        '<p>hi <span class="mention" data-mention-id="1" data-mention-label="<br>">@Ana</span></p>',
        true
      ),
      'hi @Ana'
    );
  });

  it('reads HTML with a break and no paragraph as HTML', () => {
    // API content; its entities were returned encoded before.
    assert.equal(
      stripHtmlValidation('normal', 'one<br>two &amp; three', true),
      'one\ntwo & three'
    );
    assert.equal(stripHtmlValidation('normal', 'Just text'), 'Just text');
  });

  it('counts as one character', () => {
    const text = stripHtmlValidation('normal', '<p>ab<br>cd</p>', true);
    assert.equal(countLength('linkedin', text), 5);
    assert.equal(countLength('x', text), 5);
    assert.equal(countLength('threads', text), 5);
  });

  // Stored content went through sanitizePostContent, and the public preview
  // reads it with the 'none' type on every view.
  it('stays fast on list items and breaks in any shape a post can hold', () => {
    for (const input of [
      '<li>a<br>'.repeat(25_000),
      '<p class="<li">x<br></p>'.repeat(10_000),
      '<li class="<li<li<li">a<br>'.repeat(10_000),
      '<li' + ' a'.repeat(150_000),
      '<p>' + 'a<br>'.repeat(19_000) + '</p>',
      '<ul>' + '<li><p>a<br>b</p></li>'.repeat(6_000) + '</ul>',
    ]) {
      const stored = sanitizePostContent(input);
      for (const type of ['none', 'normal', 'markdown', 'html'] as const) {
        const started = Date.now();
        stripHtmlValidation(type, stored, true);
        assert.ok(
          Date.now() - started < 1_500,
          `${type} took ${Date.now() - started} ms`
        );
      }
    }
  });
});

// The 'none' type with `none` set is the plain text a preview shows: the
// calendar cards, an agent's draft card, the signatures list and the public
// page's title. Its paragraphs used to run together.
describe("stripHtmlValidation 'none' preview text", () => {
  const preview = (html: string) =>
    stripHtmlValidation('none', html, false, true, false);

  it('puts each paragraph on a line of its own', () => {
    assert.equal(preview('<p>a</p><p>b</p>'), 'a\nb');
    assert.equal(
      preview('<p dir="auto">one<br>two</p><p dir="auto">three</p>'),
      'one\ntwo\nthree'
    );
    // an empty paragraph is the blank line it was in the editor
    assert.equal(preview('<p>a</p><p></p><p>b</p>'), 'a\n\nb');
  });

  it('does the same for headings and list items', () => {
    assert.equal(preview('<h1>Title</h1><p>body</p>'), 'Title\nbody');
    assert.equal(
      preview('<p>Menu:</p><ul><li><p>one</p></li><li><p>two</p></li></ul>'),
      'Menu:\none\ntwo'
    );
    // a soft break inside an item still keeps the item on one line
    assert.equal(
      preview('<ul><li><p>a<br>b</p></li><li><p>c</p></li></ul>'),
      'a b\nc'
    );
  });

  it('adds nothing where the markup already has a break or none is needed', () => {
    assert.equal(preview('<p>a</p>\n<p>b</p>'), 'a\nb');
    assert.equal(preview('<p>only</p>'), 'only');
    assert.equal(preview('plain text'), 'plain text');
    assert.equal(preview('<p><strong>bold</strong> and <u>under</u></p>'), 'bold and under');
    assert.equal(preview(''), '');
    // nothing at either end, so an empty post still trims to nothing
    assert.equal(preview('<p></p><p></p>').trim(), '');
  });

  it('decodes the text once, as before', () => {
    assert.equal(
      preview('<p>a &amp;lt; b &lt;c&gt; &amp; d</p><p>e</p>'),
      'a &lt; b <c> & d\ne'
    );
  });

  it('shows the posts panel the text, where a tag pattern showed entities', () => {
    // An alt with ">" in it ended the tag early for /<[^>]*>/, which left
    // '">' in the text, and every entity was shown as written.
    const stored =
      '<p>Tom &amp; Jerry &lt;3</p><p><img src="https://x.test/a.png" alt="a &gt; b">after</p>';
    assert.equal(preview(stored), 'Tom & Jerry <3\nafter');
    // Text that looks like a tag is shown as text, not markup.
    assert.equal(
      preview('<p>&lt;img src=x onerror=alert(1)&gt;</p>'),
      '<img src=x onerror=alert(1)>'
    );
  });

  it('leaves the joined text of a caller that does not ask for it alone', () => {
    // An X article's fallback block and an email's excerpt read 'none'
    // without the flag; what they get is unchanged.
    assert.equal(stripHtmlValidation('none', '<p>a</p><p>b</p>'), 'ab');
    assert.equal(stripHtmlValidation('none', '<p></p><p></p>'), '');
    assert.equal(stripHtmlValidation('none', '<p>one<br>two</p>'), 'one\ntwo');
  });

  it('is asked for by every caller that shows the text, and by no other', () => {
    const root = fileURLToPath(new URL('../../../../', import.meta.url));
    const files = (dir: string): string[] =>
      readdirSync(dir).flatMap((name) => {
        const path = join(dir, name);
        return statSync(path).isDirectory() ? files(path) : [path];
      });
    const callers: Record<string, { all: number; preview: number }> = {};
    for (const base of ['apps', 'libraries']) {
      for (const pkg of readdirSync(join(root, base))) {
        const src = join(root, base, pkg, 'src');
        if (!statSync(join(root, base, pkg)).isDirectory()) continue;
        let paths: string[] = [];
        try {
          paths = files(src);
        } catch {
          continue;
        }
        for (const path of paths) {
          if (!/\.tsx?$/.test(path) || path.endsWith('.spec.ts')) continue;
          const source = readFileSync(path, 'utf8');
          const all = source.match(/stripHtmlValidation\(\s*'none',/g);
          if (!all) continue;
          const asking = source.match(
            /stripHtmlValidation\(\s*'none',\s*[^,]+,\s*false,\s*true,\s*false\s*\)/g
          );
          callers[relative(root, path)] = {
            all: all.length,
            preview: asking?.length || 0,
          };
        }
      }
    }
    assert.deepEqual(callers, {
      // what people read: a paragraph per line
      'apps/frontend/src/components/launches/calendar.tsx': { all: 2, preview: 2 },
      'apps/frontend/src/components/launches/posts.panel.tsx': { all: 1, preview: 1 },
      'apps/frontend/src/components/agents/agent.draft.card.tsx': { all: 1, preview: 1 },
      'apps/frontend/src/app/(app)/(preview)/p/[id]/page.tsx': { all: 1, preview: 1 },
      'apps/frontend/src/components/settings/signatures.component.tsx': { all: 2, preview: 2 },
      // what is sent or mailed: unchanged
      'libraries/nestjs-libraries/src/integrations/social/x.provider.ts': { all: 1, preview: 0 },
      'apps/orchestrator/src/activities/post.activity.ts': { all: 1, preview: 0 },
      // searched for a keyword, never shown
      'apps/frontend/src/components/launches/automation.select.component.tsx': { all: 1, preview: 0 },
    });
  });

  it('is fitted by each caller to how it shows the text', () => {
    const read = (path: string) =>
      readFileSync(
        fileURLToPath(new URL(`../../../../${path}`, import.meta.url)),
        'utf8'
      );
    // The delete dialog keeps line breaks, so the name inside its sentence
    // is put on one line.
    assert.match(
      read('apps/frontend/src/components/settings/signatures.component.tsx'),
      /name: stripHtmlValidation\([^)]*\)\s*\.replace\(\/\\s\+\/g, ' '\)\s*\.trim\(\)\s*\.slice\(0, 30\)/
    );
    // The agent's draft card shows two lines, so a blank one (an empty
    // paragraph, a picture between two) does not take one of them.
    const card = read('apps/frontend/src/components/agents/agent.draft.card.tsx');
    assert.match(
      card,
      /stripHtmlValidation\('none', html \|\| '', false, true, false\)\s*\.replace\(\/\\n\\s\*\\n\/g, '\\n'\)\s*\.trim\(\)/
    );
    assert.match(card, /line-clamp-2 whitespace-pre-wrap/);
    assert.equal(
      preview('<p>a</p><p></p><p>b</p><img src="x"><p>c</p>').replace(
        /\n\s*\n/g,
        '\n'
      ),
      'a\nb\nc'
    );
  });

  // A fixed budget of 1.5 s on the clock failed in CI at 3.4 s, with the
  // other spec files running beside it. So this counts the CPU time the
  // process spent, which waiting for a core does not add to, and holds it
  // against parse5 reading the same markup in the same run, the work every
  // type starts from, so a slower machine slows both alike. The fastest of a
  // few tries counts. Linear work stays a small multiple of the parse (2 to 6
  // times here); work that grows with the square of the blocks is many times it.
  const cpuTime = (run: () => unknown) => {
    const started = process.cpuUsage();
    run();
    const { user, system } = process.cpuUsage(started);
    return user + system;
  };
  const timesTheParse = (html: string) => {
    let took = Infinity;
    let parse = Infinity;
    for (let i = 0; i < 5; i++) {
      parse = Math.min(parse, cpuTime(() => parseFragment(html)));
      took = Math.min(took, cpuTime(() => preview(html)));
    }
    return took / parse;
  };

  it('stays fast on many paragraphs and items', () => {
    // As many blocks as a stored post holds: sanitizePostContent flattens a
    // post of more than 20,000 elements to text, which has no blocks left.
    for (const input of [
      '<p>a</p>'.repeat(19_000),
      '<ul>' + '<li><p>a<br>b</p></li>'.repeat(6_000) + '</ul>',
      '<p class="<p>">x</p>'.repeat(19_000),
    ]) {
      const stored = sanitizePostContent(input);
      assert.ok(stored.includes('</p>'), 'the stored post kept its blocks');
      const ratio = timesTheParse(stored);
      assert.ok(ratio < 15, `took ${ratio.toFixed(1)} times the parse`);
    }
  });
});

// parse5 writes `<` and `>` inside attribute values as they are, and the
// patterns over the markup used to read them as tags.
describe('stripHtmlValidation attribute values', () => {
  it('keeps attribute text out of the text, and the text after it in', () => {
    const titled =
      '<p>a <a href="https://x.test" title="<li>SECRET</li>">l</a> b</p>';
    assert.equal(stripHtmlValidation('markdown', titled), 'a [l](https://x.test) b\n');
    assert.equal(stripHtmlValidation('normal', titled, true), 'a https://x.test b');
    assert.equal(
      stripHtmlValidation('markdown', '<h1 class="<x>">T</h1><p>b</p>'),
      '# T\nb\n'
    );
    const pictured =
      '<p>Look <img src="https://cdn.test/a.png" alt="secret <a x"> and <a href="https://example.com">link</a></p>';
    assert.equal(stripHtmlValidation('normal', pictured, true), 'Look  and https://example.com');
    assert.equal(
      stripHtmlValidation('markdown', pictured),
      'Look  and [link](https://example.com)\n'
    );
    assert.equal(
      stripHtmlValidation(
        'normal',
        '<p>Hi <span class="mention" data-mention-id="1" data-mention-label="<li>x">@Ana</span> there</p><ul><li><p>one</p></li></ul>',
        true
      ),
      'Hi @Ana there\n- one\n'
    );
  });

  it('writes them encoded for an html channel, and its pictures keep their alt', () => {
    assert.equal(
      stripHtmlValidation('html', '<p>a <a href="https://x.test" title="<b>t</b>">l</a></p>'),
      '<p>a <a href="https://x.test" title="&lt;b&gt;t&lt;/b&gt;">l</a></p>'
    );
    assert.match(
      inlineHtml('<p>x</p><img src="https://cdn.example.com/a.png" alt="The <Button> component">'),
      /<img src="https:\/\/cdn\.example\.com\/a\.png" alt="The &lt;Button&gt; component">/
    );
  });

  it('reads past a comment with a quote in it', () => {
    const html = '<p>a</p><!-- it"s --><p>b <strong>c</strong> &lt;3</p>';
    assert.equal(stripHtmlValidation('normal', html, true), 'a\nb 𝗰 <3');
    assert.equal(stripHtmlValidation('markdown', html), 'a\nb **c** <3\n');
  });

  it('reads a comment with markup in it as one with only words, as before', () => {
    const comments = [
      '<!-- <b>x</b> <strong>y</strong> <u>z</u> -->',
      '<!--[if mso]><p>x</p><![endif]-->',
      '<!-- <img src="https://cdn.test/a.png" alt="b"> -->',
      '<!-- <a href="https://x.test">x</a> <li>q</li> <h1>u</h1> -->',
      '<!-- <span data-mention-id="2" data-mention-label="y">@y</span> -->',
      '<!-- 1 > 0 && 0 < 1 -->',
      '<!---->',
    ];
    const html = (comment: string) =>
      `<h1>t</h1>${comment}<p>a <strong>b</strong> <a href="https://y.test">y</a></p>` +
      `<ul><li>r</li></ul><p><span data-mention-id="1" data-mention-label="x">@x</span></p>`;
    for (const comment of comments) {
      for (const [type, bold, none] of [
        ['normal', true, false],
        ['normal', false, false],
        ['markdown', false, false],
        ['html', false, false],
        ['none', false, false],
        ['none', false, true],
      ] as const) {
        assert.equal(
          stripHtmlValidation(type, html(comment), bold, none, false, undefined, true),
          stripHtmlValidation(type, html('<!-- note -->'), bold, none, false, undefined, true),
          `${type} ${comment}`
        );
      }
    }
    // Text with no paragraph is returned as it is, comment and all, and
    // the comment's < and > come back encoded like the text around it.
    assert.equal(
      stripHtmlValidation('normal', 'a <!-- note --> b &lt;3', true),
      'a <!-- note --> b &lt;3'
    );
    assert.equal(
      stripHtmlValidation('normal', 'a <!-- <b>x</b> --> b', true),
      'a <!-- &lt;b&gt;x&lt;/b&gt; --> b'
    );
  });

  it('stays fast on many tag openers inside a comment with a quote in it', () => {
    const html = '<p>a</p><!--' + '"<a '.repeat(50_000);
    for (const [type, text] of [
      ['normal', 'a'],
      ['markdown', 'a\n'],
      ['html', '<p>a</p>'],
      ['none', 'a'],
    ] as const) {
      const started = Date.now();
      assert.equal(stripHtmlValidation(type, html, true), text);
      assert.ok(
        Date.now() - started < 1_000,
        `${type} took ${Date.now() - started} ms`
      );
    }
  });

  it('stays fast on many tag openers inside one attribute value', () => {
    for (const html of [
      `<p>x <img src="https://cdn.test/a.png" alt="${'<a '.repeat(50_000)}"> y</p>`,
      `<p>x <img src="https://cdn.test/a.png" alt="${'<li '.repeat(50_000)}"> y</p>`,
      `<p>x <span class="${'<a href '.repeat(30_000)}">y</span></p>`,
      `<p>x <img src="https://cdn.test/a.png" alt="${'<h1>'.repeat(50_000)}"> y</p>`,
    ]) {
      for (const type of ['normal', 'markdown', 'html', 'none'] as const) {
        const started = Date.now();
        assert.match(stripHtmlValidation(type, html, true), /x/);
        assert.ok(
          Date.now() - started < 1_000,
          `${type} took ${Date.now() - started} ms`
        );
      }
    }
  });
});

describe('hasHtmlTag', () => {
  // The pattern it replaces, kept to compare against.
  const before = (text: string) => /<\/?[a-z][\s\S]*>/i.test(text);

  it('answers what the pattern it replaces answered', () => {
    for (const text of [
      '',
      'plain text',
      'a > b',
      'a < b',
      '<p>x</p>',
      '<P DIR="auto">x</P>',
      'x </b',
      'x </b>',
      '<3 and >',
      '</a',
      'a <b',
      '< b>',
      '</>',
      '<1>',
      'x<a\n\ny>',
      '> <a',
      '<a<a>',
      '<<a>',
      '<//a>',
      'Tom &amp; Jerry',
      '&lt;p&gt;',
    ]) {
      assert.equal(hasHtmlTag(text), before(text), JSON.stringify(text));
    }
  });

  it('stays linear on a long run of tag openers with no end', () => {
    const started = Date.now();
    assert.equal(hasHtmlTag('<a'.repeat(500_000)), false);
    assert.equal(hasHtmlTag('</a'.repeat(300_000) + '>'), true);
    assert.ok(Date.now() - started < 1_000, `took ${Date.now() - started} ms`);
  });
});

// What the composer previews render: the text decoded, escaped, and then
// their own markup around a mention, as facebook.preview.tsx and the others
// build it.
const preview = (content: string) => {
  const text = previewText(
    content.replace(
      /<span.*?data-mention-id="([.\s\S]*?)"[.\s\S]*?>([.\s\S]*?)<\/span>/gi,
      (match, id, label) => `[[[${label}]]]`
    )
  );
  const html = sanitizePreviewHtml(
    escape(text).replace(
      /\[\[\[([.\s\S]*?)]]]/,
      (match, label) => `<span class="mention">${label}</span>`
    )
  );
  const shown = (nodes: any[]): string =>
    nodes
      .map((node) =>
        node.nodeName === '#text' ? node.value : shown(node.childNodes || [])
      )
      .join('');
  return {
    text: shown((parseFragment(html) as any).childNodes),
    tags: elements(html).map((element) => element.tag),
  };
};

describe('previewText', () => {
  it('reads editor content the way stripHtmlValidation does', () => {
    for (const html of [
      '<p dir="auto">Hello <strong>you</strong></p><p dir="auto">a &amp; b</p>',
      '<p>one<br>two</p>',
      'a<br>b',
      '<ul><li><p>x</p></li></ul>',
    ]) {
      assert.equal(previewText(html), stripHtmlValidation('normal', html, true));
    }
  });

  it('decodes plain text sent through the API, which has no paragraph', () => {
    const typed = 'Tom & Jerry <3 "quoted" it\'s\nsecond line';
    const stored = sanitizePostContent(typed);
    assert.notEqual(stored, typed);
    assert.equal(previewText(stored), typed);
    assert.deepEqual(preview(stored), { text: typed, tags: [] });
  });

  it('shows no tags of plain text with markup but no paragraph', () => {
    const { text, tags } = preview('<strong>Big</strong> news &amp; more');
    assert.deepEqual(tags, []);
    assert.equal(text, '𝗕𝗶𝗴 news & more');
  });

  it('shows markup typed as text as text, never as elements', () => {
    const typed =
      '<style>body{display:none}</style><form action="https://example.com/x"><input name="p"></form><img src="https://example.com/a.png">';
    const { text, tags } = preview(
      `<p dir="auto">${escape(typed)}</p><p dir="auto">${escape(typed)}</p>`
    );
    assert.deepEqual(tags, []);
    assert.equal(text, `${typed}\n${typed}`);
  });

  it('keeps the mention markup, and only that', () => {
    assert.deepEqual(
      preview(
        '<p dir="auto">hi <span class="mention" data-mention-id="1" data-mention-label="Ana">@Ana</span></p>'
      ),
      { text: 'hi @Ana', tags: ['span'] }
    );
    assert.deepEqual(
      preview(
        '<p dir="auto">hi <span class="mention" data-mention-id="1" data-mention-label="x">&lt;img src="https://example.com/a.png"&gt;</span></p>'
      ),
      { text: 'hi <img src="https://example.com/a.png">', tags: ['span'] }
    );
  });
});

describe('plug text', () => {
  it('is HTML only when it opens with a block tag, as the rich editor writes it', () => {
    for (const html of ['<p>a</p>', '  <ul><li>a</li></ul>', '<H2>a</H2>']) {
      assert.equal(startsWithBlockTag(html), true, html);
    }
    for (const text of ['Tom & Jerry', 'Use code <SAVE10>', '<3 all', '<me>']) {
      assert.equal(startsWithBlockTag(text), false, text);
    }
  });

  it('goes out as written when it is plain, and converted when it is HTML', () => {
    assert.equal(plugPostText('Tom & Jerry'), 'Tom & Jerry');
    assert.equal(plugPostText('Use code <SAVE10>'), 'Use code <SAVE10>');
    assert.equal(plugPostText('Thanks <3\nsee you'), 'Thanks <3\nsee you');
    assert.equal(
      plugPostText('<p>Tom &amp; Jerry</p><p>second</p>'),
      'Tom & Jerry\nsecond'
    );
  });
});

// Plain text from the public API or MCP is stored as HTML text: the
// sanitizer escapes it once it holds a "<". What a channel gets is the text.
describe('publishedText', () => {
  const stored = (text: string) => sanitizePostContent(text);

  it('posts plain API text as it was sent, where the stored escapes went out', () => {
    assert.equal(stored('Thanks <3'), 'Thanks &lt;3');
    assert.equal(stored('a & b <3'), 'a &amp; b &lt;3');
    for (const sent of [
      'Thanks <3',
      'a & b <3',
      'x < y && y > z',
      'a > b, b < c',
      // No "<": stored as sent, and posted as sent.
      'Tom & Jerry',
      'a > b',
    ]) {
      for (const editor of ['normal', 'markdown', 'none'] as const) {
        assert.equal(publishedText(editor, stored(sent)), sent, `${editor}: ${sent}`);
      }
      // What the composer preview showed for it all along.
      assert.equal(publishedText('normal', stored(sent)), previewText(stored(sent)));
    }
  });

  it('decodes once', () => {
    // API text "&amp;lt; or <3" (HTML for the text "&lt; or <3") is stored
    // "&amp;lt; or &lt;3" and posts as "&lt; or <3", not "< or <3".
    assert.equal(stored('&amp;lt; or <3'), '&amp;lt; or &lt;3');
    assert.equal(publishedText('normal', stored('&amp;lt; or <3')), '&lt; or <3');
    assert.equal(publishedText('normal', 'I typed &amp;amp; here'), 'I typed &amp; here');
    // From the editor a typed "&amp;" is HTML, and posts as typed, as before.
    assert.equal(
      publishedText('normal', stored('<p>I typed &amp;amp; here</p>')),
      'I typed &amp; here'
    );
    // Without a "<" nothing was escaped, so API text is read as the HTML the
    // API takes, the way the preview and the HTML channels read it.
    assert.equal(stored('AT&amp;T'), 'AT&amp;T');
    assert.equal(publishedText('normal', 'AT&amp;T'), 'AT&T');
    assert.equal(previewText('AT&amp;T'), 'AT&T');
    // A non-breaking space is a space, as on the HTML path and the preview.
    assert.equal(stored('a\u00a0b <3'), 'a&nbsp;b &lt;3');
    assert.equal(publishedText('normal', stored('a\u00a0b <3')), 'a b <3');
    // What the sanitizer never writes is left alone.
    assert.equal(publishedText('normal', 'say &quot;hi&quot;'), 'say &quot;hi&quot;');
  });

  it('gives a channel that takes HTML the stored text, which is that text in HTML', () => {
    assert.equal(publishedText('html', stored('Thanks <3')), 'Thanks &lt;3');
    assert.equal(publishedText('html', stored('a & b <3')), 'a &amp; b &lt;3');
    assert.equal(publishedText('html', 'Tom & Jerry'), 'Tom & Jerry');
  });

  it('converts the editor HTML exactly as before', () => {
    for (const html of [
      '<p>Tom &amp; Jerry &lt;3</p>',
      '<p>a</p><p><strong>bold</strong> &amp; <u>under</u></p>',
      '<p>one<br>two</p><ul><li><p>item</p></li></ul>',
      '<p>&amp;lt; typed</p>',
    ]) {
      for (const editor of ['normal', 'markdown', 'html', 'none'] as const) {
        assert.equal(
          publishedText(editor, html),
          stripHtmlValidation(editor, html, true, false, false),
          `${editor}: ${html}`
        );
      }
    }
    assert.equal(publishedText('normal', '<p>Tom &amp; Jerry &lt;3</p>'), 'Tom & Jerry <3');
  });

  it('passes the mention format and inline images on to the HTML path', () => {
    const mention =
      '<p>hi <span data-mention-id="42" data-mention-label="Ada">@Ada</span></p>';
    const format = (id: string, name: string) => `[${id}:${name}]`;
    assert.equal(
      publishedText('normal', mention, format),
      stripHtmlValidation('normal', mention, true, false, false, format)
    );
    const image = '<p>a</p><img src="https://example.com/a.png" alt="x"><p>b</p>';
    assert.equal(
      publishedText('html', image, undefined, true),
      stripHtmlValidation('html', image, true, false, false, undefined, true)
    );
  });

  it('measures plain text by what is posted', () => {
    const sent = 'Tom & Jerry <3';
    assert.equal(stored(sent).length, sent.length + 7);
    assert.equal(countLength('x', publishedText('normal', stored(sent))), sent.length);
  });
});

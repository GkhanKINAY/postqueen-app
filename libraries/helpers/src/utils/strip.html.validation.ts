import striptags from 'striptags';
import {
  parseFragment,
  serialize,
  type DefaultTreeAdapterTypes,
} from 'parse5';
import { isAllowedUploadPath } from '@gitroom/helpers/utils/valid.url.path';
import { urlRegex } from '@gitroom/helpers/utils/strip.links';

const bold = {
  a: '𝗮',
  b: '𝗯',
  c: '𝗰',
  d: '𝗱',
  e: '𝗲',
  f: '𝗳',
  g: '𝗴',
  h: '𝗵',
  i: '𝗶',
  j: '𝗷',
  k: '𝗸',
  l: '𝗹',
  m: '𝗺',
  n: '𝗻',
  o: '𝗼',
  p: '𝗽',
  q: '𝗾',
  r: '𝗿',
  s: '𝘀',
  t: '𝘁',
  u: '𝘂',
  v: '𝘃',
  w: '𝘄',
  x: '𝘅',
  y: '𝘆',
  z: '𝘇',
  A: '𝗔',
  B: '𝗕',
  C: '𝗖',
  D: '𝗗',
  E: '𝗘',
  F: '𝗙',
  G: '𝗚',
  H: '𝗛',
  I: '𝗜',
  J: '𝗝',
  K: '𝗞',
  L: '𝗟',
  M: '𝗠',
  N: '𝗡',
  O: '𝗢',
  P: '𝗣',
  Q: '𝗤',
  R: '𝗥',
  S: '𝗦',
  T: '𝗧',
  U: '𝗨',
  V: '𝗩',
  W: '𝗪',
  X: '𝗫',
  Y: '𝗬',
  Z: '𝗭',
  '1': '𝟭',
  '2': '𝟮',
  '3': '𝟯',
  '4': '𝟰',
  '5': '𝟱',
  '6': '𝟲',
  '7': '𝟳',
  '8': '𝟴',
  '9': '𝟵',
  '0': '𝟬',
};

const underlineMap = {
  a: 'a̲',
  b: 'b̲',
  c: 'c̲',
  d: 'd̲',
  e: 'e̲',
  f: 'f̲',
  g: 'g̲',
  h: 'h̲',
  i: 'i̲',
  j: 'j̲',
  k: 'k̲',
  l: 'l̲',
  m: 'm̲',
  n: 'n̲',
  o: 'o̲',
  p: 'p̲',
  q: 'q̲',
  r: 'r̲',
  s: 's̲',
  t: 't̲',
  u: 'u̲',
  v: 'v̲',
  w: 'w̲',
  x: 'x̲',
  y: 'y̲',
  z: 'z̲',
  A: 'A̲',
  B: 'B̲',
  C: 'C̲',
  D: 'D̲',
  E: 'E̲',
  F: 'F̲',
  G: 'G̲',
  H: 'H̲',
  I: 'I̲',
  J: 'J̲',
  K: 'K̲',
  L: 'L̲',
  M: 'M̲',
  N: 'N̲',
  O: 'O̲',
  P: 'P̲',
  Q: 'Q̲',
  R: 'R̲',
  S: 'S̲',
  T: 'T̲',
  U: 'U̲',
  V: 'V̲',
  W: 'W̲',
  X: 'X̲',
  Y: 'Y̲',
  Z: 'Z̲',
  '1': '1̲',
  '2': '2̲',
  '3': '3̲',
  '4': '4̲',
  '5': '5̲',
  '6': '6̲',
  '7': '7̲',
  '8': '8̲',
  '9': '9̲',
  '0': '0̲',
};

// parse5 leaves < and > as they are inside attribute values and comments,
// where the patterns below would read them as tags. It writes every value in
// double quotes (a `"` inside one as &quot;), so a quote inside a tag opens or
// closes a value. A comment's text may hold a lone `"`, so it is read up to its
// `-->` with only < and > escaped; striptags drops comments on every path.
const escapeAttributes = (html: string) => {
  const out: string[] = [];
  let inTag = false;
  let inQuote = false;
  for (let at = 0; at < html.length; at++) {
    const char = html[at];
    if (inQuote) {
      inQuote = char !== '"';
      out.push(char === '<' ? '&lt;' : char === '>' ? '&gt;' : char);
      continue;
    }
    if (inTag) {
      inQuote = char === '"';
      inTag = char !== '>';
    } else if (char === '<' && html.startsWith('!--', at + 1)) {
      const close = html.indexOf('-->', at + 4);
      const end = close === -1 ? html.length : close;
      out.push(
        '<!--',
        html.slice(at + 4, end).replace(/</g, '&lt;').replace(/>/g, '&gt;'),
        close === -1 ? '' : '-->'
      );
      at = close === -1 ? end : close + 2;
      continue;
    } else {
      inTag = char === '<';
    }
    out.push(char);
  }
  return out.join('');
};

export const stripHtmlValidation = (
  type: 'none' | 'normal' | 'markdown' | 'html',
  val: string,
  replaceBold = false,
  none = false,
  plain = false,
  convertMentionFunction?: (idOrHandle: string, name: string) => string,
  inlineImages = false
): string => {
  if (plain) {
    return val;
  }

  const fragment = parseFragment(val);
  // An html channel keeps a soft line break as its <br>; every other type
  // gets the text it stands for.
  const breaks =
    type === 'html'
      ? 0
      : breaksToText(
          fragment,
          type === 'markdown' ? MARKDOWN_ONE_LINE_TAGS : ONE_LINE_TAGS
        );
  // The plain text a preview shows (a calendar card, an agent's draft, the
  // signatures list, the public page's title) asks for 'none' with `none` set, and gets each
  // paragraph on a line of its own instead of "<p>a</p><p>b</p>" as "ab".
  // Without `none` the text stays joined as before: an X article's fallback
  // block and an email's excerpt read it that way.
  if (type === 'none' && none) {
    blocksToLines(fragment);
  }
  const value = escapeAttributes(serialize(fragment));

  if (type === 'none') {
    return striptags(value)
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<')
      .replace(/&amp;/gi, '&')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&quot;/gi, '"')
      .replace(/&#39;/gi, "'");
  }

  if (type === 'html') {
    // The result is HTML a channel publishes as it is (WordPress, ListMonk)
    // or parses (Telegram, an X article), so the text stays encoded the way
    // parse5 serialized it: a typed "<script>" is "&lt;script&gt;", text and
    // not a tag. Only &nbsp; becomes a space, as on the other paths. Attribute
    // values are left alone too: decoding `&amp;quot;` inside a tag closed the
    // attribute and made whatever followed an attribute of its own.
    return decodeTextSpaces(
      striptags(
        convertMention(
          inlineImages ? convertImages(value) : value,
          convertMentionFunction
        ),
        [
          'ul',
          'li',
          'h1',
          'h2',
          'h3',
          'p',
          'strong',
          'u',
          'a',
          'br',
          ...(inlineImages ? ['img'] : []),
        ]
      )
    );
  }

  if (type === 'markdown') {
    return striptags(
      convertMention(
        value
          .replace(/<h1[^>]*>([.\s\S]*?)<\/h1>/g, (match, p1) => {
            return `<h1># ${p1}</h1>\n`;
          })
          .replace(/&amp;/gi, '&')
          .replace(/&nbsp;/gi, ' ')
          .replace(/&quot;/gi, '"')
          .replace(/&#39;/gi, "'")
          .replace(/<h2[^>]*>([.\s\S]*?)<\/h2>/g, (match, p1) => {
            return `<h2>## ${p1}</h2>\n`;
          })
          .replace(/<h3[^>]*>([.\s\S]*?)<\/h3>/g, (match, p1) => {
            return `<h3>### ${p1}</h3>\n`;
          })
          .replace(/<u>([.\s\S]*?)<\/u>/g, (match, p1) => {
            return `<u>__${p1}__</u>`;
          })
          .replace(/<strong>([.\s\S]*?)<\/strong>/g, (match, p1) => {
            return `<strong>**${p1}**</strong>`;
          })
          .replace(/<li.*?>([.\s\S]*?)<\/li.*?>/gm, (match, p1) => {
            return `<li>- ${p1.replace(/\n/gm, '')}</li>`;
          })
          .replace(/<p[^>]*>([.\s\S]*?)<\/p>/g, (match, p1) => {
            return `<p>${p1}</p>\n`;
          })
          .replace(
            /<a.*?href="([.\s\S]*?)".*?>([.\s\S]*?)<\/a>/g,
            (match, p1, p2) => {
              return `<a href="${p1}">[${p2}](${p1})</a>`;
            }
          ),
        convertMentionFunction
      )
    )
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<');
  }

  // A <br> marks the value as HTML the way a paragraph does.
  if (!breaks && !/<p[\s>]/i.test(value) && !none) {
    return value;
  }

  const html = (value || '')
    .replace(/&amp;/gi, '&')
    .replace(/&nbsp;/gi, ' ')
    .replace(/&quot;/gi, '"')
    .replace(/&#39;/gi, "'")
    .replace(/^<p[^>]*>/i, '')
    .replace(/<p[^>]*>/gi, '\n')
    .replace(/<\/p>/gi, '');

  if (none) {
    return striptags(html).replace(/&gt;/gi, '>').replace(/&lt;/gi, '<');
  }

  if (replaceBold) {
    const processedHtml = convertMention(
      convertToAscii(
        html
          .replace(
            /<a.*?href="([.\s\S]*?)".*?>([.\s\S]*?)<\/a>/g,
            (match, p1, p2) => {
              return `<a href="${p1}">${p1}</a>`;
            }
          )
          .replace(/<ul>/, '\n<ul>')
          .replace(/<\/ul>\n/, '</ul>')
          .replace(/<li.*?>([.\s\S]*?)<\/li.*?>/gm, (match, p1) => {
            return `<li><p>- ${p1.replace(/\n/gm, '')}\n</p></li>`;
          })
      ),
      convertMentionFunction
    );

    return striptags(processedHtml)
      .replace(/&gt;/gi, '>')
      .replace(/&lt;/gi, '<')
      .replace(/&𝗹𝘁;/gi, '<')
      .replace(/&𝗴𝘁;/gi, '>')
      .replace(/&g̲t̲;/gi, '>')
      .replace(/&l̲t̲;/gi, '<');
  }

  // Strip all other tags
  return striptags(html, ['ul', 'li', 'h1', 'h2', 'h3'])
    .replace(/&gt;/gi, '>')
    .replace(/&lt;/gi, '<');
};

// The elements the plain text and markdown below put on one line: a list
// item everywhere, and in markdown a heading too, whose "# " covers one line.
const ONE_LINE_TAGS = ['li'];
const MARKDOWN_ONE_LINE_TAGS = ['li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

// A soft line break (Shift+Enter in the editor, or a pasted <br>) as the
// text it stands for: a newline, or a space inside an element that is put on
// one line. It is done on the parsed tree rather than with a pattern over the
// markup, so it stays linear on any input and leaves a "<br>" inside an
// attribute value alone. Returns how many it replaced.
const breaksToText = (
  fragment: DefaultTreeAdapterTypes.ParentNode,
  oneLineTags: string[]
) => {
  let replaced = 0;
  const stack = [{ node: fragment, oneLine: false }];
  while (stack.length) {
    const { node, oneLine } = stack.pop()!;
    const children = node.childNodes;
    for (let index = 0; index < children.length; index++) {
      const child = children[index];
      if (child.nodeName === 'br') {
        children[index] = {
          nodeName: '#text',
          value: oneLine ? ' ' : '\n',
          parentNode: node,
        };
        replaced++;
      } else if ('childNodes' in child) {
        stack.push({
          node: child,
          oneLine: oneLine || oneLineTags.includes(child.nodeName),
        });
      }
    }
  }
  return replaced;
};

// What the editor writes as blocks: a line of its own each.
const BLOCK_TAGS = ['p', 'ul', 'ol', 'li', 'h1', 'h2', 'h3', 'h4', 'h5', 'h6'];

const isBlankText = (node: DefaultTreeAdapterTypes.ChildNode) =>
  node.nodeName === '#text' &&
  !(node as DefaultTreeAdapterTypes.TextNode).value.trim();

// A newline between a block and whatever is next to it, on the parsed tree
// like the soft breaks above, so it stays linear and leaves attribute values
// alone. Whitespace already between them is separation enough.
const blocksToLines = (fragment: DefaultTreeAdapterTypes.ParentNode) => {
  const stack = [fragment];
  while (stack.length) {
    const node = stack.pop()!;
    const children: DefaultTreeAdapterTypes.ChildNode[] = [];
    for (const child of node.childNodes) {
      const previous = children[children.length - 1];
      if (
        previous &&
        (BLOCK_TAGS.includes(previous.nodeName) ||
          BLOCK_TAGS.includes(child.nodeName)) &&
        !isBlankText(previous) &&
        !isBlankText(child)
      ) {
        children.push({ nodeName: '#text', value: '\n', parentNode: node });
      }
      children.push(child);
      if ('childNodes' in child) {
        stack.push(child);
      }
    }
    node.childNodes = children;
  }
};

// &nbsp; as a space, on the text between tags only. "&amp;nbsp;" (a typed
// "&nbsp;") does not match, so nothing is decoded twice.
const decodeTextSpaces = (html: string) =>
  html
    .split(/(<[^>]*>)/)
    .map((part, index) => (index % 2 ? part : part.replace(/&nbsp;/gi, ' ')))
    .join('');

// An attribute value as the text it stands for, however many times it was
// encoded.
const decodeAttribute = (value: string) => {
  let current = value;
  for (let i = 0; i < 5; i++) {
    const next = current
      .replace(/&quot;/gi, '"')
      .replace(/&#0*39;|&#x0*27;|&apos;/gi, "'")
      .replace(/&lt;/gi, '<')
      .replace(/&gt;/gi, '>')
      .replace(/&nbsp;/gi, ' ')
      .replace(/&amp;/gi, '&');
    if (next === current) {
      return current;
    }
    current = next;
  }
  return current;
};

const encodeAttribute = (value: string) =>
  value
    .replace(/&/g, '&amp;')
    .replace(/"/g, '&quot;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;');

// A picture is rebuilt from its src and alt alone: the src has to be an
// http(s) URL from where uploads are allowed, so a channel that publishes the
// src as it is (WordPress, ListMonk) follows the same rule as one that
// uploads it (an X article), and both values are encoded again from their
// decoded text, so nothing in them can close the attribute.
export const convertImages = (value: string) => {
  return value.replace(/<img\b[^>]*>/gi, (match) => {
    const rawSrc = /\ssrc="([^"]*)"/i.exec(match)?.[1];
    const rawAlt = /\salt="([^"]*)"/i.exec(match)?.[1];
    const src = rawSrc ? decodeAttribute(rawSrc).trim() : '';
    if (
      !/^https?:\/\/[^\s"'<>]+$/i.test(src) ||
      !isAllowedUploadPath(src)
    ) {
      return '';
    }

    const alt = rawAlt ? decodeAttribute(rawAlt) : '';
    return `<img src="${encodeAttribute(src)}"${
      alt ? ` alt="${encodeAttribute(alt)}"` : ''
    }>`;
  });
};

export const convertMention = (
  value: string,
  process?: (idOrHandle: string, name: string) => string
) => {
  if (!process) {
    return value;
  }

  return value.replace(
    /<span.*?data-mention-id="([.\s\S]*?)"[.\s\S]*?>([.\s\S]*?)<\/span>/gi,
    (match, id, name) => {
      return `<span>` + process(id, name) + `</span>`;
    }
  );
};

/**
 * Whether the text holds an HTML tag, which `/<\/?[a-z][\s\S]*>/i` used to
 * answer. That pattern backtracks for every "<a" with no ">" after it, so a
 * long run of them took seconds (7 s at 100 KB). Only the first opener needs
 * checking: a ">" after any later one is also after the first.
 */
export const hasHtmlTag = (text: string): boolean => {
  const opener = /<\/?[a-z]/i.exec(text);
  return !!opener && text.includes('>', opener.index + opener[0].length);
};

/**
 * Whether the text was written in the rich editor, which always opens it
 * with a block tag. Text typed into a plain field (a plug's textarea, a
 * thread finisher saved before the composer had an editor) is not HTML,
 * even when it holds "<me>" or "<3".
 */
export const startsWithBlockTag = (text: string): boolean =>
  /^<(p|div|h[1-6]|ul|ol|blockquote)\b/i.test(text.trimStart());

// What the sanitizer writes for each character it escapes in text: stored
// content with no tag is plain text written this way. A non-breaking space
// becomes a space, as it does on every other path here.
const STORED_TEXT_ENTITIES: Record<string, string> = {
  amp: '&',
  lt: '<',
  gt: '>',
  nbsp: ' ',
};

/**
 * The message a stored post publishes on a channel with this editor.
 *
 * Content with a tag (the editor's HTML) is converted for the editor, as it
 * always was. Content with none is plain text sent through the public API or
 * MCP. The sanitizer stores text without a "<" as it came, and escapes text
 * with one: "a & b <3" is stored as "a &amp; b &lt;3". A channel that takes
 * HTML gets it as stored, which is that text written in HTML. Every other
 * channel gets the escapes undone in one pass: it used to go out as stored,
 * "Thanks &lt;3". The API takes HTML, so "&amp;" sent through it posts as
 * "&", the way the composer preview and the HTML channels show it; a stored
 * "&amp;lt;" posts as "&lt;", not "<".
 *
 * The publish activity and validatePosts both read the message here, so the
 * provider's checks see what it will post.
 */
export const publishedText = (
  editor: 'none' | 'normal' | 'markdown' | 'html',
  content: string,
  convertMentionFunction?: (idOrHandle: string, name: string) => string,
  inlineImages = false
): string => {
  if (!hasHtmlTag(content)) {
    return editor === 'html'
      ? content
      : content.replace(
          /&(amp|lt|gt|nbsp);/g,
          (_, name: string) => STORED_TEXT_ENTITIES[name]
        );
  }

  return stripHtmlValidation(
    editor,
    content,
    true,
    false,
    false,
    convertMentionFunction,
    inlineImages
  );
};

/**
 * The text an auto plug posts where the network takes plain text with
 * Unicode bold (X, Bluesky, Threads). The plug form is a plain textarea, so
 * its text goes out as written: read as HTML, "Tom & Jerry" went out as
 * "Tom &amp; Jerry" and "<SAVE10>" as an empty tag. A plug saved as HTML
 * starts with a block tag and is converted the way a post is.
 */
export const plugPostText = (text: string): string =>
  stripHtmlValidation('normal', text, true, false, !startsWithBlockTag(text));

export const hasPlainContent = (html: string | undefined): boolean => {
  return stripHtmlValidation('normal', html || '', true).trim().length > 0;
};

/**
 * The text a composer preview shows, decoded, so the preview can escape it
 * before it adds markup of its own. Content with no paragraph and no line
 * break (plain text sent through the API or MCP) is read as one paragraph:
 * stripHtmlValidation alone hands such content back still encoded, and
 * escaped again it would show "&amp;" and its tags as text. The test is the
 * one stripHtmlValidation makes before that return ("A <br> marks the value
 * as HTML"), read on the content before it is parsed.
 */
export const previewText = (content: string): string =>
  stripHtmlValidation(
    'normal',
    /<(?:p|br)[\s/>]/i.test(content) ? content : `<p>${content}</p>`,
    true
  );

/**
 * Keep the root post even when empty (that still fails validation). Drop
 * follow-up items — first comments, extra comments, thread slots — that have
 * no text and no media so they are neither previewed nor published.
 */
export const dropEmptyFollowUps = <
  T extends { content?: string; media?: unknown[]; image?: unknown[] },
>(
  items: T[]
): T[] => {
  return items.filter((item, index) => {
    if (index === 0) {
      return true;
    }
    const media = item.media || item.image || [];
    return hasPlainContent(item.content) || media.length > 0;
  });
};

// Tags, anchors, mentions and links keep their characters: a bold or
// underlined link would stop being a link (𝗵𝘁𝘁𝗽𝘀://... is just text). Walked
// tag by tag rather than with one pattern for all four, which scanned the rest
// of the text for "</a>" from every unclosed "<a" (seconds on 90 KB).
// Built once: split ignores lastIndex, so a shared pattern is safe.
const urlSplit = new RegExp(`(${urlRegex().source})`, 'giu');
const closingTag = { a: /^<\/a\s*>$/i, span: /^<\/span\s*>$/i };
const convertText = (text: string, map: Record<string, string>) => {
  let inside: 'a' | 'span' | null = null;
  return text
    .split(/(<[^<>]*>)/)
    .map((part, index) => {
      if (index % 2) {
        if (inside) {
          if (closingTag[inside].test(part)) {
            inside = null;
          }
        } else if (/^<a\b/i.test(part)) {
          inside = 'a';
        } else if (/^<span\b[^>]*data-mention-id/i.test(part)) {
          inside = 'span';
        }
        return part;
      }
      if (inside) {
        return part;
      }
      return part
        .split(urlSplit)
        .map((piece, i) =>
          i % 2
            ? piece
            : piece
                .split('')
                .map((char) => map[char] || char)
                .join('')
        )
        .join('');
    })
    .join('');
};

export const convertToAscii = (value: string): string => {
  return value
    .replace(/<strong>([\s\S]*?)<\/strong>/gi, (match, p1) => {
      return `<strong>${convertText(p1, bold)}</strong>`;
    })
    .replace(/<u>([\s\S]*?)<\/u>/gi, (match, p1) => {
      return `<u>${convertText(p1, underlineMap)}</u>`;
    });
};

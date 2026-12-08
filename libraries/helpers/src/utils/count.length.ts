// @ts-ignore
import twitter from 'twitter-text';

// Networks that count their limit character by character, and how. Any other
// network but X (twitter-text, below) counts UTF-16 units, String.length.
const PER_CHARACTER: Record<string, { emojiAsUtf8Bytes: boolean }> = {
  // "Text posts are limited to 500 characters" and "Emojis are counted as
  // the number of UTF-8 bytes":
  // https://developers.facebook.com/docs/threads/posts
  threads: { emojiAsUtf8Bytes: true },
};

const utf8Bytes = (codePoint: number) =>
  codePoint < 0x80 ? 1 : codePoint < 0x800 ? 2 : codePoint < 0x10000 ? 3 : 4;

// A pictograph, a skin tone or a flag letter starts or extends an emoji; a
// joiner, a variation selector, a keycap or a tag only extends one, so the
// same characters in other scripts still count once.
const EMOJI = /\p{Extended_Pictographic}|\p{Emoji_Modifier}|\p{Regional_Indicator}/u;
const EMOJI_PART = /[\u200d\ufe0e\ufe0f\u20e3\u{e0020}-\u{e007f}]/u;

// Each character (code point) of the text with what it counts for.
function* characterWeights(
  text: string,
  { emojiAsUtf8Bytes }: { emojiAsUtf8Bytes: boolean }
) {
  let inEmoji = false;
  for (const char of text) {
    inEmoji =
      emojiAsUtf8Bytes && (EMOJI.test(char) || (inEmoji && EMOJI_PART.test(char)));
    yield {
      char,
      weight: inEmoji ? utf8Bytes(char.codePointAt(0)!) : 1,
    };
  }
}

// Where the preview's crop falls for a network that counts per character:
// after the last whole character that fits in `maxChars`, never inside a
// surrogate pair.
const characterEnd = (
  text: string,
  maxChars: number,
  counting: { emojiAsUtf8Bytes: boolean }
) => {
  let chars = 0;
  let index = 0;
  for (const { char, weight } of characterWeights(text, counting)) {
    chars += weight;
    if (chars > maxChars) {
      return index;
    }
    index += char.length;
  }
  // Everything fits. A character outside the BMP that is not an emoji counts
  // once but is two UTF-16 units, so the limit alone can fall short of the
  // text's end.
  return Math.max(maxChars, index);
};

export const textSlicer = (
  integrationType: string,
  end: number,
  text: string
): { start: number; end: number } => {
  if (PER_CHARACTER[integrationType]) {
    return {
      start: 0,
      end: characterEnd(text, end, PER_CHARACTER[integrationType]),
    };
  }

  if (integrationType !== 'x') {
    return {
      start: 0,
      end,
    };
  }

  const { validRangeEnd, valid } = twitter.parseTweet(text, {
    version: 3,
    maxWeightedTweetLength: end,
    scale: 100,
    defaultWeight: 200,
    emojiParsingEnabled: true,
    transformedURLLength: 23,
    ranges: [
      { start: 0, end: 4351, weight: 100 },
      { start: 8192, end: 8205, weight: 100 },
      { start: 8208, end: 8223, weight: 100 },
      { start: 8242, end: 8247, weight: 100 },
    ],
  });

  return {
    start: 0,
    end: valid ? end : validRangeEnd,
  };
};

export const weightedLength = (text: string): number => {
  return twitter.parseTweet(text).weightedLength;
};

export const countLength = (integrationType: string, text: string): number => {
  if (integrationType === 'x') {
    return weightedLength(text);
  }

  if (PER_CHARACTER[integrationType]) {
    let length = 0;
    for (const { weight } of characterWeights(
      text,
      PER_CHARACTER[integrationType]
    )) {
      length += weight;
    }
    return length;
  }

  return text.length;
};

import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const pickers = {
  tiktok: read('./tiktok/tiktok.music.tsx'),
  instagram: read('./instagram/instagram.audio.tsx'),
};
const icons = read('../../ui/icons/index.tsx');

describe('music pickers (TikTok music, Instagram audio)', () => {
  for (const [name, source] of Object.entries(pickers)) {
    describe(name, () => {
      it('attaches a track only from its add button, not by clicking the row', () => {
        const select = name === 'tiktok' ? 'selectMusic' : 'selectAudio';
        assert.match(
          source,
          new RegExp(`aria-label=\\{t\\('add', 'Add'\\)\\}\\s*onClick=\\{\\(\\) => ${select}\\(`)
        );
        assert.equal(
          source.match(new RegExp(`onClick=\\{\\(\\) => ${select}\\(`, 'g'))
            ?.length,
          1
        );
      });

      it('plays and stops the attached track, looked up again on demand', () => {
        assert.match(source, /onClick=\{playSelected\}/);
        assert.match(source, /setSelectedPreview\('unavailable'\)/);
        // A lookup that ends after the picker is gone, or after the track
        // was removed or replaced, plays nothing.
        assert.match(
          source,
          /if \(unmounted\.current \|\| lookup !== previewLookup\.current\) \{\s*return;\s*\}/
        );
        // Removing or replacing the track stops what is playing and voids a
        // lookup still on its way.
        assert.match(
          source,
          /stopPreview\(\);\s*previewLookup\.current\+\+;\s*setSelectedPreview\(''\);\s*emit\(undefined\);/
        );
        assert.match(
          source,
          /stopPreview\(\);\s*previewLookup\.current\+\+;\s*setSelectedPreview\(''\);\s*setOpen\(false\);/
        );
      });

      it('catches a preview that fails to play instead of crashing', () => {
        assert.match(
          source,
          /newPlayer\.play\(\)\.catch\(\(\) => \{\s*if \(player\.current === newPlayer\)/
        );
      });

      it('is drawn with pq tokens and the shared icons, not the old palette', () => {
        assert.doesNotMatch(source, /newBgColorInner|newTableBorder|textColor|#[0-9a-f]{3,8}\b/i);
        assert.match(source, /<PlayIcon size=\{14\} \/>/);
        assert.match(source, /<StopIcon size=\{14\} \/>/);
        assert.match(source, /<PlusIcon size=\{16\} \/>/);
      });
    });
  }

  it('draws the TikTok location picker beside them the same way', () => {
    const location = read('./tiktok/tiktok.location.tsx');
    assert.doesNotMatch(location, /newBgColorInner|newTableBorder|textColor|opacity-70/);
    assert.match(location, /<CloseIcon size=\{16\} \/>/);
    assert.match(location, /<PlusIcon size=\{14\} \/>/);
    // A result is still picked by clicking it: a place has no preview.
    assert.match(location, /onClick=\{\(\) => selectLocation\(location\)\}/);
  });

  it('says on TikTok which tracks can be attached', () => {
    assert.match(pickers.tiktok, /'tiktok_music_library_only'/);
  });

  it('adds Play and Stop to the shared icons, drawn in currentColor', () => {
    for (const icon of ['PlayIcon', 'StopIcon']) {
      const body = icons.slice(icons.indexOf(`export const ${icon}`));
      assert.match(body.slice(0, 600), /fill="currentColor"/);
    }
  });
});

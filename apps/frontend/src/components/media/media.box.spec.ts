import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const source = readFileSync(
  fileURLToPath(new URL('./media.box.tsx', import.meta.url)),
  'utf8',
);
const uploader = readFileSync(
  fileURLToPath(new URL('./new.uploader.tsx', import.meta.url)),
  'utf8',
);

describe('Media library thumbnails', () => {
  it('are square tiles, not 4/3 banners', () => {
    assert.match(source, /MEDIA_LIBRARY_THUMB_ASPECT = 'aspect-square'/);
    assert.match(source, /MEDIA_LIBRARY_THUMB_FILL = 'absolute inset-0 h-full w-full'/);
    assert.doesNotMatch(source, /aspect-\[4\/3\]/);
  });

  it('crops the drop-zone and picker grids with object-cover', () => {
    assert.match(source, /data-pq="media-grid"/);
    assert.match(source, /data-pq="media-library-grid"/);
    // Two real thumbs plus the uploading tile's skeleton, which fills the
    // same frame so the grid does not shift when the file lands.
    assert.equal(
      source.split('className={MEDIA_LIBRARY_THUMB_FILL}').length - 1,
      3
    );
    assert.match(source, /className="h-full w-full object-cover"/);
  });

  it('shows a file on its way in as a tile with its percentage, in both grids', () => {
    assert.match(source, /data-pq="media-uploading"/);
    assert.match(source, /uppy\.on\('upload-progress', progress\)/);
    assert.match(source, /uppy\.off\('upload-progress', progress\)/);
    assert.equal(source.match(/<UploadingTile\s+key=\{upload\.id\}/g)?.length, 2);
    // The empty state waits for uploads too, and the tiles clear once the
    // list has been refetched, not before.
    assert.match(source, /visibleMedia\.length === 0 && uploads\.length === 0/);
    assert.match(source, /await mutate\(\);\n\s+setUploads\(\[\]\)/);
    // A video tile draws its saved poster instead of a grey frame.
    assert.match(source, /poster=\{media\.thumbnail \? mediaDirectory\.set\(media\.thumbnail\) : undefined\}/);
  });

  it('lets a file on its way in be cancelled from its tile, in both grids', () => {
    assert.match(source, /aria-label=\{t\('cancel_upload', 'Cancel upload'\)\}/);
    assert.match(source, /\(id: string\) => \(\) => uppy\.removeFile\(id\)/);
    assert.equal(source.split('onCancel={cancelUpload(upload.id)}').length - 1, 2);
    // Once the server has answered there is no request left to abort.
    assert.match(source, /!upload\.processing && upload\.percent < 100 && \(/);
    // The last running upload gone ends it there and then, and the empty
    // `complete` that follows cannot clear an upload started since.
    assert.match(
      uploader,
      /on\('file-removed', \(\) => \{\n\s+if \(Object\.keys\(uppy2\.getState\(\)\.currentUploads\)\.length > 0\) \{\n\s+return;\n\s+\}\n\s+setLocked\(false\);\n\s+props\.onEnd\(\);/,
    );
    assert.match(
      uploader,
      /on\('complete', async \(result\) => \{\n(\s+\/\/.*\n)+\s+if \(!result\.successful\?\.length && !result\.failed\?\.length\) \{\n\s+return;/,
    );
  });

  it('lets the composer picker fill two full square rows instead of a 264px cap', () => {
    assert.match(source, /MEDIA_LIBRARY_PICKER_HEIGHT = 'min\(760px, 86vh\)'/);
    assert.match(source, /MEDIA_LIBRARY_TWO_ROW_MIN = 'min\(348px,42vh\)'/);
    assert.match(source, /minHeight: MEDIA_LIBRARY_TWO_ROW_MIN/);
    assert.match(source, /flex h-full min-h-0 w-full flex-col/);
    assert.doesNotMatch(source, /max-h-\[min\(380px,48vh\)\]/);
    assert.doesNotMatch(source, /max-h-\[min\(264px,28vh\)\]/);
    assert.doesNotMatch(source, /visibleMedia\.length > 8/);
  });

  it('paints pick order as a brand chip with on-brand digits', () => {
    assert.match(source, /data-pq="media-pick-order"/);
    assert.match(source, /bg-pqBrand text-pqOnBrand/);
    assert.match(source, /selectionOrder \+ 1/);
    assert.doesNotMatch(
      source,
      /min-w-\[22px\].*bg-pqInner.*text-pqBrand/,
    );
  });

  it('keeps the standalone page below the app header', () => {
    assert.match(
      source,
      /standalone[\s\S]{0,400}px-\[22px\] pt-\[22px\] pb-\[28px\]/,
    );
    assert.doesNotMatch(
      source,
      /standalone[\s\S]{0,400}px-\[22px\] pt-\[8px\]/,
    );
  });

  it('deletes several files from /media with the single delete route, three at a time', () => {
    assert.match(source, /data-pq="media-select"/);
    assert.match(source, /data-pq="media-delete-selected"/);
    // The picker's `selected` is what gets added to the post; the bulk
    // selection is its own list so the two never mix.
    assert.match(source, /const \[bulkSelected, setBulkSelected\] = useState<string\[\]>\(\[\]\)/);
    assert.match(source, /i \+= 3/);
    assert.match(source, /fetch\(`\/media\/\$\{id\}`, \{ method: 'DELETE' \}\)/);
    // The confirm names the count, and failures stay selected for a retry.
    assert.match(source, /'are_you_sure_you_want_to_delete_n_media'/);
    assert.match(source, /setBulkSelected\(stillSelected\)/);
    assert.match(source, /'media_delete_partial'/);
    // A failed file already gone from the refreshed list is not kept selected.
    assert.match(source, /failed\.filter\(\(id\) => listed\.has\(id\)\)/);
    // Uploads wait for the delete, and the pager keeps its place disabled.
    assert.match(source, /disabled=\{loading \|\| bulkDeleting\}/);
    assert.match(source, /bulkDeleting && 'pointer-events-none opacity-50'/);
  });

  it("deletes the picker's selected files on a phone, as upstream does", () => {
    // the same delete, run on the files picked to add to the post
    assert.match(
      source,
      /const ids = standalone \? bulkSelected : selected\.map\(\(media\) => media\.id\);/
    );
    // failures stay picked, the deleted ones leave the selection
    assert.match(
      source,
      /setSelected\(\(prev\) => prev\.filter\(\(media\) => stillSelected\.includes\(media\.id\)\)\)/
    );
    assert.match(
      source,
      /\{mobile && selected\.length > 0 && \(\s*<button\s+type="button"\s+data-pq="media-picker-delete-selected"\s+onClick=\{deleteSelected\}/
    );
    assert.match(source, /\{t\('delete_selected', 'Delete selected'\)\}\s*<span className="tabular-nums">\(\{selected\.length\}\)<\/span>/);
  });

  it('makes the bulk selection usable from the keyboard and a screen reader', () => {
    assert.match(source, /role: 'checkbox' as const/);
    assert.match(source, /'aria-checked': picked/);
    assert.match(source, /e\.key !== ' ' && e\.key !== 'Enter'/);
    assert.equal(source.split('{...bulkTileProps(media, bulkPicked)}').length - 1, 2);
    assert.match(source, /data-pq="media-selected-count"\s+aria-live="polite"/);
    // Escape leaves selection mode, but not while it answers the confirm.
    assert.match(source, /e\.key !== 'Escape' \|\| confirmingRef\.current/);
  });
});

describe('Media lightbox stepping', () => {
  it('walks the files on screen, then turns the page, in both grids', () => {
    assert.equal(
      source.split('onNext={hasNextMedia ? stepLightbox(1) : undefined}').length - 1,
      2
    );
    assert.match(source, /setLightboxTurn\(\{ dir, from: page \}\)/);
    // A filter with nothing further, or a failed fetch, goes back to the
    // open file's page instead of leaving the grid somewhere else.
    assert.match(source, /if \(error \|\| next < 0 \|\| next > lastPage\) \{\n\s+setLightboxTurn\(null\);\n\s+changeStandalonePage\(lightboxTurn\.from\);/);
  });
});

describe('Uploader', () => {
  it('lets go of a finished batch even when its posters or hand-off throw', () => {
    assert.equal(
      uploader.match(/\} finally \{\n\s+uppy2\.removeFiles\(finished\);\n\s+\}/g)?.length,
      2,
    );
  });
});

describe('Media library search and kind', () => {
  it('asks the server for the page, the kind and the file name together', () => {
    assert.match(source, /const params = new URLSearchParams\(\{ page: String\(page \+ 1\) \}\);\n\s+if \(activeType\) params\.set\('type', activeType\);\n\s+if \(query\) params\.set\('search', query\);/);
    // One key per page, kind and search, with the previous answer kept on
    // screen while the next one loads, and the ghost only before any answer.
    assert.match(source, /useSWR\(\s*`get-media-\$\{mediaParams\}`,\s*loadMedia,\s*\{\s*keepPreviousData: true,/);
    assert.match(source, /\{isLoading && !data && \(/);
  });

  it('tells a failed request from an empty library or an empty search', () => {
    // customFetch resolves 4xx/5xx: without the check a failed request read
    // as "Nothing here yet" or "No media matches your search".
    assert.match(source, /const response = await fetch\(`\/media\?\$\{params\.toString\(\)\}`\);\n\s+if \(!response\.ok\) \{\n\s+throw new Error\('Could not load media'\);/);
    assert.match(source, /const showEmptyState =\s*!isLoading &&\s*!error &&/);
    assert.match(source, /const showLoadError = !!error && !isLoading;/);
    // The error state, in both grids, with a retry; the picker's stale rows give way.
    assert.match(source, /\{showLoadError \? \(\n\s+loadError\n\s+\) : showNoMatches \? \(/);
    assert.match(source, /\{showLoadError && loadError\}/);
    assert.match(source, /\(showLoadError \? \[\] : visibleMedia\)\.map/);
    assert.match(source, /title=\{t\('something_went_wrong', 'Something went wrong'\)\}/);
    assert.match(source, /onClick=\{\(\) => mutate\(\)\}[\s\S]{0,400}t\('try_again', 'Try again'\)/);
  });

  it('ends the search when a file is uploaded, so the new file shows', () => {
    assert.match(source, /onUploadSuccess: async \(arr\) => \{[\s\S]{0,200}clearSearch\(\);\n\s+await mutate\(\);/);
  });

  it('starts over from the first page when the kind or the search changes', () => {
    assert.equal(source.match(/setTab\(value\);\n\s+setPage\(0\);/g)?.length, 2);
    assert.match(source, /useDebouncedCallback\(\(value: string\) => \{\n\s+const next = value\.trim\(\);\n\s+if \(next === query\) return;\n\s+setQuery\(next\);\n\s+setPage\(0\);/);
  });

  it('has a search field in both grids and says when nothing matches', () => {
    assert.match(source, /placeholder=\{t\('search_media_by_name', 'Search by file name'\)\}/);
    // /media: in the toolbar (its own row on phones). Picker: at the head of
    // the sheet beside Upload, where the design's library sheet has it.
    assert.match(source, /\{mobile && searchField\('page'\)\}/);
    assert.match(source, /\{!mobile && searchField\('page'\)\}/);
    assert.match(source, /onDrop=\{dragAndDrop\}\n\s+>\n\s+\{searchField\('picker'\)\}/);
    // It waits for a bulk delete, like the tabs.
    assert.match(source, /disabled=\{bulkDeleting\}\n\s+onChange=\{\(e\) => changeSearch\(e\.target\.value\)\}/);
    assert.match(source, /t\('no_media_match_search', 'No media matches your search'\)/);
    // An empty search answer is no "Nothing here yet", and waits for the
    // answer like the empty library does.
    assert.match(source, /const showNoMatches = showEmptyState && !!query;/);
    assert.match(source, /: showNoMatches \? \(\n\s+noMatches\('page'\)/);
    assert.match(source, /\{showNoMatches && noMatches\('picker'\)\}/);
    assert.match(source, /\{showEmptyState && !showNoMatches && \(/);
  });
});

describe('Pasting a file', () => {
  it('leaves a paste the composer already took to the composer', () => {
    // With the composer open over /media, a pasted file was uploaded by the
    // editor and by this listener.
    assert.match(source, /const onPaste = \(e: ClipboardEvent\) => \{[\s\S]{0,200}if \(e\.defaultPrevented\) return;\n\s+const items = e\.clipboardData\?\.items;/);
  });
});

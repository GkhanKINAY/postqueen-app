import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
// Read, not imported: the module pulls file-type, which tsx cannot load.
const validation = readFileSync(
  fileURLToPath(new URL('./custom.upload.validation.ts', import.meta.url)),
  'utf8'
);
const uploader = readFileSync(
  fileURLToPath(
    new URL(
      '../../../../apps/frontend/src/components/media/new.uploader.tsx',
      import.meta.url
    )
  ),
  'utf8'
);
const mediaService = readFileSync(
  fileURLToPath(
    new URL('../database/prisma/media/media.service.ts', import.meta.url)
  ),
  'utf8'
);
const mediaBox = readFileSync(
  fileURLToPath(
    new URL(
      '../../../../apps/frontend/src/components/media/media.box.tsx',
      import.meta.url
    )
  ),
  'utf8'
);
const dropFiles = readFileSync(
  fileURLToPath(
    new URL(
      '../../../../apps/frontend/src/components/layout/drop.files.tsx',
      import.meta.url
    )
  ),
  'utf8'
);
const widget = readFileSync(
  fileURLToPath(new URL('../chat/ui/upload.widget.ts', import.meta.url)),
  'utf8'
);

describe('upload size limits', () => {
  it('stores an image up to 10 MB and a video up to 1 GB, as upstream does', () => {
    assert.match(validation, /export const MAX_IMAGE_UPLOAD_BYTES = 10 \* 1024 \* 1024;/);
    assert.match(
      validation,
      /if \(mimeType\.startsWith\('image\/'\)\) \{\s*return MAX_IMAGE_UPLOAD_BYTES;\s*\}\s*if \(mimeType\.startsWith\('video\/'\)\) \{\s*return MAX_UPLOAD_BYTES;\s*\}/
    );
    // the multipart pipe and the URL import both ask getMaxSize, and name
    // the limit when a file is over it
    assert.match(
      validation,
      /if \(value\.size > getMaxSize\(detected\.mime\)\) \{\s*throw new BadRequestException\(tooLargeMessage\(detected\.mime\)\);/
    );
    assert.match(validation, /'This image is too large\. Images can be up to 10 MB\.'/);
    assert.match(validation, /'This video is too large\. Videos can be up to 1 GB\.'/);
    assert.match(
      mediaService,
      /if \(file\.size > getMaxSize\(detected\.mime\)\) \{\s*throw new BadRequestException\(tooLargeMessage\(detected\.mime\)\);/
    );
  });

  it('says the image and video limits wherever the library talks about size', () => {
    assert.match(uploader, /export const useMediaSizeLimits = \(\) => \{/);
    for (const source of [mediaBox, dropFiles]) {
      assert.match(source, /useMediaSizeLimits\(\)/);
      // the lines that gave images the video's 1 GB are gone (the toast for
      // a batch over 1 GB together stays)
      assert.doesNotMatch(source, /'upload_images_or_video_or_drag'|'images_and_video_up_to_1gb'/);
    }
  });

  it('lets the browser pick 30 MB of an image it compresses, and 10 MB of any other', () => {
    assert.match(
      uploader,
      /const COMPRESSED_IMAGE_TYPES = \['image\/jpeg', 'image\/png', 'image\/webp'\];/
    );
    assert.match(
      uploader,
      /return !compressionOff && COMPRESSED_IMAGE_TYPES\.includes\(type\) \? 30 : 10;/
    );
    assert.match(uploader, /convertTypes: COMPRESSED_IMAGE_TYPES,/);
    // checked before the compressor runs, which shrinks what is let through
    assert.ok(
      uploader.indexOf('maxImageUploadMb(file.type, disableImageCompression)') <
        uploader.indexOf('uppy2.use(CompressionWrapper')
    );
    assert.match(uploader, /'image_too_large'/);
  });

  it('tells an agent the image limit from the same figure', () => {
    assert.match(widget, /getMaxSize\(mime\)/);
    assert.match(widget, /Images up to \$\{megabytes\('image\/png'\)\} MB/);
  });
});

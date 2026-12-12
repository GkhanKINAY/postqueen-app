import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

// As in the chat tool specs: tsx follows tsconfig's mapping of `file-type`
// and `mime` to their declarations, so the code the controller and the
// media service import is pointed at the packages' own entries. On a Node
// without registerHooks the spec is skipped rather than failed.
const entries: Record<string, string> = {
  'file-type': '../../../../../node_modules/file-type/source/index.js',
  mime: '../../../../../node_modules/mime/dist/src/index.js',
};
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      entries[specifier]
        ? {
            url: new URL(entries[specifier], import.meta.url).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let MediaWidgetController: any;
let MediaService: any;
before(async () => {
  if (canLoad) {
    ({ MediaWidgetController } = await import('./media.widget.controller.ts'));
    ({ MediaService } = await import(
      '@gitroom/nestjs-libraries/database/prisma/media/media.service'
    ));
  }
});

// A session's rows as the media repository selects them
const row = (fields: Record<string, unknown>) => ({
  id: 'media-1',
  name: 'clip.mp4',
  originalName: 'Clip.mp4',
  path: 'https://uploads.postqueen.test/clip.mp4',
  thumbnail: null,
  alt: null,
  status: 'ready',
  processingError: null,
  ...fields,
});

// The upload widget polls this until each file is final. An mp4 whose
// conversion failed is used as it came, which the row's `failed` did not
// say: the widget showed it as a failed upload.
describe('the upload widget status route', { skip: !canLoad }, () => {
  it('says beside each row whether the file can go on a post, as the public API does', async () => {
    const rows = [
      row({}),
      row({ id: 'media-2', status: 'failed', processingError: 'ffmpeg failed' }),
      row({
        id: 'media-3',
        name: 'clip.mov',
        path: 'https://uploads.postqueen.test/clip.mov',
        status: 'failed',
        processingError: 'The video could not be converted.',
      }),
      row({ id: 'media-4', status: 'processing' }),
      // An mp4 that is no video at all: failed, and out of the library
      row({
        id: 'media-5',
        status: 'failed',
        processingError: 'The file has no video stream',
        deletedAt: new Date('2026-12-12T10:00:00Z'),
      }),
    ];
    // The controller as Nest builds it, without the storage it uploads with,
    // and the service with the session's rows (Redis) given
    const mediaService = Object.create(MediaService.prototype);
    mediaService.getUploadSession = async (org: string, session: string) => {
      assert.deepEqual([org, session], ['org-1', 'session-1']);
      return rows;
    };
    const controller = Object.create(MediaWidgetController.prototype);
    controller._mediaService = mediaService;

    const answer = await controller.status({ id: 'org-1' }, {
      uploadSession: 'session-1',
    });

    assert.deepEqual(
      answer.map((media: any) => [media.id, media.status, media.ready]),
      [
        ['media-1', 'ready', true],
        ['media-2', 'failed', true],
        ['media-3', 'failed', false],
        ['media-4', 'processing', false],
        ['media-5', 'failed', false],
      ]
    );
    assert.match(answer[1].warning, /the original file was kept/);
    assert.equal('warning' in answer[0], false);
    // the rows otherwise as they were, with the reason beside a failed one
    const { ready, error, ...rest } = answer[2];
    assert.equal(ready, false);
    assert.equal(error, 'The video could not be converted.');
    assert.deepEqual(rest, rows[2]);
    // the unusable mp4 says why, and `deletedAt` stays on the server
    assert.equal(answer[4].error, 'The file has no video stream');
    assert.equal('warning' in answer[4], false);
    assert.equal('deletedAt' in answer[4], false);
  });
});

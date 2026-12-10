import 'reflect-metadata';
import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';

// Same loader hook as posts/create.post.spec.ts, for the upload code the
// service imports.
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let service: any;
before(async () => {
  if (canLoadService) {
    const { MediaService } = await import('./media.service.ts');
    service = Object.create(MediaService.prototype);
  }
});

const row = (name: string, status: string, processingError?: string) => ({
  id: 'media-1',
  name,
  path: `https://cdn.example/${name}`,
  status,
  processingError: processingError ?? null,
});

describe('What MCP callers see of an upload', { skip: !canLoadService }, () => {
  it('passes processing and ready through', () => {
    assert.deepEqual(service.toUploadStatus(row('a.mp4', 'processing')), {
      id: 'media-1',
      path: 'https://cdn.example/a.mp4',
      status: 'processing',
    });
    assert.deepEqual(service.toUploadStatus(row('a.png', 'ready')), {
      id: 'media-1',
      path: 'https://cdn.example/a.png',
      status: 'ready',
    });
  });

  // failProcessing keeps an mp4 the normalizer gave up on, and publishing
  // uses it as it is
  it('calls a failed mp4 ready, with a warning', () => {
    const status = service.toUploadStatus(row('a.mp4', 'failed', 'ffmpeg exited'));
    assert.equal(status.status, 'ready');
    assert.match(status.warning, /original file was kept/);
    assert.equal(status.error, undefined);
  });

  // and drops a .mov, which no platform takes
  it('keeps a failed .mov failed, with the reason', () => {
    assert.deepEqual(service.toUploadStatus(row('a.mov', 'failed', 'ffmpeg exited')), {
      id: 'media-1',
      path: 'https://cdn.example/a.mov',
      status: 'failed',
      error: 'ffmpeg exited',
    });
  });
});

// GET /public/v1/media/:id/status: the row exactly as it always was (n8n,
// the SDK and callers' scripts branch on `status`), with what MCP callers are
// told added beside it
describe('What the public API says of an upload', { skip: !canLoadService }, () => {
  const publicStatus = async (media: Record<string, unknown>) => {
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = {
      getMediaStatus: async (org: string, id: string) =>
        org === 'org-1' && id === 'media-1' ? media : null,
    };
    return instance.getPublicMediaStatus('org-1', 'media-1');
  };
  const full = (name: string, status: string, processingError?: string) => ({
    ...row(name, status, processingError),
    originalName: `original-${name}`,
    thumbnail: null,
    alt: null,
  });

  it('keeps a failed mp4 failed, and adds that it is ready, with the warning', async () => {
    const media = full('a.mp4', 'failed', 'ffmpeg exited');
    const { ready, warning, ...rest } = await publicStatus(media);
    assert.deepEqual(rest, media);
    assert.equal(ready, true);
    assert.match(warning, /original file was kept/);
  });

  it('keeps a failed .mov failed, not ready, with the reason as error too', async () => {
    const media = full('a.mov', 'failed', 'ffmpeg exited');
    const { ready, error, ...rest } = await publicStatus(media);
    assert.deepEqual(rest, media);
    assert.equal(ready, false);
    assert.equal(error, 'ffmpeg exited');
  });

  it('only adds ready to a file that is processing or ready', async () => {
    assert.deepEqual(await publicStatus(full('a.mp4', 'processing')), {
      ...full('a.mp4', 'processing'),
      ready: false,
    });
    assert.deepEqual(await publicStatus(full('a.png', 'ready')), {
      ...full('a.png', 'ready'),
      ready: true,
    });
  });

  it('answers 404 for media of another workspace, as before', async () => {
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = { getMediaStatus: async () => null };
    await assert.rejects(
      instance.getPublicMediaStatus('org-2', 'media-1'),
      (err: any) => err.getStatus() === 404
    );
  });
});

describe('Saving media settings', { skip: !canLoadService }, () => {
  const withRows = (owned: string[]) => {
    const saved: string[] = [];
    const instance = Object.create(Object.getPrototypeOf(service));
    instance._mediaRepository = {
      findOwnedMediaIds: async (_org: string, ids: string[]) =>
        ids.filter((id) => owned.includes(id)).map((id) => ({ id })),
      saveMediaInformation: async (_org: string, data: { id: string }) => {
        saved.push(data.id);
        return { id: data.id };
      },
    };
    return { instance, saved };
  };

  it('saves a library row', async () => {
    const { instance, saved } = withRows(['media-1']);
    assert.deepEqual(
      await instance.saveMediaInformation('org-1', { id: 'media-1', alt: 'A' }),
      { id: 'media-1' }
    );
    assert.deepEqual(saved, ['media-1']);
  });

  // an agent or the public API attaches by URL with an id of its own
  it('answers 404 for an id that is no library row of the organization', async () => {
    const { instance, saved } = withRows([]);
    await assert.rejects(
      instance.saveMediaInformation('org-1', { id: 'AbCdEfGhIj', alt: 'A' }),
      (err: any) => err.getStatus() === 404
    );
    assert.deepEqual(saved, []);
  });
});

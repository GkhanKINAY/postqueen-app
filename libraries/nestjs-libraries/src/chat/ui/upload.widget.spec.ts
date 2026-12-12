import assert from 'node:assert/strict';
import * as nodeModule from 'node:module';
import { before, describe, it } from 'node:test';
import { runInNewContext } from 'node:vm';

// Same loader hook as upload.from.url.tool.spec.ts: the widget reads the
// upload size limits, whose module imports `file-type`, and tsx would
// otherwise resolve that to its .d.ts. On a Node without registerHooks the
// spec is skipped rather than failed.
const canLoad = typeof nodeModule.registerHooks === 'function';
if (canLoad) {
  nodeModule.registerHooks({
    resolve: (specifier, context, next) =>
      specifier === 'file-type'
        ? {
            url: new URL(
              '../../../../../node_modules/file-type/source/index.js',
              import.meta.url
            ).href,
            shortCircuit: true,
          }
        : next(specifier, context),
  });
}

let script: string;
before(async () => {
  if (canLoad) {
    const { uploadWidgetHtml } = await import('./upload.widget.ts');
    script = uploadWidgetHtml('https://api.postqueen.test').match(
      /<script>([\s\S]*)<\/script>/
    )![1];
  }
});

// The few parts of the DOM the widget touches
class Element {
  className = '';
  textContent = '';
  title = '';
  type = '';
  style: Record<string, string> = {};
  children: Element[] = [];
  listeners: Record<string, ((event: unknown) => void)[]> = {};
  appendChild(child: Element) {
    this.children.push(child);
    return child;
  }
  replaceChild() {}
  addEventListener(name: string, listener: (event: unknown) => void) {
    (this.listeners[name] ||= []).push(listener);
  }
}

const settle = async (done: () => boolean) => {
  for (let i = 0; i < 1000 && !done(); i++) {
    await new Promise((resolve) => setImmediate(resolve));
  }
  assert.ok(done(), 'the widget never finished');
};

// The widget in a sandbox of its own, as the host runs it: one file picked,
// uploaded, and polled until /media-widget/status gives `row` for it.
const upload = async (name: string, row: Record<string, unknown>) => {
  const elements: Record<string, Element> = {
    drop: new Element(),
    files: new Element(),
    error: new Element(),
    file: new Element(),
  };
  // What the widget sent the host, and the host's listeners
  const sent: any[] = [];
  const listeners: ((event: unknown) => void)[] = [];
  const fromHost = (data: Record<string, unknown>) =>
    listeners.forEach((listener) =>
      listener({ source: parent, data: { jsonrpc: '2.0', ...data } })
    );
  const parent = {
    // Copied, as postMessage copies it to the host
    postMessage: (message: any) => {
      sent.push(JSON.parse(JSON.stringify(message)));
      if (message.id !== undefined) {
        setImmediate(() =>
          fromHost({
            id: message.id,
            result:
              message.method === 'tools/call'
                ? { structuredContent: { ticket: 'ticket-1' } }
                : {},
          })
        );
      }
    },
  };
  const path = `https://uploads.postqueen.test/${name}`;
  runInNewContext(script, {
    window: {
      parent,
      addEventListener: (type: string, listener: (event: unknown) => void) =>
        type === 'message' && listeners.push(listener),
    },
    document: {
      body: { offsetHeight: 200 },
      getElementById: (id: string) => elements[id],
      createElement: () => new Element(),
      addEventListener: () => undefined,
    },
    navigator: {},
    FormData: class {
      append() {}
    },
    setTimeout: (callback: () => void) => setImmediate(callback),
    fetch: async (url: string) => ({
      ok: true,
      status: 200,
      json: async () =>
        url.includes('/media-widget/upload')
          ? { id: 'media-1', name, path, status: 'processing' }
          : [{ id: 'media-1', name, path, ...row }],
    }),
  });

  await settle(() => sent.some((m) => m.method === 'ui/initialize'));
  fromHost({
    method: 'ui/notifications/tool-result',
    params: { structuredContent: { sessionId: 'session-1' } },
  });
  elements.file.listeners.change[0]({
    target: { files: [{ name, type: 'video/mp4' }], value: '' },
  });
  const tile = () => elements.files.children[0];
  await settle(() => /\b(ok|bad)\b/.test(tile()?.className || ''));
  if (tile().className === 'tile ok') {
    await settle(() => sent.some((m) => m.method === 'ui/message'));
  }
  const [, , note] = tile().children;
  return {
    tile: tile().className,
    note: note.textContent,
    context: sent.find((m) => m.method === 'ui/update-model-context')?.params,
    message: sent.find((m) => m.method === 'ui/message')?.params,
  };
};

// uploadWidgetStatusTool, mediaStatusTool and the app's uploader all take an
// mp4 whose conversion failed as usable: the original is kept and published.
// The widget showed it as a failed upload and left it out of what it told
// the model.
describe('the upload widget', { skip: !canLoad }, () => {
  it('reports an mp4 whose conversion failed as uploaded, kept as it came', async () => {
    const warning =
      'Converting it for the platforms failed, the original file was kept and will be used for publishing';
    const { tile, note, context, message } = await upload('clip.mp4', {
      status: 'failed',
      processingError: 'ffmpeg exited with code 1',
      ready: true,
      warning,
    });
    const path = 'https://uploads.postqueen.test/clip.mp4';

    assert.equal(tile, 'tile ok');
    assert.equal(note, 'The video could not be optimized and was kept as it came.');
    assert.deepEqual(context.structuredContent.media, [
      { id: 'media-1', path, name: 'clip.mp4', warning },
    ]);
    assert.equal(
      message.content[0].text,
      `Schedule clip.mp4 (id: media-1, path: ${path}) to:`
    );
  });

  it('still fails a file the status answer says is not ready', async () => {
    const { tile, note, message } = await upload('clip.mov', {
      status: 'failed',
      processingError: 'The video could not be converted.',
      ready: false,
    });
    assert.equal(tile, 'tile bad');
    assert.equal(note, 'The video could not be converted.');
    assert.equal(message, undefined);
  });

  it('reports a converted file with no note', async () => {
    const { tile, note, context } = await upload('clip.mp4', {
      status: 'ready',
      ready: true,
    });
    assert.equal(tile, 'tile ok');
    assert.equal(note, '');
    assert.equal(context.structuredContent.media[0].warning, undefined);
  });
});

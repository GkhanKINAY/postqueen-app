import 'reflect-metadata';
import assert from 'node:assert/strict';
import { mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, afterEach, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { zodResponseFormat } from 'openai/helpers/zod';

// Same loader hook as oauth.hubspot.spec.ts: the generator's upload helpers
// import `file-type`, which tsx would otherwise resolve to its .d.ts.
const canLoadService = typeof nodeModule.registerHooks === 'function';
if (canLoadService) {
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

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const slides = read('./images.slides.ts');
const videoModule = read('../video.module.ts');
const videoInterface = read('../video.interface.ts');
const mediaService = read('../../database/prisma/media/media.service.ts');
const mediaController = read('../../../../../apps/backend/src/api/routes/media.controller.ts');
const uppy = read('../../../../react-shared-libraries/src/helpers/uppy.upload.ts');
const variables = read('../../../../react-shared-libraries/src/helpers/variable.context.tsx');
const uploader = read('../../../../../apps/frontend/src/components/media/new.uploader.tsx');
const packageJson = read('../../../../../package.json');
const envExample = read('../../../../../.env.example');
const dockerfile = read('../../../../../Dockerfile.dev');

describe('Image Text Slides without Transloadit', () => {
  it('assembles the video with the ffmpeg on the image and hands back a local file', () => {
    assert.doesNotMatch(slides, /transloadit/i);
    assert.match(slides, /private _ffmpeg: FfmpegService/);
    assert.match(slides, /ffmpegInstalled\(\),\n\}\)/);
    assert.match(slides, /fsp\.mkdir\(uploadTempDir\(\), \{ recursive: true \}\)/);
    assert.match(slides, /this\._ffmpeg\.assembleSlides\(\{/);
    assert.match(slides, /return \{ localPath: outputPath \};/);
    // Inputs are files in the job's own directory, never URLs handed to a service.
    assert.match(slides, /downloadToFile\(url, imagePath, MAX_SLIDE_IMAGE_BYTES\)/);
    assert.match(slides, /fsp\.writeFile\(audioPath, buffer\)/);
    // The narration was uploaded to storage only for Transloadit to fetch it.
    assert.doesNotMatch(slides, /UploadFactory|this\.storage|uploadSimple|uploadFile/);
    assert.match(videoInterface, /export type VideoOutput = URL \| \{ localPath: string \};/);
    assert.match(videoModule, /providers: \[FfmpegService, ImagesSlides, Seedance, VideoManager\]/);
  });

  it('brings a rendered file or a downloaded URL to the rules, then into storage, and drops the directory', () => {
    assert.match(mediaService, /if \(typeof produced === 'string'\) \{\n\s+sourcePath = join\(dir, 'source\.mp4'\);\n\s+await downloadToFile\(produced, sourcePath\);/);
    assert.match(mediaService, /const result = await this\.normalizeLocalFile\(dir, sourcePath, extname\(sourcePath\)\);/);
    // Size read before the upload: local storage renames the file away.
    assert.match(mediaService, /const rendered = spooledFile\(result\.outputPath, 'video\/mp4', 'video\.mp4'\);\n\s+const uploaded = await this\.storage\.uploadFile\(rendered\);/);
    assert.match(mediaService, /rendered\.size,\n\s+thumbnail\n/);
    assert.doesNotMatch(mediaService, /statSync\(produced/);
    // A file dropped straight into the spool directory gets its own directory; the spool itself is never removed.
    assert.match(mediaService, /dirname\(produced\.localPath\) === uploadTempDir\(\)\n\s+\? await fsp\.mkdtemp/);
  });

  it('leaves no Transloadit behind: packages, env, route, uploader, layouts', () => {
    assert.doesNotMatch(packageJson, /transloadit/);
    // Only the slides generator used the SRT writer.
    assert.doesNotMatch(packageJson, /"subtitle":/);
    assert.doesNotMatch(envExample, /TRANSLOADIT/);
    assert.match(envExample, /#FFMPEG_PATH="ffmpeg"/);
    assert.doesNotMatch(mediaController, /save-media/);
    assert.doesNotMatch(uppy, /transloadit/i);
    assert.doesNotMatch(variables, /transloadit/);
    assert.doesNotMatch(uploader, /transloadit/);
    assert.match(uploader, /const uploadStrategy = uploadViaServer \? 'local' : storageProvider;/);
  });

  it('puts ffmpeg and a subtitle font on the image', () => {
    assert.match(dockerfile, /^\s+ffmpeg \\$/m);
    assert.match(dockerfile, /^\s+fonts-dejavu-core \\$/m);
  });
});

describe('Image Text Slides: how many slides a video gets', { skip: !canLoadService }, () => {
  let ImagesSlides: any;
  let SlidesPrompt: any;
  const realFetch = globalThis.fetch;
  const realTmp = process.env.UPLOAD_TMP_DIR;
  let spool: string;
  before(async () => {
    ({ ImagesSlides } = await import('./images.slides.ts'));
    ({ SlidesPrompt } = await import('../../openai/openai.service.ts'));
    spool = mkdtempSync(join(tmpdir(), 'pq-slides-spec-'));
    process.env.UPLOAD_TMP_DIR = spool;
  });
  after(() => {
    rmSync(spool, { recursive: true, force: true });
    if (realTmp === undefined) {
      delete process.env.UPLOAD_TMP_DIR;
    } else {
      process.env.UPLOAD_TMP_DIR = realTmp;
    }
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  // The slides the model answers with, and how many images the job asked
  // for before the first refused one stopped it.
  const run = async (answer: { imagePrompt: string; voiceText: string }[]) => {
    let images = 0;
    globalThis.fetch = (async () => {
      throw new Error('stop');
    }) as any;
    const slides = new ImagesSlides(
      { generateSlidesFromText: async () => answer } as any,
      {
        generateImageFromText: async () => {
          images++;
          throw new Error('stop');
        },
      } as any,
      {} as any
    );
    const result = slides.process('vertical', {
      prompt: 'Three facts about tides',
      voice: 'voice-1',
    });
    return { result, images: () => images };
  };
  const slide = (n: number) => ({
    imagePrompt: `picture ${n}`,
    voiceText: `line ${n}`,
  });

  it('asks the model for three to five slides', () => {
    const schema: any = zodResponseFormat(SlidesPrompt, 'slides').json_schema
      .schema;
    assert.equal(schema.properties.slides.minItems, 3);
    assert.equal(schema.properties.slides.maxItems, 5);
  });

  it('fails with a clear error when the model answers with no slides', async () => {
    const { result, images } = await run([]);
    await assert.rejects(result, /No slides could be generated from the prompt/);
    assert.equal(images(), 0);
    // Nothing was started: no job directory was made.
    assert.deepEqual(readdirSync(spool), []);
  });

  it('makes five slides at most, whatever the model answers', async () => {
    const { result, images } = await run(
      Array.from({ length: 8 }, (_, n) => slide(n))
    );
    await assert.rejects(result, /stop/);
    assert.equal(images(), 5);
    // The failed job's directory is gone.
    assert.deepEqual(readdirSync(spool), []);
  });
});

// The price is flat, so what the person and the model send is bounded before
// anything is paid for, and the voice id the request path carries is an id.
describe('Image Text Slides: what it sends on', { skip: !canLoadService }, () => {
  let ImagesSlides: any;
  let slideNarration: (text: string) => string;
  const realFetch = globalThis.fetch;
  const realTmp = process.env.UPLOAD_TMP_DIR;
  let spool: string;
  before(async () => {
    ({ ImagesSlides, slideNarration } = await import('./images.slides.ts'));
    spool = mkdtempSync(join(tmpdir(), 'pq-slides-spec-'));
    process.env.UPLOAD_TMP_DIR = spool;
  });
  after(() => {
    rmSync(spool, { recursive: true, force: true });
    if (realTmp === undefined) {
      delete process.env.UPLOAD_TMP_DIR;
    } else {
      process.env.UPLOAD_TMP_DIR = realTmp;
    }
  });
  afterEach(() => {
    globalThis.fetch = realFetch;
  });

  const errorsFor = async (params: Record<string, unknown>) => {
    const { plainToInstance } = await import('class-transformer');
    const { validate } = await import('class-validator');
    const slides = new ImagesSlides({} as any, {} as any, {} as any);
    return (await validate(plainToInstance(slides.dto, params) as object)).map(
      (e) => e.property
    );
  };

  it('takes a prompt of up to 5,000 characters', async () => {
    assert.deepEqual(await errorsFor({ voice: 'abc123', prompt: 'a'.repeat(5000) }), []);
    assert.deepEqual(
      await errorsFor({ voice: 'abc123', prompt: 'a'.repeat(5001) }),
      ['prompt']
    );
  });

  it('takes only a voice id made of letters and digits', async () => {
    assert.deepEqual(
      await errorsFor({ voice: '21m00Tcm4TlvDq8ikWAM', prompt: 'Tides' }),
      []
    );
    assert.deepEqual(
      await errorsFor({ voice: '../v1/user', prompt: 'Tides' }),
      ['voice']
    );
  });

  it('cuts a long narration at the last word inside 600 characters', () => {
    assert.equal(slideNarration('Short line.'), 'Short line.');
    const long = 'word '.repeat(200);
    const cut = slideNarration(long);
    assert.ok(cut.length <= 600);
    assert.ok(cut.endsWith('word'));
  });

  it('asks the model for the organization and ElevenLabs for the capped text', async () => {
    const asked: unknown[][] = [];
    const sent: { url: string; text: string }[] = [];
    globalThis.fetch = (async (url: string, init: any) => {
      sent.push({ url: String(url), text: JSON.parse(init.body).text });
      throw new Error('stop');
    }) as any;
    const slides = new ImagesSlides(
      {
        generateSlidesFromText: async (...args: unknown[]) => {
          asked.push(args);
          return [{ imagePrompt: 'tide', voiceText: 'word '.repeat(200) }];
        },
      } as any,
      {
        generateImageFromText: async () => new Promise(() => undefined),
      } as any,
      {} as any
    );
    await assert.rejects(
      slides.process(
        'vertical',
        { prompt: 'Tides', voice: 'abc123' },
        'legacy',
        'org-1'
      ),
      /stop/
    );
    assert.deepEqual(asked, [['Tides', 'org-1']]);
    assert.equal(
      sent[0].url,
      'https://api.elevenlabs.io/v1/text-to-speech/abc123?output_format=mp3_44100_128'
    );
    assert.ok(sent[0].text.length <= 600);
  });
});

import {
  BadRequestException,
  HttpException,
  Injectable,
  Logger,
} from '@nestjs/common';
import { MediaRepository } from '@gitroom/nestjs-libraries/database/prisma/media/media.repository';
import {
  ImageOrientation,
  OpenaiService,
} from '@gitroom/nestjs-libraries/openai/openai.service';
import { generationError } from '@gitroom/nestjs-libraries/openai/generation.error';
import { OpsAlertService } from '@gitroom/nestjs-libraries/track/ops.alert.service';
import { Organization } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { SaveMediaInformationDto } from '@gitroom/nestjs-libraries/dtos/media/save.media.information.dto';
import type { MediaListType } from '@gitroom/nestjs-libraries/dtos/media/get.media.dto';
import { VideoManager } from '@gitroom/nestjs-libraries/videos/video.manager';
import { VideoDto } from '@gitroom/nestjs-libraries/dtos/videos/video.dto';
import { UploadFactory } from '@gitroom/nestjs-libraries/upload/upload.factory';
import {
  detectUploadType,
  DownloadTooLargeError,
  downloadToFile,
  MAX_UPLOAD_BYTES,
  SIMPLE_UPLOAD_VIDEO,
  spooledFile,
  uploadTempDir,
  URL_FETCH_FAILED,
} from '@gitroom/nestjs-libraries/upload/uploaded.file';
import {
  getMaxSize,
  tooLargeMessage,
  UPLOAD_ALLOWED_MIME,
} from '@gitroom/nestjs-libraries/upload/custom.upload.validation';
import {
  decideAction,
  FfmpegError,
  FfmpegService,
  NormalizeAction,
  VIDEO_RULES,
} from '@gitroom/nestjs-libraries/media/ffmpeg.service';
import { createWriteStream, promises as fsp } from 'fs';
import { pipeline } from 'stream/promises';
import { dirname, extname, join } from 'path';
import { TemporalService } from 'nestjs-temporal-core';
import { TypedSearchAttributes } from '@temporalio/common';
import { organizationId } from '@gitroom/nestjs-libraries/temporal/temporal.search.attribute';
import { makeId } from '@gitroom/nestjs-libraries/services/make.is';
import {
  effectiveIsTrailing,
  CreditPricing,
  imageCreditCost,
  ImageQuality,
  toCredits,
} from '@gitroom/nestjs-libraries/database/prisma/subscriptions/pricing';
import { CreditsService } from '@gitroom/nestjs-libraries/database/prisma/credits/credits.service';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { isTrialFeatureLocksEnabled } from '@gitroom/helpers/utils/trial.feature.locks';
import { createHash, randomBytes } from 'crypto';
import { ioRedis } from '@gitroom/nestjs-libraries/redis/redis.service';
import { timer } from '@gitroom/helpers/utils/timer';

/**
 * Whether this video type is held back because the organization is still on
 * trial. Only with TRIAL_FEATURE_LOCKS on: off (the default), every video is
 * open during the trial and spends its credits.
 *
 * `effectiveIsTrailing` answers that, billing included: on an install with no
 * Stripe keys there is no trial to finish, and the first week of every account
 * used to be told to "finish your trial" and sent to a billing page that cannot
 * take money. It also derives the flag from the registration date the way the
 * auth middleware does for the app, because the public API, MCP and the
 * orchestrator's video activity hand in the stored row, and a founding member
 * past its seven days can still carry the flag there.
 *
 * `integration.service.ts`'s `assertConnectAllowed` is the same rule; this is
 * that guard applied to video generation.
 */
const isTrialLocked = (
  video: { trial?: boolean },
  org: {
    isTrailing?: boolean;
    createdAt?: Date | string;
    subscription?: { isLifetime?: boolean | null } | null;
  }
) => !video.trial && isTrialFeatureLocksEnabled() && effectiveIsTrailing(org);

/**
 * Uploaded videos are normalized in the background (h264 / yuv420p / aac,
 * 1080p at most, upright, fast start, a poster) so every platform takes the
 * file as it is. Images are left alone: the browser already sizes them.
 */
const PROCESSABLE_EXTENSIONS = new Set(['.mp4', '.mov']);
/** Of those, what a platform can be handed unconverted when no normalizer is there. */
const USABLE_AS_IS = new Set(['.mp4']);
const PROCESS_MEDIA_WORKFLOW = 'processMediaWorkflow';
const NO_PROCESSOR = 'No media processor is available to convert this file';
/** How much scratch space a normalize needs beside the source: the output and the poster. */
const SCRATCH_FACTOR = 2.5;
const SCRATCH_FLOOR_BYTES = 100 * 1024 * 1024;
/**
 * How long a video request's Idempotency-Key names the job it started: well
 * inside the time the workflow runner keeps a finished job, so a key always
 * finds its job's result while it holds.
 */
const VIDEO_IDEMPOTENCY_SECONDS = 12 * 60 * 60;
/** How long a key's claim waits for the job the claiming request starts. */
const VIDEO_CLAIM_START_MS = 60 * 1000;

/** A file the normalizer cannot make anything of; retrying would not change that. */
export class MediaProcessingError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'MediaProcessingError';
  }
}

/**
 * A file that is no video at all: ffprobe refused it (a truncated mp4, "moov
 * atom not found") or found no picture in it (an audio-only mp4). Unlike a
 * conversion that failed, the file could not be published as it is either,
 * so an mp4 of this kind is taken out of the library (see `failProcessing`).
 * `stderrTail` is ffprobe's, for the reason the uploader shows.
 */
export class UnreadableMediaError extends MediaProcessingError {
  constructor(message: string, public readonly stderrTail = '') {
    super(message);
    this.name = 'UnreadableMediaError';
  }
}

/**
 * Why the normalizer gave up on a file, as the uploader shows it: the error,
 * then the last lines of ffmpeg's stderr, which say what was wrong with the
 * file. The scratch paths in them are nobody's business.
 */
export const processingFailureReason = (
  err: Error & { stderrTail?: string }
) => {
  const tail = err.stderrTail
    ? err.stderrTail
        .trim()
        .split('\n')
        .slice(-3)
        .map((line) => line.replace(/\/[^\s:]+\//g, ''))
        .join('\n')
    : '';
  return tail ? `${err.message}\n${tail}` : err.message;
};

/**
 * A generated file that was made and paid for but never reached the library
 * (storage or the database failed); its charge went back. The message is the
 * failure's own, for the logs, and the failure is its cause.
 */
export class LibrarySaveError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'LibrarySaveError';
  }
}

@Injectable()
export class MediaService {
  private storage = UploadFactory.createStorage();
  private readonly logger = new Logger(MediaService.name);

  constructor(
    private _mediaRepository: MediaRepository,
    private _openAi: OpenaiService,
    private _videoManager: VideoManager,
    private _temporalService: TemporalService,
    private _ffmpeg: FfmpegService,
    private _creditsService: CreditsService,
    private _opsAlertService: OpsAlertService
  ) {}

  async deleteMedia(org: string, id: string) {
    return this._mediaRepository.deleteMedia(org, id);
  }

  findOwnedMediaIds(org: string, ids: string[]) {
    return this._mediaRepository.findOwnedMediaIds(org, ids);
  }

  findOwnedMediaByPaths(org: string, paths: string[]) {
    return this._mediaRepository.findOwnedMediaByPaths(org, paths);
  }

  findAiGeneratedMediaIds(org: string, ids: string[]) {
    return ids.length
      ? this._mediaRepository.findAiGeneratedMediaIds(org, ids)
      : Promise.resolve([]);
  }

  getMediaById(id: string) {
    return this._mediaRepository.getMediaById(id);
  }

  getMediaByIds(ids: string[]) {
    return ids.length ? this._mediaRepository.getMediaByIds(ids) : Promise.resolve([]);
  }

  /**
   * One AI image, paid for from the credits balance by its quality and shape.
   * The charge comes first and is handed back if the generation fails.
   * `key` is the charge's, for a caller with more to do after the image that
   * could still fail. The model is told the quality whenever it is charged
   * for, so what it makes is what was paid for; with billing off it chooses,
   * as it always did.
   */
  async generateImage(
    prompt: string,
    org: Organization,
    generatePromptFirst?: boolean,
    orientation?: ImageOrientation,
    quality?: ImageQuality,
    key = `image:${makeId(20)}`
  ) {
    try {
      const creditPricing = await this._creditsService.creditPricing(org.id);
      return await this._creditsService.withCredits(
        org.id,
        {
          key,
          amount: imageCreditCost(creditPricing, quality, orientation),
          action: 'image',
          meta: { quality: quality || 'medium', orientation: orientation || 'square' },
        },
        async () => {
          if (generatePromptFirst) {
            prompt = await this._openAi.generatePromptForPicture(
              prompt,
              org.id
            );
          }
          return this._openAi.generateImage(
            prompt,
            orientation,
            quality || (isBillingEnabled() ? 'medium' : undefined),
            undefined,
            org.id
          );
        }
      );
    } catch (err) {
      this._opsAlertService.alertAiVendorOutage(err);
      throw generationError(err);
    }
  }

  /**
   * One AI image from a brief, expanded into a full render prompt first, then
   * hosted and saved to the media library: the path the AI Image modal, the
   * composer's rail and the agent's tool share. Returns the media row.
   */
  async generateImageToLibrary(
    org: Organization,
    brief: string,
    orientation?: ImageOrientation,
    quality?: ImageQuality
  ) {
    const key = `image:${makeId(20)}`;
    const image = await this.generateImage(
      brief,
      org,
      true,
      orientation,
      quality,
      key
    );
    try {
      const file = await this.storage.uploadSimple(
        'data:image/png;base64,' + image
      );
      // Stored as the model's bytes, so their count is the file's size.
      return await this.saveGeneratedFile(
        org.id,
        file.split('/').pop()!,
        file,
        Buffer.byteLength(image, 'base64')
      );
    } catch (err) {
      // Made and paid for, but it never reached the library: the charge
      // goes back. Typed, so the agent's tool can tell it from a refusal by
      // the AI vendor.
      await this._creditsService.refund(org.id, key);
      throw new LibrarySaveError(err);
    }
  }

  /**
   * A remote image or video into the library: the public API's
   * /upload-from-url and the agent's uploadFromUrlTool. Both used to read the
   * whole body into memory before looking at it. Now it is streamed to a
   * spooled file under the upload cap, and from there it goes the way a
   * multipart upload goes: the type sniffed from the bytes, the allow-list,
   * storage, and the normalizer for a video. Rejections are
   * BadRequestException with the messages the routes answered before.
   */
  async uploadFromUrl(org: string, url: string) {
    await fsp.mkdir(uploadTempDir(), { recursive: true });
    const dir = await fsp.mkdtemp(join(uploadTempDir(), 'url-'));
    const path = join(dir, 'download');
    try {
      try {
        await downloadToFile(url, path, MAX_UPLOAD_BYTES, { allowHttp: true });
      } catch (err) {
        // Network-level failures (DNS, connection refused, SSRF block, ...)
        // reject rather than answer; keep the real reason reachable for
        // callers that want to surface it
        throw new BadRequestException(
          err instanceof DownloadTooLargeError
            ? 'File is too large.'
            : URL_FETCH_FAILED,
          { cause: err }
        );
      }

      const file = spooledFile(path, '', 'upload');
      const detected = await detectUploadType(file);
      if (!detected || !UPLOAD_ALLOWED_MIME.has(detected.mime)) {
        throw new BadRequestException('Unsupported file type.');
      }
      if (file.size > getMaxSize(detected.mime)) {
        throw new BadRequestException(tooLargeMessage(detected.mime));
      }

      const stored = await this.storage.uploadFile({
        ...file,
        mimetype: detected.mime,
        originalname: `upload.${detected.ext}`,
      });
      return await this.saveUploadedFile(
        org,
        stored.originalname,
        stored.path,
        undefined,
        file.size
      );
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  saveFile(
    org: string,
    fileName: string,
    filePath: string,
    originalName?: string,
    fileSize?: number,
    thumbnail?: string
  ) {
    return this._mediaRepository.saveFile(
      org,
      fileName,
      filePath,
      originalName,
      fileSize,
      thumbnail
    );
  }

  /**
   * A file one of our generators made (an AI image, an AI video, the
   * generator's pictures), saved like any other and marked as made with AI,
   * so a post it goes on can carry the platform's "Made with AI" label.
   */
  saveGeneratedFile(
    org: string,
    fileName: string,
    filePath: string,
    fileSize?: number,
    thumbnail?: string
  ) {
    return this._mediaRepository.saveFile(
      org,
      fileName,
      filePath,
      undefined,
      fileSize,
      thumbnail,
      true
    );
  }

  /**
   * A file a generator left at an address of its own (a third party's video),
   * copied into storage and saved as made with AI. A video goes to the
   * normalizer, as an upload does.
   */
  async saveGeneratedFromUrl(org: string, url: string) {
    const file = await this.storage.uploadSimple(url, SIMPLE_UPLOAD_VIDEO);
    return this.saveUploadedFile(
      org,
      file.split('/').pop()!,
      file,
      undefined,
      undefined,
      true
    );
  }

  /**
   * The row for a file that has just landed in storage. A video is handed to
   * the normalizer and comes back as `processing`; the uploader then waits
   * on `getMediaStatus` until the row is `ready` (or `failed`). Anything
   * else is ready at once, the way `saveFile` always was. `aiGenerated` marks
   * a file a generator made, as `saveGeneratedFile` does.
   */
  async saveUploadedFile(
    org: string,
    fileName: string,
    filePath: string,
    originalName?: string,
    fileSize?: number,
    aiGenerated = false
  ) {
    const media = await this._mediaRepository.saveFile(
      org,
      fileName,
      filePath,
      originalName,
      fileSize,
      undefined,
      aiGenerated
    );
    const ext = extname(fileName || '').toLowerCase();
    if (!PROCESSABLE_EXTENSIONS.has(ext)) {
      return media;
    }

    const client = this._temporalService.client.getRawClient();
    if (!client) {
      return this.releaseUnprocessed(org, media, ext);
    }
    await this._mediaRepository.startProcessing(org, media.id);
    try {
      await client.workflow.start(PROCESS_MEDIA_WORKFLOW, {
        workflowId: `media_${media.id}`,
        taskQueue: 'main',
        args: [{ mediaId: media.id }],
        typedSearchAttributes: new TypedSearchAttributes([
          {
            key: organizationId,
            value: org,
          },
        ]),
      });
    } catch (err) {
      this.logger.error(`Could not start ${PROCESS_MEDIA_WORKFLOW} for media ${media.id}`, err);
      return this.releaseUnprocessed(org, media, ext);
    }
    return { ...media, status: 'processing' };
  }

  /**
   * No workflow could be started: an mp4 is offered as it came, a .mov is of
   * no use to any platform and is dropped with the reason on its row.
   */
  private async releaseUnprocessed(
    org: string,
    media: Awaited<ReturnType<MediaService['saveFile']>>,
    ext: string
  ) {
    if (USABLE_AS_IS.has(ext)) {
      this.logger.warn(`Media ${media.id} is offered without normalizing: ${NO_PROCESSOR}`);
      return this._mediaRepository.finishProcessing(org, media.id, {});
    }
    return this.failProcessing(media.id, NO_PROCESSOR);
  }

  // Upload widget (MCP Apps): the session id is what the model sees and polls,
  // the ticket is the credential the widget uploads with. It is handed to the
  // widget only, so it doesn't end up in the conversation - except through
  // uploadLinkTool, which gives one to an agent that uploads with curl
  async createUploadSession(org: string) {
    const sessionId = randomBytes(16).toString('hex');
    await ioRedis.set(`uploadSession:${sessionId}`, org, 'EX', 3600);
    return sessionId;
  }

  private async checkUploadSession(org: string, sessionId: string) {
    if ((await ioRedis.get(`uploadSession:${sessionId}`)) !== org) {
      throw new HttpException('Upload session not found or expired', 404);
    }
  }

  async createUploadTicket(org: string, sessionId: string) {
    await this.checkUploadSession(org, sessionId);
    const ticket = randomBytes(32).toString('hex');
    await ioRedis.set(
      `uploadTicket:${ticket}`,
      JSON.stringify({ org, sessionId }),
      'EX',
      600
    );
    return ticket;
  }

  // A ticket never outlives its session: the upload is spooled to disk and
  // stored right after this check, so an expired session has to be refused here
  async getUploadTicket(ticket: string) {
    const found = JSON.parse(
      (await ioRedis.get(`uploadTicket:${ticket}`)) || 'null'
    ) as { org: string; sessionId: string } | null;
    if (
      !found ||
      (await ioRedis.get(`uploadSession:${found.sessionId}`)) !== found.org
    ) {
      return null;
    }
    return found;
  }

  async saveUploadSessionFile(
    org: string,
    sessionId: string,
    fileName: string,
    filePath: string,
    originalName?: string,
    fileSize?: number
  ) {
    await this.checkUploadSession(org, sessionId);
    const media = await this.saveUploadedFile(
      org,
      fileName,
      filePath,
      originalName,
      fileSize
    );
    // a list, so parallel uploads of the same session can't overwrite each other
    await ioRedis.rpush(`uploadSessionMedia:${sessionId}`, media.id);
    await ioRedis.expire(`uploadSessionMedia:${sessionId}`, 3600);
    return media;
  }

  async getUploadSession(org: string, sessionId: string) {
    await this.checkUploadSession(org, sessionId);
    const list = await ioRedis.lrange(`uploadSessionMedia:${sessionId}`, 0, -1);
    return (
      await Promise.all(
        list.map((id) => this._mediaRepository.getMediaStatus(org, id))
      )
    ).filter((f) => f);
  }

  async getMediaStatus(org: string, id: string) {
    const media = await this._mediaRepository.getMediaStatus(org, id);
    if (!media) {
      throw new HttpException('Media not found', 404);
    }
    return media;
  }

  /**
   * What MCP callers see. A failed conversion of a file the platforms take
   * as it is (an mp4) is not a failed upload: the original stays in place
   * and is what gets published. Anything else that failed was taken out
   * of the library, an mp4 that is no readable video included
   * (`failProcessing`), and its row says so in `deletedAt`.
   */
  toUploadStatus(media: {
    id: string;
    name: string;
    path: string;
    status: string;
    processingError?: string | null;
    deletedAt?: Date | null;
  }) {
    if (media.status !== 'failed') {
      return { id: media.id, path: media.path, status: media.status };
    }

    return USABLE_AS_IS.has(extname(media.name).toLowerCase()) &&
      !media.deletedAt
      ? {
          id: media.id,
          path: media.path,
          status: 'ready',
          warning:
            'Converting it for the platforms failed, the original file was kept and will be used for publishing',
        }
      : {
          id: media.id,
          path: media.path,
          status: 'failed',
          error:
            media.processingError ||
            'Processing failed and the original file cannot be used',
        };
  }

  async getMediaUploadStatus(org: string, id: string) {
    return this.toUploadStatus(await this.getMediaStatus(org, id));
  }

  /**
   * A status row as the public API and the upload widget answer it: the row
   * exactly as it always was (n8n flows, the SDK and callers' scripts branch
   * on `status`), with what MCP callers are told added beside it. `ready`
   * says whether the file can go on a post now: an mp4 whose conversion
   * failed keeps `status: "failed"` but is ready, with the warning, since the
   * original is kept and published. `deletedAt` is read for that and is not
   * part of the row it answers.
   */
  withUploadStatus(
    row: Awaited<ReturnType<MediaRepository['getMediaStatus']>> & {}
  ) {
    const { deletedAt, ...media } = row;
    const upload = this.toUploadStatus(row);
    return {
      ...media,
      ready: upload.status === 'ready',
      ...('warning' in upload ? { warning: upload.warning } : {}),
      ...('error' in upload ? { error: upload.error } : {}),
    };
  }

  async getPublicMediaStatus(org: string, id: string) {
    return this.withUploadStatus(await this.getMediaStatus(org, id));
  }

  /** The upload widget's files, each answered as `withUploadStatus` does. */
  async getUploadSessionStatus(org: string, sessionId: string) {
    return (await this.getUploadSession(org, sessionId)).map((row) =>
      this.withUploadStatus(row)
    );
  }

  /**
   * The body of the `normalizeMedia` activity. Reads the upload back out of
   * storage, brings it to the rules, cuts a poster, and writes the result on
   * the row. Idempotent: a row that is no longer `processing` was finished by
   * an earlier attempt and is returned as it is. A re-encoded file gets a new
   * key (the uploads route serves objects as immutable, so nothing is ever
   * overwritten in place) and the original is removed afterwards.
   */
  async normalizeMedia(mediaId: string, onProgress?: (stage: string) => void) {
    const media = await this._mediaRepository.getMediaById(mediaId);
    if (!media) {
      throw new MediaProcessingError(`Media ${mediaId} does not exist`);
    }
    if (media.status !== 'processing') {
      return media;
    }
    const org = media.organizationId;
    const ext = extname(media.name).toLowerCase();
    await this.sweepScratch(mediaId);
    await fsp.mkdir(uploadTempDir(), { recursive: true });
    const dir = await fsp.mkdtemp(join(uploadTempDir(), `pq-media-${mediaId}-`));
    try {
      const sourcePath = join(dir, `source${ext}`);
      onProgress?.('download');
      await pipeline(await this.storage.readFile(media.path), createWriteStream(sourcePath));
      const sourceSize = (await fsp.stat(sourcePath)).size;
      await this.assertScratchSpace(dir, sourceSize);

      const result = await this.normalizeLocalFile(dir, sourcePath, ext, onProgress).catch(
        (err) => {
          // The verdict is on the copy read here. One of another size than the
          // file the row was saved with is a read that went wrong, not a file
          // that is no video: an ordinary error, so the activity reads it
          // again and, should that fail too, the row is failed and an mp4 kept
          // as any failed conversion is.
          if (
            err instanceof UnreadableMediaError &&
            media.fileSize &&
            sourceSize !== media.fileSize
          ) {
            throw new Error(
              `The file read back from storage was ${sourceSize} bytes, not the ${media.fileSize} it was saved with`
            );
          }
          throw err;
        }
      );
      onProgress?.('upload');
      const thumbnail = await this.uploadPoster(result.posterPath);
      if (result.action === 'none') {
        this.logger.log(`Media ${mediaId}: action=none, poster only`);
        // The file stays as it came, so its size is the one just read: a
        // video imported or generated from an address was saved without one.
        return this._mediaRepository.finishProcessing(org, mediaId, {
          thumbnail,
          fileSize: sourceSize,
        });
      }

      const rendered = spooledFile(result.outputPath, 'video/mp4', 'video.mp4');
      const uploaded = await this.storage.uploadFile(rendered);
      // The MCP tool, the CLI and the public API may have handed out the
      // original's path already; createPost matches a post made from it later
      // by uploadedPath.
      const row = await this._mediaRepository.finishProcessing(org, mediaId, {
        name: uploaded.originalname,
        path: uploaded.path,
        uploadedPath: media.path,
        thumbnail,
        fileSize: rendered.size,
      });
      this.logger.log(`Media ${mediaId}: action=${result.action}, ${media.name} -> ${uploaded.originalname}`);
      // The original is of no use once the row points elsewhere; a failure
      // here leaves an orphan object, not a broken media row.
      await this.storage.removeFile(media.path).catch((err) => {
        this.logger.warn(`Media ${mediaId}: could not remove the original ${media.path}`, err);
      });
      return row;
    } catch (err) {
      // No video in it at all: an mp4 of that kind cannot be published as it
      // is either, so it is failed here as unusable and taken out of the
      // library. The workflow's failMediaProcessing, which comes next, then
      // finds the row final. Should this write fail, that call still fails the
      // row the way it fails any other.
      if (err instanceof UnreadableMediaError) {
        await this.failProcessing(mediaId, processingFailureReason(err), true).catch(
          (writeErr) => {
            this.logger.error(`Media ${mediaId}: could not fail it as unusable`, writeErr);
          }
        );
      }
      throw err;
    } finally {
      await fsp.rm(dir, { recursive: true, force: true });
    }
  }

  /**
   * Probe, then the least that makes the file compliant (nothing, a remux,
   * or a transcode), then a poster. The shared step between an uploaded
   * video and a generated one.
   */
  async normalizeLocalFile(
    dir: string,
    sourcePath: string,
    ext: string,
    onProgress?: (stage: string) => void
  ): Promise<{ action: NormalizeAction; outputPath: string; posterPath: string }> {
    const probe = await this._ffmpeg.probe(sourcePath).catch((err) => {
      // ffprobe read the file and refused it: it exits 1 on input it cannot
      // parse. Any other end (stopped, timed out, killed, never started, a
      // binary that does not run) says nothing about the file.
      if (err instanceof FfmpegError && err.exitCode === 1) {
        throw new UnreadableMediaError(err.message, err.stderrTail);
      }
      throw err;
    });
    if (!probe.vcodec || !probe.width || !probe.height) {
      // Sound only, with no video stream at all, is no video. A stream it
      // could not fully read is a conversion that failed, which an mp4
      // survives, as it always did.
      const noStream = !probe.vcodec && !probe.width && !probe.height;
      throw noStream
        ? new UnreadableMediaError('The file has no video stream')
        : new MediaProcessingError('The file has no video stream');
    }
    const action = decideAction(probe, ext, VIDEO_RULES);
    let outputPath = sourcePath;
    if (action === 'remux') {
      onProgress?.('remux');
      outputPath = join(dir, 'normalized.mp4');
      await this._ffmpeg.remuxFaststart(sourcePath, outputPath);
    } else if (action === 'transcode') {
      onProgress?.('transcode 0%');
      outputPath = join(dir, 'normalized.mp4');
      await this._ffmpeg.transcode(sourcePath, outputPath, probe, VIDEO_RULES, (percent) =>
        onProgress?.(`transcode ${percent}%`)
      );
    }
    // The same frame the browser's poster capture takes.
    const posterPath = join(dir, 'poster.jpg');
    await this._ffmpeg.poster(outputPath, posterPath, Math.min(0.5, probe.duration * 0.1));
    return { action, outputPath, posterPath };
  }

  /**
   * The normalizer gave up: the row says why, and a file no platform can use
   * is taken out of the library. That is a .mov, or any file that is no
   * readable video (`unusable`, an UnreadableMediaError); an mp4 that only
   * failed to convert is kept and published as it is.
   */
  async failProcessing(mediaId: string, error: string, unusable = false) {
    const media = await this._mediaRepository.getMediaById(mediaId);
    if (!media) {
      return null;
    }
    // Finished by an attempt that outlived its heartbeat on another worker:
    // the row is right as it is.
    if (media.status !== 'processing') {
      return media;
    }
    const org = media.organizationId;
    const usableAsIs = USABLE_AS_IS.has(extname(media.name).toLowerCase());
    // Out of the library before it is marked failed: a status read between
    // the two writes then finds it still processing, never a failed mp4 that
    // looks kept.
    if (unusable || !usableAsIs) {
      await this._mediaRepository.deleteMedia(org, mediaId);
    }
    const row = await this._mediaRepository.finishProcessing(org, mediaId, { error });
    // A .mov's stored file goes, as it always did. An mp4 that is no readable
    // video keeps its own: the verdict rests on one read of it, and the row
    // can be brought back should that read have been wrong.
    if (!usableAsIs) {
      await this.storage.removeFile(media.path).catch((err) => {
        this.logger.warn(`Media ${mediaId}: could not remove ${media.path}`, err);
      });
    }
    return row;
  }

  private async uploadPoster(posterPath: string) {
    const uploaded = await this.storage.uploadFile(
      spooledFile(posterPath, 'image/jpeg', 'poster.jpg')
    );
    return uploaded.path as string;
  }

  /** A worker that died mid-job left its directory behind; a retry starts clean. */
  private async sweepScratch(mediaId: string) {
    const prefix = `pq-media-${mediaId}-`;
    const entries = await fsp.readdir(uploadTempDir()).catch(() => [] as string[]);
    await Promise.all(
      entries
        .filter((name) => name.startsWith(prefix))
        .map((name) => fsp.rm(join(uploadTempDir(), name), { recursive: true, force: true }))
    );
  }

  private async assertScratchSpace(dir: string, sourceBytes: number) {
    const stats = await fsp.statfs(dir).catch(() => null);
    if (!stats) {
      return;
    }
    const free = Number(stats.bavail) * Number(stats.bsize);
    const needed = sourceBytes * SCRATCH_FACTOR + SCRATCH_FLOOR_BYTES;
    if (free < needed) {
      throw new MediaProcessingError(
        `Not enough scratch space to convert this file (${Math.round(free / 1048576)} MB free, ${Math.round(needed / 1048576)} MB needed)`
      );
    }
  }

  getMedia(org: string, page: number, search?: string, type?: MediaListType) {
    return this._mediaRepository.getMedia(org, page, search, type);
  }

  // An attachment an agent or the public API added by its URL has an id that
  // is no media library row; that is a 404 the editor can tell apart from a
  // failure, not Prisma's record-not-found
  async saveMediaInformation(org: string, data: SaveMediaInformationDto) {
    const [owned] = await this._mediaRepository.findOwnedMediaIds(org, [
      data.id,
    ]);
    if (!owned) {
      throw new HttpException('Media not found', 404);
    }
    return this._mediaRepository.saveMediaInformation(org, data);
  }

  getVideoOptions() {
    return this._videoManager.getAllVideos();
  }

  async generateVideoAllowed(org: Organization, type: string) {
    const video = this._videoManager.getVideoByName(type);
    if (!video) {
      throw new HttpException(`Video generator ${type} not found`, 404);
    }

    if (isTrialLocked(video, org)) {
      throw new HttpException(
        `This video is not available during the trial. To use it now, open ${process.env.FRONTEND_URL}/billing and click "End free trial": your plan's first payment is charged today instead of at the end of the trial. Only an admin of this workspace can end the trial and pay.`,
        406
      );
    }

    return true;
  }

  private async validateVideoRequest(
    org: Organization,
    body: VideoDto,
    creditPricing: CreditPricing
  ) {
    const video = this._videoManager.getVideoByName(body.type);
    if (!video) {
      throw new HttpException(`Video generator ${body.type} not found`, 404);
    }

    if (isTrialLocked(video, org)) {
      throw new HttpException(
        `This video is not available during the trial. To use it now, open ${process.env.FRONTEND_URL}/billing and click "End free trial": your plan's first payment is charged today instead of at the end of the trial. Only an admin of this workspace can end the trial and pay.`,
        406
      );
    }

    await video.instance.processAndValidate(body.customParams, creditPricing);

    // Refused before a job exists, with what it would cost; the charge itself
    // is taken when the video is made.
    await this._creditsService.assertAvailable(
      org.id,
      video.instance.cost(body.output, body.customParams, creditPricing)
    );
    return video;
  }

  /**
   * What a video with these settings costs, in credits, shown while the form
   * is still being filled in, so a prompt not written yet is not an error
   * here. The charge itself is priced again from the validated request.
   */
  async quoteVideo(org: Organization, body: VideoDto) {
    const video = this._videoManager.getVideoByName(body.type);
    if (!video) {
      throw new HttpException(`Video generator ${body.type} not found`, 404);
    }
    const creditPricing = await this._creditsService.creditPricing(org.id);
    return {
      credits: toCredits(
        video.instance.cost(body.output, body.customParams, creditPricing)
      ),
    };
  }

  /**
   * Makes a video, paid for from the credits balance. `key` names the job so
   * the charge is taken once however often it is asked for: the generate
   * workflow passes its own id. The charge is handed back if the video fails.
   */
  async generateVideo(org: Organization, body: VideoDto, key?: string) {
    try {
      const creditPricing = await this._creditsService.creditPricing(org.id);
      const video = await this.validateVideoRequest(org, body, creditPricing);

      return await this._creditsService.withCredits(
        org.id,
        {
          key: `video:${key || makeId(20)}`,
          amount: video.instance.cost(
            body.output,
            body.customParams,
            creditPricing
          ),
          action: 'video',
          meta: { type: body.type, output: body.output },
        },
        async () => {
          const produced = await video.instance.process(
            body.output,
            body.customParams,
            creditPricing,
            org.id
          );
          // A provider's own URL is downloaded beside a file the generator
          // rendered here; either is brought to the rules and given a poster
          // before it goes into storage, the way an upload is, and the
          // directory is dropped afterwards.
          await fsp.mkdir(uploadTempDir(), { recursive: true });
          const dir =
            typeof produced === 'string' || dirname(produced.localPath) === uploadTempDir()
              ? await fsp.mkdtemp(join(uploadTempDir(), 'pq-video-'))
              : dirname(produced.localPath);
          try {
            let sourcePath: string;
            if (typeof produced === 'string') {
              sourcePath = join(dir, 'source.mp4');
              await downloadToFile(produced, sourcePath);
            } else {
              sourcePath = produced.localPath;
            }
            const result = await this.normalizeLocalFile(dir, sourcePath, extname(sourcePath));
            // The size is read before the upload: local storage renames
            // the file into place, so nothing is there to stat afterwards.
            const rendered = spooledFile(result.outputPath, 'video/mp4', 'video.mp4');
            const uploaded = await this.storage.uploadFile(rendered);
            const thumbnail = await this.uploadPoster(result.posterPath);
            return this.saveGeneratedFile(
              org.id,
              uploaded.originalname,
              uploaded.path,
              rendered.size,
              thumbnail
            );
          } finally {
            await fsp.rm(dir, { recursive: true, force: true });
            if (typeof produced !== 'string') {
              await fsp.rm(produced.localPath, { force: true });
            }
          }
        }
      );
    } catch (err) {
      this._opsAlertService.alertAiVendorOutage(err);
      throw generationError(err);
    }
  }

  // Generating a video takes minutes, longer than an MCP request can stay open,
  // so the generation runs in a workflow and the caller polls its status by job id.
  //
  // An `idempotencyKey` (the public API's Idempotency-Key header) names the
  // job for VIDEO_IDEMPOTENCY_SECONDS: the same key again answers with the job
  // it started, running or finished, so a retry neither makes nor pays for a
  // second video. It is looked up before the request is checked, since the
  // balance it was paid from is already spent on it. The same key with a
  // different request is refused (422) while its job holds it. A job that
  // failed (its charge was handed back), or one that never got started, does
  // not hold the key: the retry starts a new one.
  async startGenerateVideo(
    org: Organization,
    body: VideoDto,
    idempotencyKey?: string
  ) {
    const key = this.videoIdempotencyKey(idempotencyKey);
    const slot = key
      ? `videoIdempotency:${org.id}:${createHash('sha256')
          .update(key)
          .digest('hex')}`
      : '';
    const request = slot ? this.videoRequestHash(body) : '';
    if (slot) {
      const held = await this.videoJobForKey(slot, request);
      if (held) {
        return { jobId: held };
      }
    }

    // validated here as well as in the workflow so bad input fails before a job exists
    try {
      await this.validateVideoRequest(
        org,
        body,
        await this._creditsService.creditPricing(org.id)
      );
    } catch (err) {
      throw generationError(err);
    }

    const client = this._temporalService.client.getRawClient();
    if (!client) {
      throw new HttpException('Video generation is not available', 503);
    }

    if (!slot) {
      const jobId = `video_${org.id}_${makeId(10)}`;
      await this.startVideoWorkflow(org.id, jobId, body);
      return { jobId };
    }

    for (let attempt = 0; attempt < 3; attempt++) {
      const jobId = `video_${org.id}_${makeId(10)}`;
      // The job id, when it was claimed (a claim whose job never appears,
      // because the request that made it died before starting it, is let go
      // of) and the request it was claimed for.
      const claim = `${jobId} ${Date.now()} ${request}`;
      if (
        await ioRedis.set(
          slot,
          claim,
          'EX',
          VIDEO_IDEMPOTENCY_SECONDS,
          'NX'
        )
      ) {
        try {
          await this.startVideoWorkflow(org.id, jobId, body);
        } catch (err) {
          // The start's own error is the answer.
          await this.releaseVideoSlot(slot, claim).catch((releaseErr) =>
            this.logger.error(`Could not free a video key: ${releaseErr}`)
          );
          throw err;
        }
        return { jobId };
      }

      const held = await this.videoJobForKey(slot, request);
      if (held) {
        return { jobId: held };
      }
    }
    throw new HttpException(
      'Another request with this Idempotency-Key is starting a video. Try again in a few seconds.',
      409
    );
  }

  /**
   * The public API's synchronous video, for a caller that sends an
   * Idempotency-Key: the job `startGenerateVideo` starts or finds for the key,
   * waited for here. A retry of a request a proxy cut off waits for the same
   * video instead of paying for another. Answers the media row, as the route
   * does without a key.
   */
  async generateVideoOnce(
    org: Organization,
    body: VideoDto,
    idempotencyKey: string
  ) {
    const { jobId } = await this.startGenerateVideo(org, body, idempotencyKey);
    const client = this._temporalService.client.getRawClient()!;
    // A job another request has just claimed the key for can still be a
    // moment away from existing: waited for as long as its claim is.
    const since = Date.now();
    while (true) {
      try {
        return (await client.workflow.getHandle(jobId).result()) as Awaited<
          ReturnType<MediaService['saveFile']>
        >;
      } catch (err: any) {
        if (err?.name !== 'WorkflowNotFoundError') {
          throw generationError(new Error(this.videoFailureMessage(err)));
        }
        if (Date.now() - since >= VIDEO_CLAIM_START_MS) {
          throw new HttpException('Video job not found', 404);
        }
        await timer(2000);
      }
    }
  }

  /** An Idempotency-Key as sent, or none for an empty one. */
  private videoIdempotencyKey(key?: string) {
    const trimmed = typeof key === 'string' ? key.trim() : '';
    if (trimmed.length > 255 || /[^\x20-\x7e]/.test(trimmed)) {
      throw new HttpException(
        'Idempotency-Key must be at most 255 printable ASCII characters',
        400
      );
    }
    return trimmed;
  }

  /**
   * The job a key names while it still answers for it: running, finished,
   * or claimed a moment ago by a request that is still starting it. Asked
   * for with another request than the one it was claimed for, that is a 422.
   * A key whose job failed, or whose claim never got a job, is freed here. A
   * status the runner cannot give right now is a 503, never a reason to
   * start (and charge) a second job.
   */
  private async videoJobForKey(slot: string, request: string) {
    const claim = await ioRedis.get(slot);
    if (!claim) {
      return null;
    }
    const [jobId, claimedAt, claimedFor] = claim.split(' ');
    let holds = false;
    try {
      const handle = await this._temporalService.client.getWorkflowHandle(
        jobId
      );
      const status = (await handle.describe()).status.name;
      holds = status === 'RUNNING' || status === 'COMPLETED';
    } catch (err: any) {
      if (err?.name !== 'WorkflowNotFoundError') {
        throw new HttpException(
          'Video generation is not available right now. Try again in a minute.',
          503
        );
      }
      holds = Date.now() - Number(claimedAt) < VIDEO_CLAIM_START_MS;
    }
    if (holds) {
      if (claimedFor !== request) {
        throw new HttpException(
          'Idempotency-Key was already used with a different request',
          422
        );
      }
      return jobId;
    }
    await this.releaseVideoSlot(slot, claim).catch((err) =>
      this.logger.error(`Could not free a video key: ${err}`)
    );
    return null;
  }

  /** What a request asked for, the same however its keys were ordered. */
  private videoRequestHash(body: VideoDto) {
    const normalized = (value: unknown): unknown =>
      Array.isArray(value)
        ? value.map(normalized)
        : value && typeof value === 'object'
        ? Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, normalized((value as any)[key])])
          )
        : value;
    return createHash('sha256')
      .update(JSON.stringify(normalized(body)))
      .digest('hex');
  }

  // In one step, and only while the key still holds this claim: two retries
  // that both found the same failed job must not free each other's new one.
  // Without a Redis server (the in-memory stand-in has no scripts) it reads
  // and deletes in turn.
  private async releaseVideoSlot(slot: string, claim: string) {
    if (typeof ioRedis.eval !== 'function') {
      if ((await ioRedis.get(slot)) !== claim) {
        return 0;
      }
      await ioRedis.del(slot);
      return 1;
    }
    return ioRedis.eval(
      "if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) end return 0",
      1,
      slot,
      claim
    );
  }

  private startVideoWorkflow(orgId: string, jobId: string, body: VideoDto) {
    return this._temporalService.client
      .getRawClient()!
      .workflow.start('generateVideoWorkflow', {
        workflowId: jobId,
        taskQueue: 'main',
        args: [
          {
            organizationId: orgId,
            body,
          },
        ],
        typedSearchAttributes: new TypedSearchAttributes([
          {
            key: organizationId,
            value: orgId,
          },
        ]),
      });
  }

  // the workflow failure wraps the activity failure which wraps the actual error
  private videoFailureMessage(err: any) {
    let cause: any = err;
    while (cause?.cause && cause.cause !== cause) {
      cause = cause.cause;
    }
    return cause?.message || String(err);
  }

  async getGenerateVideoStatus(
    org: Organization,
    jobId: string
  ): Promise<{
    status: 'pending' | 'completed' | 'failed';
    id?: string;
    path?: string;
    /** From the live row: a poster made by an earlier reader stays. */
    thumbnail?: string | null;
    alt?: string | null;
    /** Whether one of our generators made it (always, for a video job). */
    aiGenerated?: boolean | null;
    error?: string;
  }> {
    // the job id carries the organization, so one org can't poll another's job
    if (!jobId.startsWith(`video_${org.id}_`)) {
      throw new HttpException('Video job not found', 404);
    }

    const handle = await this._temporalService.client.getWorkflowHandle(jobId);
    let status: string;
    try {
      status = (await handle.describe()).status.name;
    } catch (err) {
      throw new HttpException('Video job not found', 404);
    }

    if (status === 'RUNNING') {
      return { status: 'pending' };
    }

    try {
      const media = (await handle.result()) as Awaited<
        ReturnType<MediaService['saveFile']>
      >;
      // The workflow's result is the row as it was saved; the poster and alt
      // text written since live on the row, and a card drawn again for a
      // finished job must not make a second poster over them.
      const row = await this._mediaRepository.getMediaById(media.id);
      return {
        status: 'completed',
        id: media.id,
        path: media.path,
        thumbnail: row?.thumbnail ?? null,
        alt: row?.alt ?? null,
        aiGenerated: row?.aiGenerated ?? null,
      };
    } catch (err) {
      return {
        status: 'failed',
        error: this.videoFailureMessage(err),
      };
    }
  }

  async videoFunction(identifier: string, functionName: string, body: any) {
    // An unknown or unconfigured generator is the caller's to fix, not a
    // server failure: a plain Error here answered 500.
    const video = this._videoManager.getVideoByName(identifier);
    if (!video) {
      throw new HttpException(`Video generator ${identifier} not found`, 404);
    }

    // @ts-ignore
    const functionToCall = video.instance[functionName];
    if (
      typeof functionToCall !== 'function' ||
      this._videoManager.checkAvailableVideoFunction(functionToCall)
    ) {
      throw new HttpException(
        `Function ${functionName} not found on video instance`,
        400
      );
    }

    return functionToCall(body);
  }
}

import React, { useCallback, useEffect, useMemo, useState } from 'react';
// @ts-ignore
import Uppy, { BasePlugin, UploadResult, UppyFile } from '@uppy/core';
// @ts-ignore
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import {
  getUppyUploadPlugin,
  WaitForMediaProcessing,
} from '@gitroom/react/helpers/uppy.upload';

// Uppy styles
import { useVariables } from '@gitroom/react/helpers/variable.context';
import Compressor from '@uppy/compressor';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useToaster } from '@gitroom/react/toaster/toaster';
import { useSaveVideoPoster } from '@gitroom/frontend/components/media/use.video.poster';
import { useLaunchStore } from '@gitroom/frontend/components/new-launch/store';

export class CompressionWrapper<M = any, B = any> extends Compressor<any, any> {
  override async prepareUpload(fileIDs: string[]) {
    const { files } = this.uppy.getState();

    // 1) Skip GIFs (and anything missing)
    const filteredIDs = fileIDs.filter((id) => {
      const f = files[id];
      if (!f) return false;

      const type = f.type ?? '';
      const name = (f.name ?? '').toLowerCase();
      const isGif = type === 'image/gif' || name.endsWith('.gif');

      return !isGif;
    });

    // 2) Let @uppy/compressor do its work (convert/resize/etc)
    return super.prepareUpload(filteredIDs);
  }
}

// What CompressionWrapper shrinks before an upload (it skips GIFs).
const COMPRESSED_IMAGE_TYPES = ['image/jpeg', 'image/png', 'image/webp'];

/**
 * The size in MB an image may be picked at, or undefined for a file that is
 * not an image. One the browser compresses first may be 30 MB, as upstream
 * allows; every other image is held to the server's 10 MB.
 */
function maxImageUploadMb(
  type: string | undefined,
  compressionOff?: boolean
): number | undefined {
  if (!type?.startsWith('image/')) {
    return undefined;
  }
  return !compressionOff && COMPRESSED_IMAGE_TYPES.includes(type) ? 30 : 10;
}

/**
 * The limits the uploader keeps (maxImageUploadMb), in the words the media
 * library and the drop overlay show.
 */
export const useMediaSizeLimits = () => {
  const t = useT();
  const { disableImageCompression } = useVariables();
  return disableImageCompression
    ? t('media_size_limits_no_compression', 'Images up to 10 MB, videos up to 1 GB')
    : t(
        'media_size_limits',
        'Images up to 30 MB (GIFs up to 10 MB), videos up to 1 GB'
      );
};

export function useUppyUploader(props: {
  // @ts-ignore
  onUploadSuccess: (result: UploadResult) => void;
  onStart: () => void;
  onEnd: () => void;
  allowedFileTypes: string;
}) {
  const setLocked = useLaunchStore((state) => state.setLocked);
  const toast = useToaster();
  const t = useT();
  const {
    storageProvider,
    uploadViaServer,
    backendUrl,
    disableImageCompression,
  } = useVariables();
  const { onUploadSuccess, allowedFileTypes } = props;
  const fetch = useFetch();
  const savePoster = useSaveVideoPoster();
  // A video that comes back without a poster gets one on its library row, so
  // its tile is a frame and not grey. Only to look at: a fresh row's
  // thumbnail can only be an automatic poster (the server's normalizer makes
  // one too), so the rows are handed on without it and an upload does not
  // send a frame as the video's custom thumbnail. Upstream sends none, and
  // YouTube's thumbnails.set costs quota and fails on a channel that is not
  // verified (https://developers.google.com/youtube/v3/docs/thumbnails/set).
  // A thumbnail picked in the composer's media settings is sent as before.
  const withPosters = async (rows: any[]) => {
    await Promise.all(
      (rows || []).map(async (row) => {
        if (row?.id && row?.path && !row.thumbnail) {
          await savePoster(row);
        }
      })
    );
    return (rows || []).map((row) => {
      if (!row || typeof row !== 'object') {
        return row;
      }
      const { thumbnail: _poster, ...handedOn } = row;
      return handedOn;
    });
  };
  return useMemo(() => {
    // Track file order to maintain original sequence after upload
    let fileOrderIndex = 0;

    const uppy2 = new Uppy({
      autoProceed: true,
      restrictions: {
        // No hard file-count cap here — platforms enforce their own limits
        // via provider checkValidity. Soft helper copy lives on the picker.
        // allowedFileTypes: allowedFileTypes.split(','),
        maxFileSize: 1000000000, // Default 1GB, but we'll override with custom validation
      },
    });

    // check for valid file types it can be something like this image/*,video/mp4.
    // If it's an image, I need to replace image/* with image/png, image/jpeg, image/jpeg, image/gif (separately)
    uppy2.addPreProcessor((fileIDs) => {
      return new Promise<void>((resolve, reject) => {
        const files = uppy2.getFiles();
        const allowedTypes = allowedFileTypes
          .split(',')
          .map((type) => type.trim());

        // Expand generic types to specific ones
        const expandedTypes = allowedTypes.flatMap((type) => {
          if (type === 'image/*') {
            return [
              'image/png',
              'image/jpeg',
              'image/jpg',
              'image/gif',
              'image/webp',
            ];
          }
          if (type === 'video/*') {
            return ['video/mp4', 'video/mpeg', 'video/quicktime'];
          }
          // A .mov is taken wherever an mp4 is: the server converts it
          // before it is offered, so the platforms never see it.
          if (type === 'video/mp4') {
            return ['video/mp4', 'video/quicktime'];
          }
          return [type];
        });

        for (const file of files) {
          if (fileIDs.includes(file.id)) {
            const fileType = file.type;

            // Check if file type is allowed
            const isAllowed = expandedTypes.some((allowedType) => {
              if (allowedType.endsWith('/*')) {
                const baseType = allowedType.replace('/*', '/');
                return fileType?.startsWith(baseType);
              }
              return fileType === allowedType;
            });

            if (!isAllowed) {
              const error = new Error(
                `File type "${fileType}" is not allowed for file "${file.name}". Allowed types: ${allowedFileTypes}`
              );
              uppy2.log(error.message, 'error');
              uppy2.info(error.message, 'error', 5000);
              toast.show(
                `File type "${fileType}" is not allowed. Allowed types: ${allowedFileTypes}`,
                'warning'
              );
              uppy2.removeFile(file.id);
              return reject(error);
            }
          }
        }

        resolve();
      });
    });

    uppy2.addPreProcessor((fileIDs) => {
      return new Promise<void>((resolve, reject) => {
        const files = uppy2.getFiles();

        const maxUploadSize = 1000 * 1024 * 1024; // 1GB

        for (const file of files) {
          if (fileIDs.includes(file.id)) {
            // The server keeps an image up to 10 MB, as upstream's does. One
            // the compressor below shrinks first may be up to 30 MB here; any
            // other image (a GIF, or compression switched off) is held to the
            // server's own 10 MB, so nothing is uploaded in full only to be
            // refused at the end.
            const imageCap = maxImageUploadMb(file.type, disableImageCompression);
            if (imageCap && file.size && file.size > imageCap * 1024 * 1024) {
              const message = t(
                'image_too_large',
                'This image is too large. Images can be up to {{size}} MB.',
                { size: imageCap }
              );
              uppy2.log(`"${file.name}" is too large.`, 'error');
              uppy2.info(message, 'error', 5000);
              toast.show(message, 'warning');
              uppy2.removeFile(file.id);
              return reject(new Error(`"${file.name}" is too large.`));
            }
            if (file.size && file.size > maxUploadSize) {
              const error = new Error(
                `"${file.name}" is too large. Maximum size allowed is 1GB.`
              );
              uppy2.log(error.message, 'error');
              uppy2.info(error.message, 'error', 5000);
              toast.show(`File is too large. Maximum size allowed is 1GB.`);
              uppy2.removeFile(file.id); // Remove file from queue
              return reject(error);
            }
          }
        }

        resolve();
      });
    });

    // uploadViaServer picks the strategy 'local' has always meant: XHR to
    // /media/upload-server. That endpoint writes through whichever storage
    // provider is configured, so with R2 the file still lands in the bucket;
    // the browser just stops talking to it.
    const uploadStrategy = uploadViaServer ? 'local' : storageProvider;

    const { plugin, options } = getUppyUploadPlugin(
      uploadStrategy,
      fetch,
      backendUrl
    );

    uppy2.use(plugin, options);
    // A video answers with `status: "processing"` while the server
    // normalizes it; the upload stays open until the row is final.
    uppy2.use(WaitForMediaProcessing, {
      fetch,
      processingMessage: t('processing', 'Processing'),
      fallbackMessage: t(
        'could_not_optimize_file',
        'The video could not be optimized and was kept as it came.'
      ),
      failedMessage: t('could_not_convert_file', 'The video could not be converted.'),
      notify: (message) => toast.show(message, 'warning'),
    });
    if (!disableImageCompression) {
      uppy2.use(CompressionWrapper, {
        convertTypes: COMPRESSED_IMAGE_TYPES,
        maxWidth: 1000,
        maxHeight: 1000,
        quality: 1,
      });
    }
    // Set additional metadata when a file is added
    uppy2.on('file-added', (file) => {
      setLocked(true);
      uppy2.setFileMeta(file.id, {
        useCloudflare: storageProvider === 'cloudflare' ? 'true' : 'false', // Example of adding a custom field
        addedOrder: fileOrderIndex++, // Track original order for sorting after upload
        // Add more fields as needed
      });
    });
    uppy2.on('error', (result) => {
      // Uppy also emits `error` when one file of a batch fails. While the
      // upload is still running, the rest of the batch carries on: that file
      // got its own toast from `upload-error`, and `complete` reports the
      // batch. Cancelling here dropped every other file.
      if (Object.keys(uppy2.getState().currentUploads).length) {
        return;
      }
      uppy2.cancelAll();
      setLocked(false);
      props.onEnd();
      fileOrderIndex = 0;
    });
    // Cancelling a file removes it, and the uploader aborts its request. Once
    // no upload is left running there is nothing to wait for, so the lock and
    // the caller's uploading state end here. Uploads, not files: the files of
    // a batch that just finished stay in the store until its `complete` has
    // saved their posters. `cancelAll` removes its files the same way, so it
    // lands here too.
    uppy2.on('file-removed', () => {
      if (Object.keys(uppy2.getState().currentUploads).length > 0) {
        return;
      }
      setLocked(false);
      props.onEnd();
      fileOrderIndex = 0;
    });
    // There was no `upload-error` listener at all. A failing upload-server
    // (misconfigured storage, bad credentials, 500) fired this, nobody
    // listened, then `complete` arrived with an empty `successful` list — and
    // the success toast lives behind `uploaded > 0`, so the user saw a progress
    // strip flash and then absolutely nothing. Uppy's own inline error is no
    // help either: onEnd collapses the container to h-0 with pointer-events
    // none, hiding it the moment it would appear.
    uppy2.on('upload-error', (file, error, response) => {
      const status = (response as any)?.status;
      toast.show(
        t('media_upload_failed', 'Could not upload {name}').replace(
          '{name}',
          file?.name || t('the_file', 'the file')
        ) + (status ? ` (HTTP ${status})` : ''),
        'warning'
      );
    });
    uppy2.on('upload-start', () => {
      props.onStart();
    });
    uppy2.on('complete', async (result) => {
      // Nothing succeeded and nothing failed: every file of the batch was
      // cancelled, `file-removed` has already let go of the lock, and the
      // next upload may be running by now. Ending here would clear its files.
      if (!result.successful?.length && !result.failed?.length) {
        return;
      }
      // Remove this batch's files after plugins settle — per-file removeFile
      // during complete raced ThumbnailGenerator (when enabled) and left queue
      // warnings. Only this batch's: clear() also emptied the files of a batch
      // still uploading, without telling its uploader, so that upload never
      // finished.
      const finished = [
        ...(result.successful || []),
        ...(result.failed || []),
      ].map((file) => file.id);
      props.onEnd();
      // Sort results by original add order to maintain file sequence
      const sortedSuccessful = [...result.successful].sort((a, b) => {
        const orderA = +((a.meta as any)?.addedOrder ?? 0);
        const orderB = +((b.meta as any)?.addedOrder ?? 0);
        return orderA - orderB;
      });

      // An XHR upload answers with the saved media row itself; the multipart
      // path wraps it in `.saved`. Read the wrong one and the upload succeeds
      // while nothing appears in the library.
      //
      // The files leave the store even when a poster or the hand-off throws:
      // left behind, the same file added again is refused as a duplicate.
      if (uploadStrategy === 'local') {
        setLocked(false);
        fileOrderIndex = 0;
        try {
          onUploadSuccess(
            await withPosters(sortedSuccessful.map((p) => p.response.body))
          );
        } finally {
          uppy2.removeFiles(finished);
        }
        return;
      }

      setLocked(false);
      fileOrderIndex = 0;
      try {
        onUploadSuccess(
          await withPosters(sortedSuccessful.map((p) => p.response.body.saved))
        );
      } finally {
        uppy2.removeFiles(finished);
      }
    });
    uppy2.on('upload-success', (file, response) => {
      const current = uppy2.getState().files[file.id];
      if (!current) {
        return;
      }
      // @ts-ignore
      uppy2.setFileState(file.id, {
        // @ts-ignore
        progress: current.progress,
        // @ts-ignore
        uploadURL: response.body.Location,
        response: response,
        isPaused: false,
      });
    });
    return uppy2;
  }, []);
}

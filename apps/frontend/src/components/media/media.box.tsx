'use client';

import React, {
  ChangeEvent,
  FC,
  useCallback,
  useEffect,
  useMemo,
  useRef,
  useState,
} from 'react';
import useSWR from 'swr';
import { useDebouncedCallback } from 'use-debounce';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import type { Media } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { useMediaDirectory } from '@gitroom/react/helpers/use.media.directory';
import { useToaster } from '@gitroom/react/toaster/toaster';
import clsx from 'clsx';
import { VideoFrame } from '@gitroom/react/helpers/video.frame';
import { useUppyUploader } from '@gitroom/frontend/components/media/new.uploader';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { DropFiles } from '@gitroom/frontend/components/layout/drop.files';
import { deleteDialog } from '@gitroom/react/helpers/delete.dialog';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useDateFormat } from '@gitroom/frontend/components/launches/helpers/date.format';
import { ThirdPartyMediaLibrary } from '@gitroom/frontend/components/third-parties/third-party.media-library';
import { UppyProgress } from '@gitroom/react/helpers/uppy.progress';
import { useModals } from '@gitroom/frontend/components/layout/new-modal';
import { MediaLightbox } from '@gitroom/frontend/components/media/media.lightbox';
import { Pagination } from '@gitroom/frontend/components/media/media.pagination';
import { MediaComponentInner } from '@gitroom/frontend/components/launches/helpers/media.settings.component';
import { useAnchoredPopover } from '@gitroom/frontend/components/layout/use.anchored.popover';
import { NoChannelsArt } from '@gitroom/frontend/components/ui/no-channels-art';
import { CloseIcon, TrashIcon } from '@gitroom/frontend/components/ui/icons';
import { Skeleton } from '@gitroom/react/ui/skeleton';
import { EmptyState } from '@gitroom/react/ui/empty-state';
import { Spinner } from '@gitroom/react/ui/spinner';
import { createPortal } from 'react-dom';
import { useViewport } from '@gitroom/frontend/components/layout/use.viewport';

const MAX_UPLOAD_SIZE = 1024 * 1024 * 1024; // 1 GB

/** Grid tiles are square. `4/3` made a portrait photo look like a banner. */
export const MEDIA_LIBRARY_THUMB_ASPECT = 'aspect-square';
/** Out of flow so a landscape file cannot stretch the cell. Crop, don't squash. */
export const MEDIA_LIBRARY_THUMB_FILL = 'absolute inset-0 h-full w-full';
/** Desktop picker sheet: header + two square rows + footer, without clipping row 2. */
export const MEDIA_LIBRARY_PICKER_HEIGHT = 'min(760px, 86vh)';
/** 140px tile + caption + gap, twice — the gallery never shrinks below two rows. */
export const MEDIA_LIBRARY_TWO_ROW_MIN = 'min(348px,42vh)';

const formatSize = (bytes: number) => {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${Math.round(bytes / 1024)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
};

type MediaRow = Media & {
  meta?: string;
  duration?: string;
  modified?: string;
  fileSize?: number;
};

const isVideoMedia = (media: { path: string }) =>
  hasExtension(media.path, 'mp4') || /\.webm$/i.test(media.path);

const mediaFormatLabel = (media: {
  path: string;
  originalName?: string | null;
  name?: string;
  meta?: string;
}) => {
  if (media.meta) return media.meta.split('·')[0].trim();
  if (isVideoMedia(media)) return 'MP4';
  const name = media.originalName || media.name || media.path;
  const ext = name.split('.').pop()?.toUpperCase();
  return ext && ext.length <= 5 ? ext : 'Image';
};

const mediaSizeLabel = (media: { fileSize?: number }) =>
  media.fileSize && media.fileSize > 0 ? formatSize(media.fileSize) : '—';

const UploadArrowIcon = () => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
    <path
      d="M12 16V4M7.5 8.5 12 4l4.5 4.5M4 20h16"
      stroke="currentColor"
      strokeWidth="1.9"
      strokeLinecap="round"
      strokeLinejoin="round"
    />
  </svg>
);

const GridIcon = () => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
    <path
      d="M4.5 4.5h6v6h-6v-6ZM13.5 4.5h6v6h-6v-6ZM4.5 13.5h6v6h-6v-6ZM13.5 13.5h6v6h-6v-6Z"
      stroke="currentColor"
      strokeWidth="1.7"
    />
  </svg>
);

const ListIcon = () => (
  <svg viewBox="0 0 24 24" width="15" height="15" fill="none">
    <path
      d="M9 6.5h11M9 12h11M9 17.5h11M4.5 6.5h.01M4.5 12h.01M4.5 17.5h.01"
      stroke="currentColor"
      strokeWidth="1.8"
      strokeLinecap="round"
    />
  </svg>
);

const MediaThumb: FC<{ media: MediaRow; className?: string }> = ({
  media,
  className,
}) => {
  const mediaDirectory = useMediaDirectory();
  const video = isVideoMedia(media);
  if (video) {
    return (
      <div className={clsx('h-full w-full', className)}>
        <VideoFrame
          url={mediaDirectory.set(media.path)}
          poster={media.thumbnail ? mediaDirectory.set(media.thumbnail) : undefined}
        />
      </div>
    );
  }
  return (
    <div className={clsx('h-full w-full', className)}>
      <img
        className="h-full w-full object-cover"
        src={mediaDirectory.set(media.path)}
        alt={media.originalName || media.name || 'media'}
        decoding="async"
      />
    </div>
  );
};

type UploadTile = {
  id: string;
  name: string;
  percent: number;
  /** The bytes are in; the server is converting the video before it is offered. */
  processing?: boolean;
};

/**
 * A file on its way into the library, drawn where its tile will land: the
 * ghost of a thumbnail with the percentage in it and the file name under it.
 * Before this the grid showed nothing until the upload finished; a large
 * video sat behind a progress strip with no sign of where it was going.
 * Once the bytes are in and the server is converting a video, the
 * percentage gives way to "Processing".
 *
 * The × cancels the file until the server has answered for it. After that
 * (100%, or Processing) the file is saved and there is no request left to
 * abort. A cancel after the last byte but before the answer aborts the
 * request, though the server may still save the file.
 */
const UploadingTile: FC<{
  upload: UploadTile;
  onCancel: () => void;
  className?: string;
}> = ({ upload, onCancel, className }) => {
  const t = useT();
  return (
    <div
      data-pq="media-uploading"
      data-state={upload.processing ? 'processing' : 'uploading'}
      className={clsx('flex flex-col gap-0.5', className)}
      aria-busy="true"
    >
      <div
        className={clsx(
          'relative w-full overflow-hidden rounded-[10px]',
          MEDIA_LIBRARY_THUMB_ASPECT
        )}
      >
        <Skeleton className={MEDIA_LIBRARY_THUMB_FILL} />
        <span className="absolute inset-0 grid place-items-center font-mono text-[13px] font-[600] tabular-nums text-pqText">
          {upload.processing ? t('processing', 'Processing') : `${upload.percent}%`}
        </span>
        {!upload.processing && upload.percent < 100 && (
          <button
            type="button"
            onClick={onCancel}
            aria-label={t('cancel_upload', 'Cancel upload')}
            title={t('cancel_upload', 'Cancel upload')}
            className="absolute top-[6px] end-[6px] grid size-[28px] place-items-center rounded-full bg-black/65 text-white backdrop-blur-[2px] hover:bg-black/80"
          >
            <CloseIcon size={16} aria-hidden="true" />
          </button>
        )}
      </div>
      <div className="truncate px-[2px] text-[12px] text-pqSoft">{upload.name}</div>
    </div>
  );
};

/** The tick on a file chosen for Delete selected on /media. */
const BulkCheck: FC<{ picked: boolean; compact?: boolean }> = ({
  picked,
  compact,
}) => (
  <span
    data-pq="media-bulk-check"
    aria-hidden
    className={clsx(
      'absolute z-[101] grid place-items-center rounded-full shadow-[0_1px_3px_rgba(0,0,0,0.45)]',
      compact
        ? 'inset-0 m-auto size-[18px]'
        : 'top-[8px] start-[8px] size-[24px]',
      picked
        ? 'bg-pqBrand text-pqOnBrand'
        : 'bg-black/45 text-transparent outline outline-[1.5px] -outline-offset-[1.5px] outline-white/90'
    )}
  >
    <svg viewBox="0 0 24 24" width={compact ? 10 : 12} height={compact ? 10 : 12} fill="none">
      <path
        d="M5.5 12.5 10 17l8.5-9"
        stroke="currentColor"
        strokeWidth="2.4"
        strokeLinecap="round"
        strokeLinejoin="round"
      />
    </svg>
  </span>
);

export const MediaBox: FC<{
  setMedia: (
    params: {
      id: string;
      path: string;
      thumbnail?: string;
      aiGenerated?: boolean;
    }[]
  ) => void;
  /** Already on the post — shown selected; cannot be re-added. */
  attachedMedia?: Array<{ id: string; path: string }>;
  standalone?: boolean;
  // image-static: jpeg and png only, what a video thumbnail can be
  type?: 'image' | 'image-static' | 'video';
  closeModal: () => void;
}> = ({ type, standalone, setMedia, attachedMedia, closeModal }) => {
  const [page, setPage] = useState(0);
  const [tab, setTab] = useState<'all' | 'image' | 'video'>(
    type === 'image-static' ? 'image' : type ?? 'all'
  );
  const [view, setView] = useState<'grid' | 'list'>('grid');
  const [lightbox, setLightbox] = useState<MediaRow | null>(null);
  const [menuMedia, setMenuMedia] = useState<MediaRow | null>(null);
  const menuOpen = !!menuMedia;
  const { formatDate } = useDateFormat();
  const { referenceRef: menuTriggerRef, floatingRef: menuFloatingRef } =
    useAnchoredPopover<HTMLButtonElement, HTMLDivElement>(menuOpen, 'end');
  // Standalone and unrestricted pickers use All/Images/Video. A `type` prop
  // from the composer locks the library to that media kind.
  const activeType = type ?? (tab === 'all' ? undefined : tab);
  const fetch = useFetch();
  const modals = useModals();
  const toaster = useToaster();
  const t = useT();
  const { mobile, touch } = useViewport();
  const { disableImageCompression } = useVariables();
  // What the uploader takes (maxImageUploadMb): an image it compresses first
  // up to 30 MB, any other up to the server's 10 MB, a video up to 1 GB.
  const sizeLimits = disableImageCompression
    ? t(
        'media_size_limits_no_compression',
        'Images up to 10 MB, videos up to 1 GB'
      )
    : t(
        'media_size_limits',
        'Images up to 30 MB (GIFs up to 10 MB), videos up to 1 GB'
      );
  const uploaderRef = useRef<HTMLInputElement>(null);
  const mediaDirectory = useMediaDirectory();
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<
    { id: string; path: string; thumbnail?: string; aiGenerated?: boolean }[]
  >([]);
  const [uploads, setUploads] = useState<UploadTile[]>([]);
  // /media only: a selection for deleting several files at once. The picker's
  // `selected` above is what gets added to the post, so the two never mix.
  const [selecting, setSelecting] = useState(false);
  const [bulkSelected, setBulkSelected] = useState<string[]>([]);
  const [bulkDeleting, setBulkDeleting] = useState(false);
  // Escape answers the confirm dialog; it must not also leave selection mode.
  const confirmingRef = useRef(false);
  const attachedIds = useMemo(
    () => new Set((attachedMedia || []).map((m) => m.id)),
    [attachedMedia]
  );

  // The search field's text, and the file name the list is searched for: the
  // second follows the first 300 ms after the last key, and starts the list
  // over from its first page.
  const [search, setSearch] = useState('');
  const [query, setQuery] = useState('');
  const searchInputRef = useRef<HTMLInputElement>(null);
  const applySearch = useDebouncedCallback((value: string) => {
    const next = value.trim();
    if (next === query) return;
    setQuery(next);
    setPage(0);
    // A selection only ever holds files on screen (see changeStandalonePage).
    setBulkSelected([]);
  }, 300);
  const changeSearch = useCallback(
    (value: string) => {
      setSearch(value);
      applySearch(value);
    },
    [applySearch]
  );
  const clearSearch = useCallback(() => {
    setSearch('');
    applySearch('');
    applySearch.flush();
  }, [applySearch]);

  // Filtered by kind on the server, so a page holds 18 files of that kind
  // rather than the kind's share of 18 files of any kind.
  const mediaParams = useMemo(() => {
    const params = new URLSearchParams({ page: String(page + 1) });
    if (activeType) params.set('type', activeType);
    if (query) params.set('search', query);
    return params.toString();
  }, [page, activeType, query]);

  // `customFetch` resolves a 4xx/5xx, so without the check a failed request
  // parsed as an answer with no files and read as an empty library or a
  // search with no match (see use.integration.list.tsx).
  const loadMedia = useCallback(async () => {
    const params = new URLSearchParams(mediaParams);
    const response = await fetch(`/media?${params.toString()}`);
    if (!response.ok) {
      throw new Error('Could not load media');
    }
    return response.json();
  }, [mediaParams, fetch]);

  // The key carries the page, kind and search, so without `keepPreviousData`
  // every page click emptied the grid and unmounted the pager the click had
  // just landed on.
  const { data, mutate, isLoading, error } = useSWR(
    `get-media-${mediaParams}`,
    loadMedia,
    {
      keepPreviousData: true,
    }
  );

  const sourceRows: MediaRow[] = useMemo(() => {
    return (data?.results || []) as MediaRow[];
  }, [data]);

  // The server already filters by kind (`type`); this only hides the other
  // kind's rows that keepPreviousData shows until the new answer is in.
  const visibleMedia: MediaRow[] = useMemo(() => {
    return sourceRows.filter((f) => {
      const video = isVideoMedia(f);
      if (activeType === 'video' && !video) return false;
      if (activeType === 'image' && video) return false;
      // an allow-list: older webp or bmp files would fail as a thumbnail
      if (
        activeType === 'image-static' &&
        !['jpg', 'jpeg', 'png'].some((ext) => hasExtension(f.path, ext))
      ) {
        return false;
      }
      return true;
    });
  }, [sourceRows, activeType]);

  const uppy = useUppyUploader({
    allowedFileTypes:
      type == 'image'
        ? 'image/*'
        : type == 'image-static'
        ? 'image/jpeg,image/png'
        : type == 'video'
        ? 'video/mp4'
        : 'image/*,video/mp4',
    onUploadSuccess: async (arr) => {
      // A new file the search would hide is still one to see (and, in the
      // picker, the one just picked), so an upload ends the search.
      clearSearch();
      await mutate();
      setUploads([]);
      const uploaded = Array.isArray(arr) ? arr.length : 0;
      if (uploaded > 0) {
        toaster.show(
          uploaded === 1
            ? t('media_upload_complete_one', '1 file uploaded.')
            : t('media_upload_complete', '{{count}} files uploaded.').replace(
                '{{count}}',
                String(uploaded)
              ),
          { kind: 'success', title: t('upload_complete', 'Upload complete') }
        );
      }
      if (standalone) {
        setBulkSelected([]);
        setPage(0);
        return;
      }
      // Auto-select fresh uploads (no hard picker cap — matches origin/main).
      setSelected((prevSelected) => {
        const fresh = (
          arr as Array<{ id: string; path: string; thumbnail?: string }>
        ).filter(
          (a: { id: string; path: string }) =>
            !attachedIds.has(a.id) &&
            !prevSelected.some((p) => p.id === a.id)
        );
        return [
          ...prevSelected,
          ...fresh.map((a: { id: string; path: string; thumbnail?: string }) => ({
            id: a.id,
            path: a.path,
            ...(a.thumbnail ? { thumbnail: a.thumbnail } : {}),
          })),
        ];
      });
    },
    onStart: () => setLoading(true),
    onEnd: () => setLoading(false),
  });

  // The uploader instance is fixed for the box's life, so its events are
  // listened to here rather than through callbacks it would close over once.
  useEffect(() => {
    const added = (file: { id: string; name?: string }) =>
      setUploads((list) => [
        ...list.filter((u) => u.id !== file.id),
        { id: file.id, name: file.name || '', percent: 0 },
      ]);
    const progress = (
      file: { id: string } | undefined,
      state: { bytesUploaded?: number; bytesTotal?: number | null }
    ) =>
      file &&
      setUploads((list) =>
        list.map((u) =>
          u.id === file.id
            ? {
                ...u,
                percent: Math.min(
                  99,
                  Math.round(
                    ((state?.bytesUploaded || 0) / (state?.bytesTotal || 1)) * 100
                  )
                ),
              }
            : u
        )
      );
    const removed = (file: { id: string }) =>
      setUploads((list) => list.filter((u) => u.id !== file.id));
    const cleared = () => setUploads([]);
    // The bytes are in; a video then waits on the server's conversion.
    const uploaded = (file: { id: string } | undefined) =>
      file &&
      setUploads((list) => list.map((u) => (u.id === file.id ? { ...u, percent: 100 } : u)));
    const processing = (file: { id: string } | undefined) =>
      file &&
      setUploads((list) =>
        list.map((u) => (u.id === file.id ? { ...u, processing: true } : u))
      );
    uppy.on('file-added', added);
    uppy.on('upload-progress', progress);
    uppy.on('upload-success', uploaded);
    uppy.on('postprocess-progress', processing);
    uppy.on('file-removed', removed);
    uppy.on('error', cleared);
    return () => {
      uppy.off('file-added', added);
      uppy.off('upload-progress', progress);
      uppy.off('upload-success', uploaded);
      uppy.off('postprocess-progress', processing);
      uppy.off('file-removed', removed);
      uppy.off('error', cleared);
    };
  }, [uppy]);

  // Removing the file is the whole cancel: the uploader aborts its request,
  // and `file-removed` above takes the tile away.
  const cancelUpload = useCallback(
    (id: string) => () => uppy.removeFile(id),
    [uppy]
  );

  const enqueueFiles = useCallback(
    (files: File[]) => {
      // An upload landing mid-delete would reset the page and the selection
      // under it, so uploads wait for Delete selected to finish.
      if (!files.length || bulkDeleting) return;
      const totalSize = files.reduce((acc, file) => acc + file.size, 0);
      if (totalSize > MAX_UPLOAD_SIZE) {
        toaster.show(
          t(
            'upload_size_limit_exceeded',
            'Upload size limit exceeded. Maximum 1 GB per upload session.'
          ),
          'warning'
        );
        return;
      }
      setLoading(true);
      for (const file of files) {
        uppy.addFile(file);
      }
    },
    [toaster, t, uppy, bulkDeleting]
  );

  const dragAndDrop = useCallback(
    (files: File[]) => {
      enqueueFiles(files);
    },
    [enqueueFiles]
  );

  // Paste files onto the media surface (design: "paste or browse").
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      // Already taken by whatever it was pasted into, such as the composer's
      // editor open over /media, which uploads the file itself.
      if (e.defaultPrevented) return;
      const items = e.clipboardData?.items;
      if (!items?.length) return;
      const files: File[] = [];
      for (const item of Array.from(items)) {
        if (item.kind === 'file') {
          const file = item.getAsFile();
          if (file) files.push(file);
        }
      }
      if (files.length) {
        e.preventDefault();
        enqueueFiles(files);
      }
    };
    document.addEventListener('paste', onPaste);
    return () => document.removeEventListener('paste', onPaste);
  }, [enqueueFiles]);

  const addRemoveSelected = useCallback(
    (media: MediaRow) => () => {
      if (standalone) return;
      if (attachedIds.has(media.id)) {
        toaster.show(
          t(
            'media_already_on_post',
            'This media is already on the post.'
          ),
          'warning'
        );
        return;
      }
      const exists = selected.find((p) => p.id === media.id);
      if (exists) {
        setSelected(selected.filter((f) => f.id !== media.id));
        return;
      }
      setSelected([
        ...selected,
        {
          id: media.id,
          path: media.path,
          // Made by one of our generators: the composer ticks the
          // platform's "Made with AI" label when it is attached.
          ...(media.aiGenerated ? { aiGenerated: true } : {}),
        },
      ]);
    },
    [selected, standalone, toaster, t, attachedIds]
  );

  const addMedia = useCallback(async () => {
    if (standalone) return;
    const real = selected.filter((s) => !attachedIds.has(s.id));
    if (real.length === 0) return;
    setMedia(real);
    closeModal();
    modals.closeCurrent();
  }, [selected, standalone, setMedia, modals, attachedIds, closeModal]);

  const addToUpload = useCallback(
    (e: ChangeEvent<HTMLInputElement>) => {
      enqueueFiles(Array.from(e.target.files || []));
      e.target.value = '';
    },
    [enqueueFiles]
  );

  const openLightbox = useCallback(
    (media: MediaRow) => (e?: React.MouseEvent) => {
      e?.stopPropagation();
      setMenuMedia(null);
      setLightbox(media);
    },
    []
  );

  const deleteImage = useCallback(
    (media: MediaRow) => async (e?: React.MouseEvent) => {
      e?.stopPropagation();
      setMenuMedia(null);
      if (
        !(await deleteDialog(
          t(
            'are_you_sure_you_want_to_delete_the_image',
            'Are you sure you want to delete the image?'
          )
        ))
      ) {
        return;
      }
      const res = await fetch(`/media/${media.id}`, { method: 'DELETE' });
      if (!res.ok) {
        toaster.show(
          t('something_went_wrong', 'Something went wrong'),
          'warning'
        );
        return;
      }
      setLightbox(null);
      setSelected((prev) => prev.filter((s) => s.id !== media.id));
      mutate();
      toaster.show(t('media_deleted', 'Media deleted'), 'success');
    },
    [mutate, fetch, toaster, t]
  );

  const toggleBulkSelected = useCallback(
    (media: MediaRow) => (e?: React.MouseEvent) => {
      e?.stopPropagation();
      setBulkSelected((prev) =>
        prev.includes(media.id)
          ? prev.filter((id) => id !== media.id)
          : [...prev, media.id]
      );
    },
    []
  );

  const stopSelecting = useCallback(() => {
    setSelecting(false);
    setBulkSelected([]);
  }, []);

  // The same DELETE /media/:id the single delete sends, once per file, three
  // at a time. Files that fail stay selected so the next try is one click.
  // /media deletes its own selection. The composer's picker deletes the files
  // picked to add, as upstream's does on a phone, where no tile has a hover.
  const deleteSelected = useCallback(async () => {
    const ids = standalone ? bulkSelected : selected.map((media) => media.id);
    if (!ids.length || bulkDeleting) return;
    confirmingRef.current = true;
    const confirmed = await deleteDialog(
        ids.length === 1
          ? t(
              'are_you_sure_you_want_to_delete_the_image',
              'Are you sure you want to delete the image?'
            )
          : t(
              'are_you_sure_you_want_to_delete_n_media',
              'Are you sure you want to delete these {{count}} files?',
              { count: ids.length }
            )
    ).finally(() => {
      confirmingRef.current = false;
    });
    if (!confirmed) {
      return;
    }
    setBulkDeleting(true);
    const failed: string[] = [];
    try {
      for (let i = 0; i < ids.length; i += 3) {
        const batch = ids.slice(i, i + 3);
        const results = await Promise.all(
          batch.map((id) =>
            fetch(`/media/${id}`, { method: 'DELETE' }).then(
              (res) => res.ok,
              () => false
            )
          )
        );
        batch.forEach((id, j) => {
          if (!results[j]) failed.push(id);
        });
      }
    } finally {
      setBulkDeleting(false);
    }
    const deleted = ids.length - failed.length;
    const result = await mutate().catch((): undefined => undefined);
    // A failed file someone else has deleted meanwhile is gone from the list;
    // kept selected it would be counted, and deleted, out of sight.
    const listed = result
      ? new Set(((result.results || []) as MediaRow[]).map((m) => m.id))
      : undefined;
    const stillSelected = listed
      ? failed.filter((id) => listed.has(id))
      : failed;
    if (standalone) {
      setBulkSelected(stillSelected);
      if (!stillSelected.length) setSelecting(false);
    } else {
      setSelected((prev) => prev.filter((media) => stillSelected.includes(media.id)));
    }
    // Emptying the last page leaves nothing to show on it.
    if (result?.pages && page >= result.pages) {
      setPage(Math.max(0, result.pages - 1));
    }
    if (!deleted) {
      toaster.show(t('something_went_wrong', 'Something went wrong'), 'warning');
      return;
    }
    if (failed.length) {
      toaster.show(
        t(
          'media_delete_partial',
          'Deleted {{deleted}} of {{total}}. The others are still selected, so you can try again.',
          { deleted, total: ids.length }
        ),
        'warning'
      );
      return;
    }
    toaster.show(
      deleted === 1
        ? t('media_deleted', 'Media deleted')
        : t('media_n_deleted', '{{count}} files deleted', { count: deleted }),
      'success'
    );
  }, [
    standalone,
    bulkSelected,
    selected,
    bulkDeleting,
    fetch,
    mutate,
    page,
    toaster,
    t,
  ]);

  useEffect(() => {
    if (!selecting) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || confirmingRef.current || bulkDeleting) return;
      stopSelecting();
    };
    document.addEventListener('keydown', onKeyDown);
    return () => document.removeEventListener('keydown', onKeyDown);
  }, [selecting, bulkDeleting, stopSelecting]);

  // In selection mode a tile is a checkbox: focusable, and Space or Enter
  // toggles it like a click.
  const bulkTileProps = (media: MediaRow, picked: boolean) =>
    selecting
      ? {
          role: 'checkbox' as const,
          'aria-checked': picked,
          'aria-label': media.originalName || media.name || undefined,
          tabIndex: 0,
          onKeyDown: (e: React.KeyboardEvent) => {
            if (e.key !== ' ' && e.key !== 'Enter') return;
            e.preventDefault();
            toggleBulkSelected(media)();
          },
        }
      : {};

  const downloadMedia = useCallback(
    (media: MediaRow) => () => {
      const url = mediaDirectory.set(media.path);
      window.open(url, '_blank', 'noopener,noreferrer');
    },
    [mediaDirectory]
  );

  const openAltText = useCallback(
    (media: MediaRow) => (e?: React.MouseEvent) => {
      e?.stopPropagation();
      setMenuMedia(null);
      modals.openModal({
        title: t('change_alt_text', 'Change alt text'),
        children: (close) => (
          <MediaComponentInner
            media={media as any}
            onClose={close}
            onSelect={() => {
              mutate();
              close();
            }}
          />
        ),
      });
    },
    [modals, t, mutate]
  );

  const openMenu = useCallback(
    (media: MediaRow) => (e: React.MouseEvent<HTMLButtonElement>) => {
      e.stopPropagation();
      if (menuMedia?.id === media.id) {
        setMenuMedia(null);
        return;
      }
      // Point Floating UI at the clicked ⋯ (many tiles share one popover).
      menuTriggerRef.current = e.currentTarget;
      setMenuMedia(media);
    },
    [menuMedia, menuTriggerRef]
  );

  const brandUploadBtn = (size: 'page' | 'picker' = 'page') => (
    <button
      type="button"
      disabled={loading || bulkDeleting}
      onClick={() => uploaderRef.current?.click()}
      className={clsx(
        'relative flex shrink-0 cursor-pointer items-center gap-[7px] bg-pqBrand font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover disabled:opacity-70',
        size === 'picker'
          ? 'h-[44px] rounded-[8px] px-[18px] text-[14px]'
          : touch
            ? 'h-[44px] rounded-pqSm px-[16px] ps-[14px] text-[13.5px]'
            : 'h-[36px] rounded-pqSm px-[14px] ps-[12px] text-[13px]'
      )}
    >
      {loading ? (
        <div className="absolute left-1/2 top-1/2 -translate-x-1/2 -translate-y-1/2 text-pqOnBrand">
          <Spinner width={16} height={16} />
        </div>
      ) : (
        <UploadArrowIcon />
      )}
      <span className={loading ? 'invisible' : undefined}>
        {t('upload', 'Upload')}
      </span>
    </button>
  );

  const fileInput = (
    <input
      type="file"
      ref={uploaderRef}
      onChange={addToUpload}
      className="hidden"
      multiple={true}
      accept={
        type == 'image'
          ? 'image/*'
          : type == 'image-static'
          ? 'image/jpeg,image/png'
          : type == 'video'
          ? 'video/mp4,video/quicktime,.mov'
          : 'image/*,video/mp4,video/quicktime,.mov'
      }
    />
  );

  // Keep Dashboard mounted for progress, but collapse height when idle so it
  // never leaves a blank strip between the filter row and the gallery.
  // LOOK: light progress strip (design uploaderOpen), not a dark status chrome.
  const uppyBar = (
    <div
      className={clsx(
        'pointer-events-none relative w-full overflow-hidden transition-[height,margin]',
        loading ? 'mb-[8px] mt-[2px] h-[40px]' : 'm-0 h-0'
      )}
      aria-hidden={!loading}
      aria-live="polite"
    >
      <div
        className={clsx(
          'uppyChange absolute left-0 h-[40px] w-full overflow-hidden rounded-pqSm bg-pqSettings px-[10px]',
          loading && 'animate-pqFadeDown'
        )}
      >
        <UppyProgress
          height={40}
          uppy={uppy}
          id={`uploader-${standalone ? 'page' : 'picker'}`}
        />
      </div>
    </div>
  );

  const viewToggle = (
    <div className="flex shrink-0 items-center gap-[2px] rounded-pqSm bg-pqSettings p-[3px]">
      <button
        type="button"
        data-media-view="grid"
        title={t('grid', 'Grid')}
        onClick={() => setView('grid')}
        className={clsx(
          'grid h-[26px] w-[28px] place-items-center rounded-[6px]',
          view === 'grid'
            ? 'bg-pqInner text-pqText'
            : 'bg-transparent text-pqSoft hover:text-pqText'
        )}
      >
        <GridIcon />
      </button>
      <button
        type="button"
        data-media-view="list"
        title={t('list', 'List')}
        onClick={() => setView('list')}
        className={clsx(
          'grid h-[26px] w-[28px] place-items-center rounded-[6px]',
          view === 'list'
            ? 'bg-pqInner text-pqText'
            : 'bg-transparent text-pqSoft hover:text-pqText'
        )}
      >
        <ListIcon />
      </button>
    </div>
  );

  // A selection only ever holds files on screen, so Delete selected never
  // removes one the user cannot see.
  const changeStandalonePage = useCallback((next: number) => {
    setBulkSelected([]);
    setPage(next);
  }, []);

  // The lightbox walks the files on screen, then turns the page: going
  // forward from a page's last file opens the next page's first file once it
  // has arrived (its last one, going back).
  const [lightboxTurn, setLightboxTurn] = useState<{
    dir: 1 | -1;
    from: number;
  } | null>(null);
  const lightboxIndex = lightbox
    ? visibleMedia.findIndex((m) => m.id === lightbox.id)
    : -1;
  const lastPage = (data?.pages || 1) - 1;

  const stepLightbox = useCallback(
    (dir: 1 | -1) => () => {
      if (lightboxTurn || lightboxIndex === -1) return;
      const row = visibleMedia[lightboxIndex + dir];
      if (row) {
        setLightbox(row);
        return;
      }
      if (page + dir < 0 || page + dir > lastPage) return;
      setLightboxTurn({ dir, from: page });
      changeStandalonePage(page + dir);
    },
    [
      lightboxTurn,
      lightboxIndex,
      visibleMedia,
      page,
      lastPage,
      changeStandalonePage,
    ]
  );

  useEffect(() => {
    if (!lightboxTurn) return;
    // Closed while the page was on its way.
    if (!lightbox) {
      setLightboxTurn(null);
      return;
    }
    if (isLoading) return;
    // A failed fetch leaves the previous page's rows in `visibleMedia`.
    const row =
      !error &&
      visibleMedia[lightboxTurn.dir === 1 ? 0 : visibleMedia.length - 1];
    if (row) {
      setLightboxTurn(null);
      setLightbox(row);
      return;
    }
    // A page with nothing to step to (an empty answer), keep going; with
    // nothing further, go back to the page the open file is on.
    const next = page + lightboxTurn.dir;
    if (error || next < 0 || next > lastPage) {
      setLightboxTurn(null);
      changeStandalonePage(lightboxTurn.from);
      return;
    }
    changeStandalonePage(next);
  }, [
    lightboxTurn,
    lightbox,
    isLoading,
    error,
    visibleMedia,
    page,
    lastPage,
    changeStandalonePage,
  ]);

  const hasPrevMedia =
    lightboxIndex !== -1 && (lightboxIndex > 0 || page > 0);
  const hasNextMedia =
    lightboxIndex !== -1 &&
    (lightboxIndex < visibleMedia.length - 1 || page < lastPage);

  const standaloneFilterTabs = (
    <div className="flex items-center gap-[3px] rounded-pqSm bg-pqSettings p-[3px]">
      {(
        [
          ['all', t('all', 'All')],
          ['image', t('images', 'Images')],
          ['video', t('video', 'Video')],
        ] as const
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          data-media-tab={value}
          disabled={bulkDeleting}
          onClick={() => {
            setBulkSelected([]);
            setTab(value);
            setPage(0);
          }}
          className={clsx(
            'rounded-[6px] px-[11px] text-[12.5px] transition-colors',
            touch ? 'h-[44px] min-h-[44px] px-[14px]' : 'h-[26px]',
            tab === value
              ? 'bg-pqInner font-[600] text-pqText'
              : 'font-[500] text-pqMuted hover:text-pqText'
          )}
        >
          {label}
        </button>
      ))}
    </div>
  );

  // "Search by file name". /media (design pagesVals isMedia): the settings
  // search's field, the glyph inside, 210px in the toolbar. The picker
  // (design libraryOpen): a full-width 44px field on `--bg` at the head of
  // the sheet, beside Upload, without the glyph.
  const searchField = (size: 'page' | 'picker') => (
    <label
      className={clsx(
        'relative block',
        size === 'picker'
          ? 'min-w-[180px] flex-1'
          : mobile
          ? 'w-full shrink-0'
          : 'w-[210px] shrink-0'
      )}
    >
      <span className="sr-only">
        {t('search_media_by_name', 'Search by file name')}
      </span>
      {size === 'page' && (
        <svg
          viewBox="0 0 24 24"
          width="15"
          height="15"
          fill="none"
          aria-hidden="true"
          className="pointer-events-none absolute start-[10px] top-1/2 -translate-y-1/2 text-pqSoft"
        >
          <path
            d="M17 17l4 4M18 11a7 7 0 1 1-14 0 7 7 0 0 1 14 0Z"
            stroke="currentColor"
            strokeWidth="1.8"
            strokeLinecap="round"
          />
        </svg>
      )}
      <input
        ref={searchInputRef}
        type="text"
        data-pq="media-search"
        value={search}
        maxLength={200}
        // Searching moves the page and the selection a bulk delete is
        // working through, so it waits, like the tabs.
        disabled={bulkDeleting}
        onChange={(e) => changeSearch(e.target.value)}
        onKeyDown={(e) => {
          if (e.key === 'Enter') applySearch.flush();
        }}
        placeholder={t('search_media_by_name', 'Search by file name')}
        className={clsx(
          'w-full text-pqText shadow-[inset_0_0_0_1px_var(--border)] outline-none transition-shadow placeholder:text-pqSoft focus:shadow-[inset_0_0_0_1px_var(--brand)] focus-visible:!outline-none disabled:opacity-50',
          size === 'picker'
            ? 'h-[44px] rounded-[10px] bg-pqBg ps-[14px]'
            : 'rounded-pqSm bg-pqInner ps-[31px]',
          search ? 'pe-[44px]' : size === 'picker' ? 'pe-[14px]' : 'pe-[12px]',
          size === 'page' && (touch ? 'h-[44px]' : 'h-[36px]'),
          touch ? 'text-[16px]' : size === 'picker' ? 'text-[14px]' : 'text-[13px]'
        )}
      />
      {!!search && (
        <button
          type="button"
          onClick={() => {
            clearSearch();
            searchInputRef.current?.focus();
          }}
          disabled={bulkDeleting}
          aria-label={t('clear_search', 'Clear search')}
          className={clsx(
            'absolute top-1/2 grid -translate-y-1/2 place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText',
            touch || size === 'picker'
              ? 'end-0 size-[44px]'
              : 'end-[2px] size-[32px]'
          )}
        >
          <svg
            viewBox="0 0 24 24"
            width="13"
            height="13"
            fill="none"
            aria-hidden="true"
          >
            <path
              d="M6 6l12 12M18 6 6 18"
              stroke="currentColor"
              strokeWidth="2"
              strokeLinecap="round"
            />
          </svg>
        </button>
      )}
    </label>
  );

  // A failed request is not an empty library: the empty states wait for an
  // answer, and the rows keepPreviousData still holds belong to another
  // query, so the grid gives way to the error.
  const showLoadError = !!error && !isLoading;
  const showEmptyState =
    !isLoading && !error && visibleMedia.length === 0 && uploads.length === 0;
  // An empty answer to a search says nothing about the library itself.
  const showNoMatches = showEmptyState && !!query;

  // The search dialog's error state (search.posts.modal.tsx).
  const loadError = (
    <div role="status" data-pq="media-load-error">
      <EmptyState
        title={t('something_went_wrong', 'Something went wrong')}
        action={
          <button
            type="button"
            onClick={() => mutate()}
            className={clsx(
              'rounded-pqSm px-[14px] text-[13px] font-[500] text-pqText shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover',
              touch ? 'h-[44px]' : 'h-[34px]'
            )}
          >
            {t('try_again', 'Try again')}
          </button>
        }
      />
    </div>
  );

  const noMatches = (size: 'page' | 'picker') => (
    <div
      data-pq="media-no-matches"
      className={clsx(
        'flex flex-col items-center gap-[14px] text-center',
        size === 'page' ? 'py-[48px]' : 'py-[32px]'
      )}
    >
      <NoChannelsArt
        className={clsx('h-auto', size === 'page' ? 'w-[200px]' : 'w-[160px]')}
      />
      <div
        className={clsx(
          'max-w-[300px] font-[600] text-pqText',
          size === 'page' ? 'text-[18px]' : 'text-[15px]'
        )}
      >
        {t('no_media_match_search', 'No media matches your search')}
      </div>
      <button
        type="button"
        onClick={clearSearch}
        className={clsx(
          'mt-[2px] rounded-pqSm px-[16px] text-[13.5px] font-[600] text-pqText shadow-[inset_0_0_0_1px_var(--border)] transition-colors hover:bg-pqHover',
          touch ? 'h-[44px] min-h-[44px] px-[18px]' : 'h-[36px]'
        )}
      >
        {t('clear_search', 'Clear search')}
      </button>
    </div>
  );

  // --- Standalone /media page (design pagesVals isMedia) -------------------
  if (standalone) {
    return (
      <DropFiles
        disabled={loading || bulkDeleting}
        noClick
        brandOverlay
        className="relative flex min-h-0 flex-1 flex-col overflow-y-auto bg-pqInner px-[22px] pt-[22px] pb-[28px] mobile:px-[14px]"
        onDrop={dragAndDrop}
      >
        {fileInput}
        <div className="mx-auto flex w-full max-w-[980px] flex-col gap-[10px] pe-[14px]">
          {/* Import first, Upload last (owner): the primary action holds the
              trailing edge, which is also where the design ends this toolbar. */}
          <div className="flex flex-wrap items-center justify-end gap-[10px]">
            <ThirdPartyMediaLibrary size="page" onImported={() => mutate()} />
            {brandUploadBtn('page')}
          </div>

          {uppyBar}

          <div className="flex flex-col gap-[10px]">
            {!mobile && (
            <button
              type="button"
              disabled={loading || bulkDeleting}
              onClick={() => uploaderRef.current?.click()}
              className={clsx(
                'flex w-full shrink-0 cursor-pointer flex-col items-center justify-center gap-[10px] rounded-[16px] border-[1.5px] border-dashed bg-pqBrandFaint px-[20px] py-[26px] font-inherit transition-colors hover:border-pqBrand hover:bg-pqBrandSoft disabled:cursor-wait',
                loading ? 'border-pqBrand bg-pqBrandSoft' : 'border-pqBorder'
              )}
            >
              <span
                className={clsx(
                  'grid h-[48px] w-[48px] place-items-center rounded-[15px] bg-pqBrand text-pqOnBrand shadow-pqE2',
                  loading && 'pq-loop animate-pulse'
                )}
              >
                {loading ? (
                  <Spinner width={22} height={22} />
                ) : (
                  <svg viewBox="0 0 24 24" width="23" height="23" fill="none">
                    <path
                      d="M12 16V4M7.5 8.5 12 4l4.5 4.5M4 20h16"
                      stroke="currentColor"
                      strokeWidth="1.9"
                      strokeLinecap="round"
                      strokeLinejoin="round"
                    />
                  </svg>
                )}
              </span>
              <span className="flex flex-col items-center gap-[4px]">
                <span className="text-[15px] font-[600] text-pqText">
                  {loading
                    ? t('uploading_media', 'Uploading media…')
                    : t(
                        'drop_files_here_paste_or_browse',
                        'Drop files here, paste or browse'
                      )}
                </span>
                <span className="text-[12.5px] text-pqMuted">
                  {loading
                    ? t(
                        'upload_progress_keep_open',
                        'Keep this window open until the upload finishes'
                      )
                    : sizeLimits}
                </span>
              </span>
            </button>
            )}

            {/* Filters + view — under drop zone, above gallery (owner) */}
            {/* The trailing group wraps as one and keeps to the end edge, so a
                phone (or a long German or Russian label) breaks the row
                cleanly instead of stranding a spacer. */}
            <div className="flex flex-wrap items-center gap-[10px]">
              {standaloneFilterTabs}
              {/* Phones: the search takes a row of its own under the tabs. */}
              {mobile && searchField('page')}
              <div className="ms-auto flex flex-wrap items-center justify-end gap-[10px]">
              {!mobile && searchField('page')}
              <span
                data-pq="media-selected-count"
                aria-live="polite"
                className="whitespace-nowrap text-[12.5px] tabular-nums text-pqMuted empty:hidden"
              >
                {selecting
                  ? t('media_n_selected', '{{count}} selected', {
                      count: bulkSelected.length,
                    })
                  : ''}
              </span>
              {(selecting || visibleMedia.length > 0) && (
                <div className="flex items-center gap-[3px] rounded-pqSm bg-pqSettings p-[3px]">
                  {selecting ? (
                    <>
                      <button
                        type="button"
                        data-pq="media-delete-selected"
                        onClick={deleteSelected}
                        disabled={!bulkSelected.length || bulkDeleting}
                        className={clsx(
                          'relative whitespace-nowrap rounded-[6px] px-[11px] text-[12.5px] font-[600] text-pqDanger transition-colors hover:bg-pqInner disabled:cursor-not-allowed disabled:opacity-50',
                          touch ? 'h-[44px] min-h-[44px] px-[14px]' : 'h-[26px]'
                        )}
                      >
                        {bulkDeleting && (
                          <span className="absolute inset-0 grid place-items-center">
                            <Spinner width={14} height={14} />
                          </span>
                        )}
                        <span className={bulkDeleting ? 'invisible' : undefined}>
                          {t('delete_selected', 'Delete selected')}
                        </span>
                      </button>
                      <button
                        type="button"
                        onClick={stopSelecting}
                        disabled={bulkDeleting}
                        className={clsx(
                          'whitespace-nowrap rounded-[6px] px-[11px] text-[12.5px] font-[500] text-pqMuted transition-colors hover:text-pqText disabled:opacity-50',
                          touch ? 'h-[44px] min-h-[44px] px-[14px]' : 'h-[26px]'
                        )}
                      >
                        {t('cancel', 'Cancel')}
                      </button>
                    </>
                  ) : (
                    <button
                      type="button"
                      data-pq="media-select"
                      onClick={() => {
                        setMenuMedia(null);
                        setSelecting(true);
                      }}
                      className={clsx(
                        'whitespace-nowrap rounded-[6px] px-[11px] text-[12.5px] font-[500] text-pqMuted transition-colors hover:text-pqText',
                        touch ? 'h-[44px] min-h-[44px] px-[14px]' : 'h-[26px]'
                      )}
                    >
                      {t('select', 'Select')}
                    </button>
                  )}
                </div>
              )}
              {viewToggle}
              </div>
            </div>

              {showLoadError ? (
                loadError
              ) : showNoMatches ? (
                noMatches('page')
              ) : showEmptyState ? (
                <div className="flex flex-col items-center gap-[14px] px-0 py-[48px] text-center">
                  <NoChannelsArt className="h-auto w-[200px]" />
                  <div className="flex max-w-[300px] flex-col gap-[6px]">
                    <div className="text-[18px] font-[600] text-pqText">
                      {t('nothing_here_yet', 'Nothing here yet')}
                    </div>
                    <div className="text-[13.5px] leading-[1.55] text-pqMuted text-balance">
                      {mobile
                        ? sizeLimits
                        : t(
                            'upload_images_or_video_or_drag',
                            'Upload images or video, or drag files straight onto this page. Up\u00a0to 1 GB per upload.'
                          )}
                    </div>
                  </div>
                  <button
                    type="button"
                    disabled={loading}
                    onClick={() => uploaderRef.current?.click()}
                    className={clsx(
                      'mt-[2px] rounded-pqSm bg-pqBrand px-[16px] text-[13.5px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover disabled:opacity-70',
                      touch ? 'h-[44px] min-h-[44px] px-[18px]' : 'h-[36px]'
                    )}
                  >
                    {t('upload_media', 'Upload media')}
                  </button>
                </div>
              ) : (
                <>
                {isLoading && !data && (
                  <div className={clsx(
                    'grid gap-x-[14px] gap-y-[14px]',
                    mobile
                      ? 'grid-cols-[repeat(auto-fill,minmax(140px,1fr))]'
                      : 'grid-cols-[repeat(auto-fill,minmax(168px,1fr))]'
                  )}>
                    {[...new Array(8)].map((_, i) => (
                      <Skeleton
                        key={i}
                        className={clsx(
                          MEDIA_LIBRARY_THUMB_ASPECT,
                          'rounded-[10px]'
                        )}
                      />
                    ))}
                  </div>
                )}

                {view === 'grid' && (
                  <div
                    className={clsx(
                      'grid items-start gap-x-[14px] gap-y-[14px]',
                      bulkDeleting && 'pointer-events-none',
                      mobile
                        ? 'grid-cols-[repeat(auto-fill,minmax(140px,1fr))]'
                        : 'grid-cols-[repeat(auto-fill,minmax(168px,1fr))]'
                    )}
                    data-pq="media-grid"
                  >
                    {uploads.map((upload) => (
                      <UploadingTile
                        key={upload.id}
                        upload={upload}
                        onCancel={cancelUpload(upload.id)}
                      />
                    ))}
                    {visibleMedia.map((media) => {
                      const menuOpenForItem = menuMedia?.id === media.id;
                      const bulkPicked =
                        selecting && bulkSelected.includes(media.id);
                      return (
                      <div
                        key={media.id}
                        data-ci="1"
                        onClick={
                          selecting
                            ? toggleBulkSelected(media)
                            : openLightbox(media)
                        }
                        {...bulkTileProps(media, bulkPicked)}
                        className="group flex cursor-pointer flex-col gap-0.5 rounded-[10px] outline-none focus-visible:ring-2 focus-visible:ring-pqBrand"
                      >
                        <div
                          className={clsx(
                            'relative w-full overflow-hidden rounded-[10px] bg-pqSettings outline transition-[outline-color] group-hover:outline-pqBrand',
                            // Inside the tile, so the ring is not clipped.
                            bulkPicked
                              ? 'outline-2 -outline-offset-2 outline-pqBrand'
                              : 'outline-1 -outline-offset-1 outline-pqBorder',
                            MEDIA_LIBRARY_THUMB_ASPECT
                          )}
                        >
                          <MediaThumb
                            media={media}
                            className={MEDIA_LIBRARY_THUMB_FILL}
                          />
                          {isVideoMedia(media) && (
                            <span className="absolute bottom-[7px] end-[7px] flex h-[19px] items-center gap-[4px] rounded-[5px] bg-black/72 px-[6px] text-[10px] font-[600] tabular-nums text-white">
                              {media.duration || t('video', 'Video')}
                            </span>
                          )}
                          {selecting && <BulkCheck picked={bulkPicked} />}
                          {!selecting && (
                          <div
                            data-ci-actions="1"
                            className={clsx(
                              'absolute top-[6px] end-[6px] transition-opacity',
                              menuOpenForItem
                                ? 'opacity-100'
                                : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                            )}
                          >
                            <button
                              type="button"
                              onClick={openMenu(media)}
                              title={t('more', 'More')}
                              className="grid size-[28px] place-items-center rounded-full bg-black/65 text-white backdrop-blur-[2px] hover:bg-black/80"
                            >
                              <svg
                                viewBox="0 0 24 24"
                                width="16"
                                height="16"
                                fill="none"
                              >
                                <path
                                  d="M12 6.5h.01M12 12h.01M12 17.5h.01"
                                  stroke="currentColor"
                                  strokeWidth="2.4"
                                  strokeLinecap="round"
                                />
                              </svg>
                            </button>
                          </div>
                          )}
                        </div>
                        <div className="flex items-baseline justify-between gap-[8px] px-[2px] text-[11px] leading-[1.35] tabular-nums text-pqMuted">
                          <span className="min-w-0 truncate uppercase">
                            {mediaFormatLabel(media)}
                          </span>
                          <span className="shrink-0">
                            {mediaSizeLabel(media)}
                          </span>
                        </div>
                      </div>
                      );
                    })}
                  </div>
                )}

                {view === 'list' && (
                  <div
                    className={clsx(
                      'flex flex-col',
                      bulkDeleting && 'pointer-events-none'
                    )}
                    data-pq="media-list"
                  >
                    <div className="flex items-center gap-[12px] border-b border-pqLine px-[8px] pb-[9px] pt-[2px] text-[11px] font-[600] uppercase tracking-[0.05em] text-pqSoft">
                      <span className="w-[36px] shrink-0" />
                      <span className="min-w-0 flex-1">
                        {t('alt_text', 'Alt text')}
                      </span>
                      {!mobile && (
                        <>
                      <span className="w-[64px] shrink-0">
                        {t('format', 'Format')}
                      </span>
                      <span className="w-[110px] shrink-0">
                        {t('upload_date', 'Upload date')}
                      </span>
                      <span className="w-[80px] shrink-0 text-end">
                        {t('size', 'Size')}
                      </span>
                        </>
                      )}
                      <span className="w-[36px] shrink-0" />
                    </div>
                    {visibleMedia.map((media) => {
                      const bulkPicked =
                        selecting && bulkSelected.includes(media.id);
                      return (
                      <div
                        key={media.id}
                        data-media-row={media.id}
                        data-ci="1"
                        onClick={
                          selecting
                            ? toggleBulkSelected(media)
                            : openLightbox(media)
                        }
                        {...bulkTileProps(media, bulkPicked)}
                        className={clsx(
                          'group flex min-h-[44px] cursor-pointer items-center gap-[12px] rounded-pqSm border-b border-pqLine p-[8px] outline-none hover:bg-pqHover focus-visible:ring-2 focus-visible:ring-pqBrand',
                          bulkPicked && 'bg-pqBrandFaint'
                        )}
                      >
                        <span className="relative grid h-[36px] w-[36px] shrink-0 place-items-center overflow-hidden rounded-[8px] bg-pqSettings outline outline-1 outline-pqBorder -outline-offset-1">
                          <MediaThumb media={media} />
                          {selecting && <BulkCheck picked={bulkPicked} compact />}
                        </span>
                        <span className="min-w-0 flex-1 truncate text-[13px] text-pqText">
                          {media.alt?.trim()
                            ? media.alt
                            : t('no_alt_text', '—')}
                        </span>
                        {!mobile && (
                          <>
                        <span className="w-[64px] shrink-0 text-[12.5px] uppercase tabular-nums text-pqMuted">
                          {mediaFormatLabel(media)}
                        </span>
                        <span className="w-[110px] shrink-0 text-[12.5px] text-pqMuted">
                          {media.modified ||
                            (media.createdAt
                              ? formatDate(media.createdAt)
                              : '—')}
                        </span>
                        <span className="w-[80px] shrink-0 text-end text-[12.5px] tabular-nums text-pqMuted">
                          {mediaSizeLabel(media)}
                        </span>
                          </>
                        )}
                        <button
                          type="button"
                          onClick={openMenu(media)}
                          disabled={selecting}
                          className="grid h-[28px] w-[28px] shrink-0 place-items-center rounded-[8px] bg-transparent text-pqSoft hover:bg-pqSettings hover:text-pqText disabled:invisible"
                        >
                          <svg
                            viewBox="0 0 24 24"
                            width="16"
                            height="16"
                            fill="none"
                          >
                            <path
                              d="M12 6.5h.01M12 12h.01M12 17.5h.01"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                            />
                          </svg>
                        </button>
                      </div>
                      );
                    })}
                  </div>
                )}

                {(data?.pages || 0) > 1 && (
                  <div
                    aria-disabled={bulkDeleting || undefined}
                    className={clsx(
                      'px-0 pb-[4px] pt-[16px]',
                      bulkDeleting && 'pointer-events-none opacity-50'
                    )}
                  >
                    <Pagination
                      current={page}
                      totalPages={data.pages}
                      setPage={changeStandalonePage}
                    />
                  </div>
                )}
                </>
              )}
            </div>
        </div>

        {menuMedia &&
          createPortal(
            <>
              <div
                className="fixed inset-0 z-[400]"
                onClick={() => setMenuMedia(null)}
              />
              <div
                ref={menuFloatingRef}
                className="z-[401] flex w-[200px] flex-col gap-[2px] rounded-[12px] bg-pqPop p-[6px] shadow-pqE3 shadow-[inset_0_0_0_1px_var(--border)]"
              >
                <button
                  type="button"
                  className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqText hover:bg-pqHover"
                  onClick={openLightbox(menuMedia)}
                >
                  {t('preview', 'Preview')}
                </button>
                <button
                  type="button"
                  className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqText hover:bg-pqHover"
                  onClick={() => {
                    downloadMedia(menuMedia)();
                    setMenuMedia(null);
                  }}
                >
                  {t('download', 'Download')}
                </button>
                <button
                  type="button"
                  className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqText hover:bg-pqHover"
                  onClick={openAltText(menuMedia)}
                >
                  {t('change_alt_text', 'Change alt text')}
                </button>
                <button
                  type="button"
                  className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqWarn hover:bg-pqHover"
                  onClick={deleteImage(menuMedia)}
                >
                  {t('delete', 'Delete')}
                </button>
              </div>
            </>,
            document.body
          )}

        {lightbox && (
          <MediaLightbox
            media={lightbox}
            onClose={() => setLightbox(null)}
            onDownload={downloadMedia(lightbox)}
            onDelete={() => deleteImage(lightbox)()}
            onPrev={hasPrevMedia ? stepLightbox(-1) : undefined}
            onNext={hasNextMedia ? stepLightbox(1) : undefined}
          />
        )}
      </DropFiles>
    );
  }

  const filterTabs = !type ? (
    <div className="flex items-center gap-[3px] rounded-pqSm bg-pqSettings p-[3px]">
      {(
        [
          ['all', t('all', 'All')],
          ['image', t('images', 'Images')],
          ['video', t('video', 'Video')],
        ] as const
      ).map(([value, label]) => (
        <button
          key={value}
          type="button"
          data-media-tab={value}
          onClick={() => {
            setTab(value);
            setPage(0);
          }}
          className={clsx(
            'rounded-[6px] px-[11px] text-[12.5px] transition-colors',
            touch ? 'h-[44px] min-h-[44px] px-[14px]' : 'h-[26px]',
            tab === value
              ? 'bg-pqInner font-[600] text-pqText'
              : 'font-[500] text-pqMuted hover:text-pqText'
          )}
        >
          {label}
        </button>
      ))}
    </div>
  ) : (
    <div className="text-[13px] font-[500] text-pqText">
      {type === 'video' ? t('video', 'Video') : t('images', 'Images')}
    </div>
  );

  // --- Insert-media picker (composer library sheet / design libraryOpen) ---
  // Idle: helper + Upload → filters → gallery → footer. No tall dashed strip
  // (that is /media only). DropFiles is scoped to the toolbar so a drag cover
  // never sits over the thumbs.
  return (
    <div className="flex h-full min-h-0 w-full flex-col gap-[12px]">
      {fileInput}
      <DropFiles
        disabled={loading}
        noClick
        className="flex shrink-0 flex-wrap items-center gap-[10px]"
        onDrop={dragAndDrop}
      >
        {searchField('picker')}
        {/* Same order as /media, so the pair does not trade places between
            the page and this sheet. */}
        <ThirdPartyMediaLibrary size="picker" onImported={() => mutate()} />
        {brandUploadBtn('picker')}
      </DropFiles>

      {uppyBar}

          {/* Gallery fills the sheet under the filters. Desktop min-height is
              two full square rows so the second row is never half-cut. */}
      <div className="flex min-h-0 flex-1 flex-col gap-[8px]">
        <div className="flex shrink-0 flex-wrap items-center gap-[10px]">
          {filterTabs}
          {/* Where /media keeps its Delete selected: beside the filters. */}
          {mobile && selected.length > 0 && (
            <button
              type="button"
              data-pq="media-picker-delete-selected"
              onClick={deleteSelected}
              disabled={bulkDeleting}
              className="relative ms-auto flex h-[44px] shrink-0 items-center justify-center rounded-[10px] px-[8px] text-[13.5px] font-[600] text-pqDanger transition-colors hover:bg-pqHover disabled:cursor-not-allowed disabled:opacity-50"
            >
              {bulkDeleting && (
                <span className="absolute inset-0 grid place-items-center">
                  <Spinner width={14} height={14} />
                </span>
              )}
              <span
                className={clsx(
                  'flex items-center gap-[6px]',
                  bulkDeleting && 'invisible'
                )}
              >
                <TrashIcon size={16} />
                {t('delete_selected', 'Delete selected')}
                <span className="tabular-nums">({selected.length})</span>
              </span>
            </button>
          )}
        </div>

        <div
          className="relative min-h-0 flex-1 overflow-y-auto p-[3px] pe-[4px] overscroll-contain"
          style={!touch ? { minHeight: MEDIA_LIBRARY_TWO_ROW_MIN } : undefined}
        >
          {isLoading && !data && (
            <div className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] gap-x-[14px] gap-y-[12px]">
              {[...new Array(8)].map((_, i) => (
                <div key={i} className="flex flex-col gap-0.5">
                  <Skeleton
                    className={clsx(
                      MEDIA_LIBRARY_THUMB_ASPECT,
                      'rounded-[10px]'
                    )}
                  />
                  <div className="flex justify-between gap-[8px]">
                    <Skeleton className="h-[11px] w-[28%] rounded" />
                    <Skeleton className="h-[11px] w-[34%] rounded" />
                  </div>
                </div>
              ))}
            </div>
          )}
          {showLoadError && loadError}
          {showNoMatches && noMatches('picker')}
          {showEmptyState && !showNoMatches && (
            <div className="flex flex-col items-center gap-[14px] py-[32px] text-center">
              <NoChannelsArt className="h-auto w-[160px]" />
              <div className="flex max-w-[280px] flex-col gap-[6px]">
                <div className="text-[15px] font-[600] text-pqText">
                  {t('nothing_here_yet', 'Nothing here yet')}
                </div>
                <div className="text-[13px] leading-[1.55] text-pqMuted text-balance">
                  {t(
                    'upload_images_or_video_or_drag',
                    'Upload images or video, or drag files straight onto this page. Up\u00a0to 1 GB per upload.'
                  )}
                </div>
              </div>
              <button
                type="button"
                onClick={() => uploaderRef.current?.click()}
                className="h-[34px] rounded-pqSm bg-pqBrand px-[14px] text-[13px] font-[600] text-pqOnBrand transition-colors hover:bg-pqBrandHover"
              >
                {t('upload_media', 'Upload media')}
              </button>
            </div>
          )}
          <div
            className="grid grid-cols-[repeat(auto-fill,minmax(140px,1fr))] items-start gap-x-[14px] gap-y-[12px]"
            data-pq="media-library-grid"
          >
            {uploads.map((upload) => (
              <UploadingTile
                key={upload.id}
                upload={upload}
                onCancel={cancelUpload(upload.id)}
              />
            ))}
            {(showLoadError ? [] : visibleMedia).map((media) => {
              const alreadyOnPost = attachedIds.has(media.id);
              const selectionOrder = selected.findIndex(
                (z) => z.id === media.id
              );
              const isPicked = selectionOrder >= 0;
              const marked = isPicked || alreadyOnPost;
              const menuOpenForItem = menuMedia?.id === media.id;
              return (
                <div
                  key={media.id}
                  onClick={addRemoveSelected(media)}
                  className="group flex cursor-pointer flex-col gap-0.5"
                >
                  <div
                    className={clsx(
                      // Selection chrome: 2px brand border flush on the thumb
                      // edge — no ring-offset halo/gap between image and ring.
                      'relative w-full overflow-hidden rounded-[10px] bg-pqSettings border-2 transition-[border-color]',
                      MEDIA_LIBRARY_THUMB_ASPECT,
                      marked
                        ? 'border-pqBrand'
                        : 'border-pqBorder group-hover:border-pqBrand'
                    )}
                  >
                    <MediaThumb
                      media={media}
                      className={MEDIA_LIBRARY_THUMB_FILL}
                    />
                    {isVideoMedia(media) && !marked && (
                      <span className="absolute bottom-[7px] end-[7px] flex h-[19px] items-center gap-[4px] rounded-[5px] bg-black/72 px-[6px] text-[10px] font-[600] tabular-nums text-white">
                        {media.duration || t('video', 'Video')}
                      </span>
                    )}
                    {marked && (
                      <div
                        data-pq="media-pick-order"
                        className={clsx(
                          'absolute top-[8px] start-[8px] z-[101] grid h-[24px] min-w-[24px] place-items-center rounded-full px-[7px] text-[12px] font-[700] leading-none tabular-nums shadow-[0_1px_3px_rgba(0,0,0,0.45)]',
                          alreadyOnPost && !isPicked
                            ? 'bg-black/75 text-white'
                            : 'bg-pqBrand text-pqOnBrand'
                        )}
                        title={
                          alreadyOnPost && !isPicked
                            ? t(
                                'media_already_on_post',
                                'This media is already on the post.'
                              )
                            : undefined
                        }
                      >
                        {alreadyOnPost && !isPicked ? (
                          <svg
                            viewBox="0 0 24 24"
                            width="12"
                            height="12"
                            fill="none"
                            aria-hidden
                          >
                            <path
                              d="M5.5 12.5 10 17l8.5-9"
                              stroke="currentColor"
                              strokeWidth="2.4"
                              strokeLinecap="round"
                              strokeLinejoin="round"
                            />
                          </svg>
                        ) : (
                          <span aria-hidden>{selectionOrder + 1}</span>
                        )}
                      </div>
                    )}
                    <div
                      className={clsx(
                        'absolute top-[6px] end-[6px] z-[100] transition-opacity',
                        menuOpenForItem
                          ? 'opacity-100'
                          : 'opacity-0 group-hover:opacity-100 focus-within:opacity-100'
                      )}
                    >
                      <button
                        type="button"
                        onClick={openMenu(media)}
                        title={t('more', 'More')}
                        className="grid size-[28px] place-items-center rounded-full bg-black/65 text-white backdrop-blur-[2px] hover:bg-black/80"
                      >
                        <svg
                          viewBox="0 0 24 24"
                          width="16"
                          height="16"
                          fill="none"
                        >
                          <path
                            d="M12 6.5h.01M12 12h.01M12 17.5h.01"
                            stroke="currentColor"
                            strokeWidth="2.4"
                            strokeLinecap="round"
                          />
                        </svg>
                      </button>
                    </div>
                  </div>
                  <div className="flex items-baseline justify-between gap-[8px] px-[2px] text-[11px] leading-[1.35] tabular-nums text-pqMuted">
                    <span className="min-w-0 truncate uppercase">
                      {mediaFormatLabel(media)}
                    </span>
                    <span className="shrink-0">{mediaSizeLabel(media)}</span>
                  </div>
                </div>
              );
            })}
          </div>
        </div>

        {(data?.pages || 0) > 1 && (
          <div className="shrink-0 pt-[4px]">
            <Pagination
              current={page}
              totalPages={data?.pages}
              setPage={setPage}
            />
          </div>
        )}
      </div>
      <div className="flex shrink-0 items-center justify-end gap-[8px] pt-[4px]">
        <button
          type="button"
          onClick={() => {
            closeModal();
            modals.closeCurrent();
          }}
          className="flex h-[44px] cursor-pointer items-center justify-center rounded-[10px] bg-transparent px-[18px] text-[14px] text-pqText shadow-[inset_0_0_0_1px_var(--border)]"
        >
          {t('cancel', 'Cancel')}
        </button>
        <button
          type="button"
          onClick={addMedia}
          disabled={selected.length === 0}
          className="flex h-[44px] cursor-pointer items-center justify-center gap-[8px] rounded-[10px] bg-pqBrand px-[20px] text-[14px] font-[600] text-pqOnBrand disabled:cursor-not-allowed disabled:opacity-80"
        >
          {t('add_selected_media', 'Add selected media')}
          {selected.length > 0 && (
            <span className="tabular-nums opacity-90">
              ({selected.length})
            </span>
          )}
        </button>
      </div>

      {menuMedia &&
        createPortal(
          <>
            <div
              className="fixed inset-0 z-[400]"
              onClick={() => setMenuMedia(null)}
            />
            <div
              ref={menuFloatingRef}
              className="z-[401] flex w-[200px] flex-col gap-[2px] rounded-[12px] bg-pqPop p-[6px] shadow-pqE3 shadow-[inset_0_0_0_1px_var(--border)]"
            >
              <button
                type="button"
                className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqText hover:bg-pqHover"
                onClick={openLightbox(menuMedia)}
              >
                {t('preview', 'Preview')}
              </button>
              <button
                type="button"
                className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqText hover:bg-pqHover"
                onClick={() => {
                  downloadMedia(menuMedia)();
                  setMenuMedia(null);
                }}
              >
                {t('download', 'Download')}
              </button>
              <button
                type="button"
                className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqText hover:bg-pqHover"
                onClick={openAltText(menuMedia)}
              >
                {t('change_alt_text', 'Change alt text')}
              </button>
              <button
                type="button"
                className="rounded-[8px] px-[10px] py-[8px] text-start text-[13px] text-pqWarn hover:bg-pqHover"
                onClick={deleteImage(menuMedia)}
              >
                {t('delete', 'Delete')}
              </button>
            </div>
          </>,
          document.body
        )}

      {lightbox && (
        <MediaLightbox
          media={lightbox}
          onClose={() => setLightbox(null)}
          onDownload={downloadMedia(lightbox)}
          onDelete={() => deleteImage(lightbox)()}
          onPrev={hasPrevMedia ? stepLightbox(-1) : undefined}
          onNext={hasNextMedia ? stepLightbox(1) : undefined}
        />
      )}
    </div>
  );
};

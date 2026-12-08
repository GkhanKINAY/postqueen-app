'use client';

import { FC, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { Input } from '@gitroom/react/form/input';
import { Spinner } from '@gitroom/react/ui/spinner';
import clsx from 'clsx';
import {
  CloseIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
} from '@gitroom/frontend/components/ui/icons';

interface MusicResult {
  id: string;
  title: string;
  artist: string;
  image: string;
  duration: number;
  previewUrl: string;
}

interface SelectedMusic {
  id: string;
  title?: string;
  artist?: string;
  image?: string;
  audio_volume?: number;
  video_volume?: number;
}

const formatDuration = (ms: number) => {
  const seconds = Math.floor(ms / 1000);
  return `${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(
    2,
    '0'
  )}`;
};

const iconButton =
  'grid size-[30px] shrink-0 cursor-pointer place-items-center rounded-[8px] text-pqSoft transition-colors hover:bg-pqHover hover:text-pqText disabled:cursor-default';

export const TikTokMusicSelector: FC<{
  name: string;
  label: string;
  showVolumes: boolean;
  onChange: (event: {
    target: {
      value: SelectedMusic | undefined;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, label, showVolumes } = props;
  const t = useT();
  const { getValues } = useSettings();
  const customFunc = useCustomProviderFunction();
  const [value, setValue] = useState<SelectedMusic | undefined>();
  const [open, setOpen] = useState(false);
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<MusicResult[]>([]);
  const [loading, setLoading] = useState(false);
  const [playingId, setPlayingId] = useState<string>('');
  // The attached track's preview: the stored track has no preview link, so
  // it is looked up again when its play button is pressed.
  const [selectedPreview, setSelectedPreview] = useState<
    '' | 'loading' | 'unavailable'
  >('');
  const unmounted = useRef(false);
  // Bumped when the attached track changes, so a lookup that ends after the
  // track was removed or replaced plays nothing.
  const previewLookup = useRef(0);
  const player = useRef<HTMLAudioElement | undefined>(undefined);

  useEffect(() => {
    const settings = getValues()[name];
    if (settings?.id) {
      setValue(settings);
    }
  }, []);

  const stopPreview = useCallback(() => {
    player.current?.pause();
    player.current = undefined;
    setPlayingId('');
  }, []);

  useEffect(() => {
    unmounted.current = false;
    return () => {
      unmounted.current = true;
      stopPreview();
    };
  }, []);

  const emit = useCallback(
    (newValue: SelectedMusic | undefined) => {
      setValue(newValue);
      onChange({
        target: {
          value: newValue,
          name,
        },
      });
    },
    [onChange, name]
  );

  // The commercial music library trending list has no text search parameter,
  // so the full list is loaded once and the query filters it locally.
  useEffect(() => {
    if (!open || results.length) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    customFunc
      .get('musicSearch')
      .then((list) => {
        if (!cancelled) {
          setResults(Array.isArray(list) ? list : []);
        }
      })
      .catch(() => {
        if (!cancelled) {
          setResults([]);
        }
      })
      .finally(() => {
        if (!cancelled) {
          setLoading(false);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open]);

  const filteredResults = useMemo(() => {
    if (!query) {
      return results;
    }
    const lowerQuery = query.toLowerCase();
    return results.filter(
      (track) =>
        track.title.toLowerCase().indexOf(lowerQuery) > -1 ||
        track.artist.toLowerCase().indexOf(lowerQuery) > -1
    );
  }, [results, query]);

  const togglePreview = useCallback(
    (track: MusicResult) => {
      if (playingId === track.id) {
        stopPreview();
        return;
      }
      stopPreview();
      if (!track.previewUrl) {
        return;
      }
      const newPlayer = new Audio(track.previewUrl);
      newPlayer.onended = () => setPlayingId('');
      // A failing preview URL rejects the play() promise - reset the playing
      // state so the row doesn't show "Stop" while nothing is playing.
      newPlayer.play().catch(() => {
        if (player.current === newPlayer) {
          player.current = undefined;
          setPlayingId('');
        }
      });
      player.current = newPlayer;
      setPlayingId(track.id);
    },
    [playingId, stopPreview]
  );

  const playSelected = useCallback(async () => {
    if (!value?.id) {
      return;
    }
    if (playingId === value.id) {
      stopPreview();
      return;
    }
    const lookup = ++previewLookup.current;
    setSelectedPreview('loading');
    let list = results;
    if (!list.length) {
      try {
        const loaded = await customFunc.get('musicSearch');
        list = Array.isArray(loaded) ? loaded : [];
      } catch (err) {
        list = [];
      }
    }
    if (unmounted.current || lookup !== previewLookup.current) {
      return;
    }
    if (list.length) {
      setResults(list);
    }
    const track = list.find((f) => f.id === value.id);
    if (!track?.previewUrl) {
      setSelectedPreview('unavailable');
      return;
    }
    setSelectedPreview('');
    togglePreview(track);
  }, [value, playingId, results, customFunc, stopPreview, togglePreview]);

  const selectMusic = useCallback(
    (track: MusicResult) => {
      stopPreview();
      previewLookup.current++;
      setSelectedPreview('');
      setOpen(false);
      emit({
        id: track.id,
        title: track.title,
        artist: track.artist,
        image: track.image,
        audio_volume: 50,
        video_volume: 50,
      });
    },
    [emit, stopPreview]
  );

  const removeMusic = useCallback(() => {
    stopPreview();
    previewLookup.current++;
    setSelectedPreview('');
    emit(undefined);
  }, [emit, stopPreview]);

  const changeVolume = useCallback(
    (key: 'audio_volume' | 'video_volume', volume: number) => {
      if (!value) {
        return;
      }
      emit({
        ...value,
        [key]: volume,
      });
    },
    [emit, value]
  );

  return (
    <div className="flex flex-col gap-[6px]">
      <div className="flex items-center gap-[6px] text-[14px] font-[500] text-pqMuted">
        {label}
        <svg
          data-tooltip-id="tooltip"
          data-tooltip-class-name="!max-w-[400px] break-words"
          data-tooltip-content={t(
            'tiktok_music_library_only',
            "Only trending tracks from TikTok's commercial music library can be attached here. Other TikTok sounds are not available."
          )}
          className="shrink-0 cursor-help text-pqSoft"
          xmlns="http://www.w3.org/2000/svg"
          width="14"
          height="14"
          viewBox="0 0 24 24"
          fill="none"
          stroke="currentColor"
          strokeWidth="2"
          strokeLinecap="round"
          strokeLinejoin="round"
          aria-hidden="true"
        >
          <circle cx="12" cy="12" r="10" />
          <path d="M12 16v-4" />
          <path d="M12 8h.01" />
        </svg>
      </div>
      {value?.id ? (
        <div className="flex flex-col gap-[12px] rounded-[10px] bg-pqInner p-[12px] shadow-[inset_0_0_0_1px_var(--border)]">
          <div className="flex items-center gap-[12px]">
            {!!value.image && (
              <img
                src={value.image}
                alt=""
                className="h-[42px] w-[42px] shrink-0 rounded-[8px] object-cover"
              />
            )}
            <div className="flex min-w-0 flex-1 flex-col">
              <div className="truncate text-[14px] text-pqText">
                {value.title}
              </div>
              {!!value.artist && (
                <div className="truncate text-[12px] text-pqSoft">
                  {value.artist}
                </div>
              )}
            </div>
            {selectedPreview === 'unavailable' ? (
              <div className="shrink-0 text-[12px] text-pqSoft">
                {t('tiktok_music_preview_unavailable', 'Preview unavailable')}
              </div>
            ) : (
              <button
                type="button"
                className={clsx(
                  iconButton,
                  playingId === value.id && 'text-pqText'
                )}
                disabled={selectedPreview === 'loading'}
                aria-busy={selectedPreview === 'loading'}
                title={
                  playingId === value.id ? t('stop', 'Stop') : t('play', 'Play')
                }
                aria-label={
                  playingId === value.id ? t('stop', 'Stop') : t('play', 'Play')
                }
                onClick={playSelected}
              >
                {selectedPreview === 'loading' ? (
                  <Spinner width={14} height={14} />
                ) : playingId === value.id ? (
                  <StopIcon size={14} />
                ) : (
                  <PlayIcon size={14} />
                )}
              </button>
            )}
            <button
              type="button"
              className={iconButton}
              title={t('remove', 'Remove')}
              aria-label={t('remove', 'Remove')}
              onClick={removeMusic}
            >
              <CloseIcon size={16} />
            </button>
          </div>
          {showVolumes && (
            <div className="flex gap-[18px]">
              <div className="flex flex-1 flex-col gap-[6px]">
                <div className="text-[12px] text-pqMuted">
                  {t('tiktok_music_volume', 'Music volume')} (
                  {value.audio_volume ?? 50})
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={value.audio_volume ?? 50}
                  onChange={(e) =>
                    changeVolume('audio_volume', +e.target.value)
                  }
                />
              </div>
              <div className="flex flex-1 flex-col gap-[6px]">
                <div className="text-[12px] text-pqMuted">
                  {t('tiktok_video_volume', 'Original video volume')} (
                  {value.video_volume ?? 50})
                </div>
                <input
                  type="range"
                  min={0}
                  max={100}
                  value={value.video_volume ?? 50}
                  onChange={(e) =>
                    changeVolume('video_volume', +e.target.value)
                  }
                />
              </div>
            </div>
          )}
        </div>
      ) : !open ? (
        <div>
          <button
            type="button"
            className="inline-flex h-[40px] cursor-pointer items-center gap-[8px] rounded-[10px] bg-pqBtnSimple px-[14px] text-[13.5px] font-[600] text-pqText transition-shadow hover:shadow-[inset_0_0_0_999px_var(--hover)]"
            onClick={() => setOpen(true)}
          >
            <PlusIcon size={14} />
            {t('tiktok_add_music', 'Add music')}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-[6px]">
          <div className="flex items-center gap-[6px]">
            <div className="min-w-0 flex-1">
              <Input
                label=""
                name="tiktok_music_filter"
                disableForm={true}
                removeError={true}
                placeholder={t(
                  'tiktok_search_music',
                  'Filter trending tracks by name or artist'
                )}
                value={query}
                onChange={(e) => setQuery(e.target.value)}
              />
            </div>
            <button
              type="button"
              className="h-[40px] shrink-0 cursor-pointer rounded-[10px] px-[14px] text-[13.5px] font-[600] text-pqMuted transition-colors hover:bg-pqHover hover:text-pqText"
              onClick={() => {
                stopPreview();
                setOpen(false);
              }}
            >
              {t('cancel', 'Cancel')}
            </button>
          </div>
          <div className="flex max-h-[250px] flex-col overflow-y-auto rounded-[10px] bg-pqInner shadow-[inset_0_0_0_1px_var(--border)]">
            {loading ? (
              <div className="flex justify-center p-[12px] text-pqSoft">
                <Spinner
                  width={18}
                  height={18}
                  label={t('loading', 'Loading...')}
                />
              </div>
            ) : !filteredResults.length ? (
              <div className="p-[12px] text-[14px] text-pqSoft">
                {t('tiktok_no_music_found', 'No music found')}
              </div>
            ) : (
              filteredResults.map((track) => (
                <div
                  key={track.id}
                  className="flex items-center gap-[12px] px-[10px] py-[8px]"
                >
                  {!!track.image && (
                    <img
                      src={track.image}
                      alt=""
                      className="h-[36px] w-[36px] shrink-0 rounded-[8px] object-cover"
                    />
                  )}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="truncate text-[14px] text-pqText">
                      {track.title}
                    </div>
                    <div className="truncate text-[12px] text-pqSoft">
                      {[
                        track.artist,
                        track.duration ? formatDuration(track.duration) : '',
                      ]
                        .filter((f) => f)
                        .join(' · ')}
                    </div>
                  </div>
                  {!!track.previewUrl && (
                    <button
                      type="button"
                      className={clsx(
                        iconButton,
                        playingId === track.id && 'text-pqText'
                      )}
                      title={
                        playingId === track.id
                          ? t('stop', 'Stop')
                          : t('play', 'Play')
                      }
                      aria-label={
                        playingId === track.id
                          ? t('stop', 'Stop')
                          : t('play', 'Play')
                      }
                      onClick={() => togglePreview(track)}
                    >
                      {playingId === track.id ? (
                        <StopIcon size={14} />
                      ) : (
                        <PlayIcon size={14} />
                      )}
                    </button>
                  )}
                  <button
                    type="button"
                    className={iconButton}
                    title={t('add', 'Add')}
                    aria-label={t('add', 'Add')}
                    onClick={() => selectMusic(track)}
                  >
                    <PlusIcon size={16} />
                  </button>
                </div>
              ))
            )}
          </div>
        </div>
      )}
    </div>
  );
};

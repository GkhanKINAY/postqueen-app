'use client';

import { FC, useCallback, useEffect, useRef, useState } from 'react';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useCustomProviderFunction } from '@gitroom/frontend/components/launches/helpers/use.custom.provider.function';
import { Select } from '@gitroom/react/form/select';
import { Input } from '@gitroom/react/form/input';
import { Spinner } from '@gitroom/react/ui/spinner';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import clsx from 'clsx';
import {
  CloseIcon,
  PlayIcon,
  PlusIcon,
  StopIcon,
} from '@gitroom/frontend/components/ui/icons';

interface AudioResult {
  id: string;
  title: string;
  artist: string;
  image: string;
  duration: number;
  previewUrl: string;
}

interface SelectedAudio {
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

const addButton =
  'inline-flex h-[40px] items-center gap-[8px] rounded-[10px] bg-pqBtnSimple px-[14px] text-[13.5px] font-[600] text-pqText';

export const InstagramAudioSelector: FC<{
  name: string;
  label: string;
  disabled?: boolean;
  onChange: (event: {
    target: {
      value: SelectedAudio | undefined;
      name: string;
    };
  }) => void;
}> = (props) => {
  const { onChange, name, label, disabled } = props;
  const t = useT();
  const { getValues } = useSettings();
  const customFunc = useCustomProviderFunction();
  const [value, setValue] = useState<SelectedAudio | undefined>();
  const [open, setOpen] = useState(false);
  const [audioType, setAudioType] = useState<'music' | 'original_sound'>(
    'music'
  );
  const [query, setQuery] = useState('');
  const [results, setResults] = useState<AudioResult[]>([]);
  // Instagram refused the login the music list is read with; posting is
  // unaffected, so this is said in the list instead of "No audio found".
  const [loginExpired, setLoginExpired] = useState(false);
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
    (newValue: SelectedAudio | undefined) => {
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

  useEffect(() => {
    if (!open) {
      return;
    }
    let cancelled = false;
    setLoading(true);
    const search = setTimeout(async () => {
      try {
        const list = await customFunc.get('audioSearch', {
          q: query,
          type: audioType,
        });
        if (!cancelled) {
          setResults(Array.isArray(list) ? list : []);
          setLoginExpired(!!list?.unavailable);
        }
      } catch (err) {
        if (!cancelled) {
          setResults([]);
          setLoginExpired(false);
        }
      } finally {
        if (!cancelled) {
          setLoading(false);
        }
      }
    }, 500);
    return () => {
      cancelled = true;
      clearTimeout(search);
    };
  }, [query, audioType, open]);

  const togglePreview = useCallback(
    (audio: AudioResult) => {
      if (playingId === audio.id) {
        stopPreview();
        return;
      }
      stopPreview();
      if (!audio.previewUrl) {
        return;
      }
      const newPlayer = new Audio(audio.previewUrl);
      newPlayer.onended = () => setPlayingId('');
      // A failing preview URL rejects the play() promise. Uncaught, it
      // opened the crash dialog; now the row stops showing "Stop".
      newPlayer.play().catch(() => {
        if (player.current === newPlayer) {
          player.current = undefined;
          setPlayingId('');
        }
      });
      player.current = newPlayer;
      setPlayingId(audio.id);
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
    let audio: AudioResult | undefined = results.find((f) => f.id === value.id);
    // audioSearch cannot look up by id, and a title with brackets finds nothing.
    const queries = [
      [(value.title || '').replace(/\(.*?\)/g, ' '), value.artist || '']
        .join(' ')
        .replace(/\s+/g, ' ')
        .trim(),
      '',
    ];
    for (const type of ['music', 'original_sound']) {
      for (const q of queries) {
        if (audio) {
          break;
        }
        try {
          const list = await customFunc.get('audioSearch', { q, type });
          audio = (Array.isArray(list) ? list : []).find(
            (f: AudioResult) => f.id === value.id
          );
        } catch (err) {}
      }
    }
    if (unmounted.current || lookup !== previewLookup.current) {
      return;
    }
    if (!audio?.previewUrl) {
      setSelectedPreview('unavailable');
      return;
    }
    setSelectedPreview('');
    togglePreview(audio);
  }, [value, playingId, results, customFunc, stopPreview, togglePreview]);

  const selectAudio = useCallback(
    (audio: AudioResult) => {
      stopPreview();
      previewLookup.current++;
      setSelectedPreview('');
      setOpen(false);
      emit({
        id: audio.id,
        title: audio.title,
        artist: audio.artist,
        image: audio.image,
        audio_volume: 100,
        video_volume: 100,
      });
    },
    [emit, stopPreview]
  );

  const removeAudio = useCallback(() => {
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

  if (disabled) {
    return (
      <div className="flex flex-col gap-[6px]">
        <div className="text-[14px] font-[500] text-pqMuted">{label}</div>
        <div>
          <div
            data-tooltip-id="tooltip"
            data-tooltip-content={t(
              'instagram_audio_facebook_login_only',
              'Only available on Instagram with Facebook Login'
            )}
            className={clsx(addButton, 'cursor-not-allowed opacity-50')}
          >
            <PlusIcon size={14} />
            {t('instagram_add_audio', 'Add audio')}
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-col gap-[6px]">
      <div className="flex items-center gap-[6px] text-[14px] font-[500] text-pqMuted">
        {label}
        <svg
          data-tooltip-id="tooltip"
          data-tooltip-class-name="!max-w-[400px] break-words"
          data-tooltip-content={t(
            'instagram_original_sound_not_linked',
            'Instagram links a Reel to the sound\'s page only for music. Reels published with an original sound are labeled "Original audio" under your account.'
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
                {t('instagram_audio_preview_unavailable', 'Preview unavailable')}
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
              onClick={removeAudio}
            >
              <CloseIcon size={16} />
            </button>
          </div>
          <div className="flex gap-[18px]">
            <div className="flex flex-1 flex-col gap-[6px]">
              <div className="text-[12px] text-pqMuted">
                {t('instagram_audio_volume', 'Audio volume')} (
                {value.audio_volume ?? 100})
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={value.audio_volume ?? 100}
                onChange={(e) =>
                  changeVolume('audio_volume', +e.target.value)
                }
              />
            </div>
            <div className="flex flex-1 flex-col gap-[6px]">
              <div className="text-[12px] text-pqMuted">
                {t('instagram_video_volume', 'Original video volume')} (
                {value.video_volume ?? 100})
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={value.video_volume ?? 100}
                onChange={(e) =>
                  changeVolume('video_volume', +e.target.value)
                }
              />
            </div>
          </div>
        </div>
      ) : !open ? (
        <div>
          <button
            type="button"
            className={clsx(
              addButton,
              'cursor-pointer transition-shadow hover:shadow-[inset_0_0_0_999px_var(--hover)]'
            )}
            onClick={() => setOpen(true)}
          >
            <PlusIcon size={14} />
            {t('instagram_add_audio', 'Add audio')}
          </button>
        </div>
      ) : (
        <div className="flex flex-col gap-[6px]">
          <div className="flex items-center gap-[6px]">
            <Select
              label=""
              name="instagram_audio_type"
              disableForm={true}
              hideErrors={true}
              value={audioType}
              onChange={(e) =>
                setAudioType(e.target.value as 'music' | 'original_sound')
              }
            >
              <option value="music">{t('instagram_music', 'Music')}</option>
              <option value="original_sound">
                {t('instagram_original_sound', 'Original sound')}
              </option>
            </Select>
            <div className="min-w-0 flex-1">
              <Input
                label=""
                name="instagram_audio_search"
                disableForm={true}
                removeError={true}
                placeholder={t(
                  'instagram_search_audio',
                  'Search audio (empty shows trending)'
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
            ) : !results.length ? (
              <div className="p-[12px] text-[14px] text-pqSoft">
                {loginExpired
                  ? t(
                      'instagram_audio_login_expired',
                      "Instagram's music list is not available: the Facebook login this channel was connected with has expired. Posts still publish."
                    )
                  : t('instagram_no_audio_found', 'No audio found')}
              </div>
            ) : (
              results.map((audio) => (
                <div
                  key={audio.id}
                  className="flex items-center gap-[12px] px-[10px] py-[8px]"
                >
                  {!!audio.image && (
                    <img
                      src={audio.image}
                      alt=""
                      className="h-[36px] w-[36px] shrink-0 rounded-[8px] object-cover"
                    />
                  )}
                  <div className="flex min-w-0 flex-1 flex-col">
                    <div className="truncate text-[14px] text-pqText">
                      {audio.title}
                    </div>
                    <div className="truncate text-[12px] text-pqSoft">
                      {[audio.artist, formatDuration(audio.duration)]
                        .filter((f) => f)
                        .join(' · ')}
                    </div>
                  </div>
                  {!!audio.previewUrl && (
                    <button
                      type="button"
                      className={clsx(
                        iconButton,
                        playingId === audio.id && 'text-pqText'
                      )}
                      title={
                        playingId === audio.id
                          ? t('stop', 'Stop')
                          : t('play', 'Play')
                      }
                      aria-label={
                        playingId === audio.id
                          ? t('stop', 'Stop')
                          : t('play', 'Play')
                      }
                      onClick={() => togglePreview(audio)}
                    >
                      {playingId === audio.id ? (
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
                    onClick={() => selectAudio(audio)}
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

'use client';

import { useEffect, useMemo, useState } from 'react';
import { useSettings } from '@gitroom/frontend/components/launches/helpers/use.values';
import { useIntegration } from '@gitroom/frontend/components/launches/helpers/use.integration';
import { useMediaDirectory } from '@gitroom/react/helpers/use.media.directory';
import { hasExtension } from '@gitroom/helpers/utils/has.extension';
import { STORY_VIDEO_SECONDS_SETTING } from '@gitroom/helpers/utils/story.video.length';

/**
 * Reads how long each video of a story runs, from its metadata in the
 * browser, and tells the server (STORY_VIDEO_SECONDS_SETTING), which refuses
 * a story video longer than the network takes before it is scheduled. A
 * video whose metadata cannot be read is left out: the network decides.
 */
export const useStoryVideoSeconds = (isStory: boolean) => {
  const { value } = useIntegration();
  const { setValue } = useSettings();
  const mediaDir = useMediaDirectory();

  const paths = useMemo(
    () =>
      isStory
        ? (value?.[0]?.image ?? [])
            .map((media) => media?.path)
            .filter((path): path is string => hasExtension(path, 'mp4'))
        : [],
    [isStory, value]
  );
  const key = paths.join('\n');

  // Kept by the path each was measured from, so a video added later never
  // shows another one's length.
  const [measured, setMeasured] = useState<Record<string, number>>({});

  useEffect(() => {
    const videos = (key ? key.split('\n') : []).map((path) => {
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.onloadedmetadata = () => {
        if (Number.isFinite(video.duration)) {
          setMeasured((all) => ({ ...all, [path]: video.duration }));
        }
      };
      video.src = mediaDir.set(path);
      return video;
    });

    return () => {
      for (const video of videos) {
        video.onloadedmetadata = null;
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [key]);

  // Only the videos still in the story.
  const seconds = useMemo(() => {
    const current = paths.filter((path) => measured[path] != null);
    return current.length
      ? Object.fromEntries(current.map((path) => [path, measured[path]]))
      : undefined;
  }, [paths, measured]);
  const secondsKey = JSON.stringify(seconds ?? null);

  useEffect(() => {
    setValue(STORY_VIDEO_SECONDS_SETTING, seconds);
  }, [secondsKey, setValue]);
};

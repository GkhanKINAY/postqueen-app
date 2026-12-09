'use client';

import { useEffect, useState } from 'react';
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

  // One line per story video, its stored path and the address it is read
  // from (as the TikTok composer passes useVideoDuration a ready address).
  const videos = isStory
    ? (value?.[0]?.image ?? [])
        .map((media) => media?.path)
        .filter((path): path is string => hasExtension(path, 'mp4'))
        .map((path) => `${path}\t${mediaDir.set(path)}`)
        .join('\n')
    : '';

  // Kept by the path each was measured from, so a video added later never
  // shows another one's length.
  const [measured, setMeasured] = useState<Record<string, number>>({});

  useEffect(() => {
    const players = (videos ? videos.split('\n') : []).map((line) => {
      const [path, src] = line.split('\t');
      const video = document.createElement('video');
      video.preload = 'metadata';
      video.onloadedmetadata = () => {
        if (Number.isFinite(video.duration)) {
          setMeasured((all) => ({ ...all, [path]: video.duration }));
        }
      };
      video.src = src;
      return video;
    });

    return () => {
      for (const video of players) {
        video.onloadedmetadata = null;
        video.removeAttribute('src');
        video.load();
      }
    };
  }, [videos]);

  // Only the videos still in the story, one `path<TAB>seconds` line each.
  const seconds = (videos ? videos.split('\n') : [])
    .map((line) => line.split('\t')[0])
    .filter((path) => measured[path] != null)
    .map((path) => `${path}\t${measured[path]}`)
    .join('\n');

  useEffect(() => {
    setValue(
      STORY_VIDEO_SECONDS_SETTING,
      seconds
        ? Object.fromEntries(
            seconds.split('\n').map((line) => {
              const [path, duration] = line.split('\t');
              return [path, Number(duration)];
            })
          )
        : undefined
    );
  }, [seconds, setValue]);
};

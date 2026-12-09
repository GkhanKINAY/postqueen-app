/**
 * How long each video of a story runs, measured by the composer.
 *
 * Facebook and Instagram take story videos of up to 60 seconds and refuse a
 * longer one only when it publishes. The server keeps no duration for a
 * video, so the composer reads each story video's metadata in the browser and
 * writes its seconds here, keyed by the video's path, as the TikTok composer
 * does against creator_info's maximum (TIKTOK_VIDEO_TOO_LONG_SETTING). A post
 * made through the API or by an agent carries none and is left to the
 * network. Like pq_notify, a composer setting: not part of a provider's DTO.
 */
export const STORY_VIDEO_SECONDS_SETTING = 'pq_story_video_seconds';

export const storyVideoTooLong = (
  settings: any,
  media: { path?: string }[] = [],
  limit: { network: string; maxSeconds: number; instead: string }
): string | undefined => {
  const measured = settings?.[STORY_VIDEO_SECONDS_SETTING];
  if (
    settings?.post_type !== 'story' ||
    !measured ||
    typeof measured !== 'object'
  ) {
    return undefined;
  }
  // Only a video still in the story: an edit that replaced the media is not
  // judged by an old measurement.
  const index = media.findIndex(
    (m) => !!m?.path && Number(measured[m.path]) > limit.maxSeconds
  );
  if (index === -1) {
    return undefined;
  }
  return `Story video ${index + 1} is ${Math.ceil(
    Number(measured[media[index].path!])
  )} seconds long. ${limit.network} stories take videos of up to ${
    limit.maxSeconds
  } seconds. Trim it, or post it as a ${limit.instead}.`;
};

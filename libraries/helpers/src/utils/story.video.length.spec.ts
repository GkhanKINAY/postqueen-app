import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  STORY_VIDEO_SECONDS_SETTING,
  storyVideoTooLong,
} from './story.video.length.ts';

const facebook = { network: 'Facebook', maxSeconds: 60, instead: 'video post' };
const media = [
  { path: 'https://cdn.test/a.jpg' },
  { path: 'https://cdn.test/b.mp4' },
];
const story = (seconds: Record<string, number> | undefined) => ({
  post_type: 'story',
  [STORY_VIDEO_SECONDS_SETTING]: seconds,
});

describe('storyVideoTooLong', () => {
  it('names a story video longer than the network takes, as measured', () => {
    assert.equal(
      storyVideoTooLong(story({ 'https://cdn.test/b.mp4': 74.2 }), media, facebook),
      'Story video 2 is 75 seconds long. Facebook stories take videos of up to 60 seconds. Trim it, or post it as a video post.'
    );
  });

  it('passes one that fits, one never measured, and a post that is not a story', () => {
    assert.equal(storyVideoTooLong(story({ 'https://cdn.test/b.mp4': 60 }), media, facebook), undefined);
    assert.equal(storyVideoTooLong(story(undefined), media, facebook), undefined);
    assert.equal(
      storyVideoTooLong(
        { post_type: 'post', [STORY_VIDEO_SECONDS_SETTING]: { 'https://cdn.test/b.mp4': 90 } },
        media,
        facebook
      ),
      undefined
    );
  });

  it("does not judge a new video by the old one's measurement", () => {
    assert.equal(
      storyVideoTooLong(story({ 'https://cdn.test/old.mp4': 90 }), media, facebook),
      undefined
    );
  });
});

import {
  IsBoolean, ValidateIf, IsIn, IsString, MaxLength, IsOptional, IsDefined, IsNumber, Min, Max, ValidateNested, Equals, ValidateBy
} from 'class-validator';
import { Type } from 'class-transformer';
import { JSONSchema } from 'class-validator-jsonschema';

export class TikTokMusic {
  @IsDefined()
  @IsString()
  @JSONSchema({
    description:
      'The commercial music library track id, taken from the "id" returned by the musicSearch function.',
  })
  id: string;

  @IsOptional()
  @IsString()
  title?: string;

  @IsOptional()
  @IsString()
  artist?: string;

  @IsOptional()
  @IsString()
  image?: string;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  audio_volume?: number;

  @IsOptional()
  @Type(() => Number)
  @IsNumber()
  @Min(0)
  @Max(100)
  video_volume?: number;
}

export class TikTokLocation {
  @IsDefined()
  @IsString()
  @JSONSchema({
    description:
      'The location tag id, taken from the "id" returned by the locationSearch function.',
  })
  id: string;

  @IsDefined()
  @IsString()
  name: string;

  @IsOptional()
  @IsString()
  address?: string;
}

// Written by the composer, which can measure the attached video, when it runs
// longer than the account's max_video_post_duration_sec (creator_info): the
// seconds of each, rounded up, and the video it measured. The server can read
// neither, so /posts/valid refuses the post on the composer's word instead of
// TikTok refusing it at publish time. Only for that video: an edit through
// the API or an agent that replaces the media is not judged by a measurement
// of the old one. Like pq_notify, a composer setting: not part of TikTokDto.
export const TIKTOK_VIDEO_TOO_LONG_SETTING = 'pq_video_too_long';
export const tiktokVideoTooLong = (
  settings: any,
  media: { path?: string }[] = []
): string | undefined => {
  const measured = settings?.[TIKTOK_VIDEO_TOO_LONG_SETTING];
  if (
    settings?.content_posting_method === 'UPLOAD' ||
    !(measured?.duration > 0) ||
    !(measured?.max > 0) ||
    measured.duration <= measured.max ||
    media.length !== 1 ||
    !measured.path ||
    media[0]?.path !== measured.path
  ) {
    return undefined;
  }
  return `This video is ${measured.duration} seconds long and this TikTok account can post videos of up to ${measured.max} seconds. Trim it or choose a shorter video.`;
};

// TikTok only honors most of these settings on a DIRECT_POST. With
// content_posting_method=UPLOAD the media lands in the user's TikTok inbox as a
// draft, and TikTok's inbox/upload endpoints accept nothing but the title /
// description - every other field below is silently discarded.
// duet / stitch are additionally video-only: TikTok's photo post_info has no
// disable_duet or disable_stitch field. video_made_with_ai labels photos too on
// the TikTok tile (a top-level is_aigc), but not on TikTok Business, whose
// photo endpoint has no AI field at all.
// music / location are TikTok Business only: the legacy TikTok provider ignores
// them (its Content Posting API has no music_sound_info / location fields).
// Fields stay required here (existing clients depend on it); the constraints are
// documented, not enforced.
export class TikTokDto {
  @ValidateIf((p) => p.title)
  @MaxLength(90)
  @JSONSchema({
    description:
      'Used as the title of the post. The only setting TikTok keeps when content_posting_method=UPLOAD.',
  })
  title: string;

  @IsIn(
    [
      'PUBLIC_TO_EVERYONE',
      'MUTUAL_FOLLOW_FRIENDS',
      'FOLLOWER_OF_CREATOR',
      'SELF_ONLY',
    ],
    { message: 'Choose who can see this video' }
  )
  @IsString({ message: 'Choose who can see this video' })
  // TikTok refuses branded content that only its creator can see. The
  // composer takes SELF_ONLY away once Branded content is on; the API and
  // agents are told here, before the post is scheduled. Judged as the
  // providers send it: disclose turned off withdraws the brand labels.
  @ValidateBy({
    name: 'brandedNotPrivate',
    validator: {
      validate: (value, args) => {
        const o = args?.object as TikTokDto;
        return !(
          value === 'SELF_ONLY' &&
          o?.content_posting_method !== 'UPLOAD' &&
          o?.disclose !== false &&
          o?.brand_content_toggle === true
        );
      },
      defaultMessage: () =>
        'Branded content visibility cannot be set to private. Choose who else can see it, or turn Branded content off',
    },
  })
  @JSONSchema({
    description:
      'Applied only when content_posting_method=DIRECT_POST. Ignored by TikTok on UPLOAD. Cannot be SELF_ONLY when brand_content_toggle is true.',
  })
  privacy_level:
    | 'PUBLIC_TO_EVERYONE'
    | 'MUTUAL_FOLLOW_FRIENDS'
    | 'FOLLOWER_OF_CREATOR'
    | 'SELF_ONLY';

  @IsBoolean()
  @JSONSchema({
    description:
      'Video posts only, and only when content_posting_method=DIRECT_POST. TikTok has no duet setting for photo posts.',
  })
  duet: boolean;

  @IsBoolean()
  @JSONSchema({
    description:
      'Video posts only, and only when content_posting_method=DIRECT_POST. TikTok has no stitch setting for photo posts.',
  })
  stitch: boolean;

  @IsBoolean()
  @JSONSchema({
    description:
      'Applied only when content_posting_method=DIRECT_POST. Ignored by TikTok on UPLOAD.',
  })
  comment: boolean;

  @IsIn(['yes', 'no'])
  @JSONSchema({
    description:
      'Photo posts only, and only when content_posting_method=DIRECT_POST. Ignored by TikTok on UPLOAD. ' +
      'On TikTok Business, "yes" attaches a random commercial music library track and overrides the music setting; ' +
      'on legacy TikTok, "yes" lets TikTok auto-add its recommended music.',
  })
  autoAddMusic: 'yes' | 'no';

  @IsBoolean()
  @JSONSchema({
    description:
      'Applied only when content_posting_method=DIRECT_POST. Ignored by TikTok on UPLOAD.',
  })
  brand_content_toggle: boolean;

  @IsBoolean()
  @IsOptional()
  @JSONSchema({
    description:
      'Labels the post as AI generated; set it to true whenever the media is AI generated. Applied only when content_posting_method=DIRECT_POST. Ignored by TikTok on UPLOAD. ' +
      'On legacy TikTok (tiktok) it labels video and photo posts. ' +
      'On TikTok Business (tiktok-business) it labels video posts only: its photo API has no AI-generated label, so a photo post goes out unlabeled.',
  })
  video_made_with_ai: boolean;

  @IsBoolean()
  @JSONSchema({
    description:
      'Applied only when content_posting_method=DIRECT_POST. Ignored by TikTok on UPLOAD.',
  })
  brand_organic_toggle: boolean;

  // TikTok's Content Sharing Guidelines: once commercial content is disclosed,
  // at least one of Your brand / Branded content must be chosen before the post
  // can go out. The composer sends `disclose`; API and MCP posts usually do not,
  // and are judged by the two brand toggles alone.
  @ValidateIf(
    (o) =>
      o.disclose === true &&
      o.content_posting_method !== 'UPLOAD' &&
      !o.brand_organic_toggle &&
      !o.brand_content_toggle
  )
  @Equals(false, {
    message:
      'Choose Your brand, Branded content or both, or turn off Disclose Video Content',
  })
  // The function form replaces the generated schema: merged, the Equals rule
  // would tell API and MCP callers that disclose can only be false.
  @JSONSchema(() => ({
    type: 'boolean',
    description:
      'Optional. true when the post discloses commercial content; then brand_organic_toggle (your own brand) or brand_content_toggle (a third party), or both, must be true. false withdraws the disclosure and sends both brand toggles as false.',
  }))
  disclose?: boolean;

  @Type(() => TikTokMusic)
  @ValidateNested()
  @IsOptional()
  @JSONSchema({
    description:
      'TikTok Business only, and only when content_posting_method=DIRECT_POST. Attaches a commercial music library track to the post (use the musicSearch function to find one). audio_volume / video_volume apply to video posts only. For photos, ignored when autoAddMusic is "yes" (a random track is attached instead).',
  })
  music?: TikTokMusic;

  @Type(() => TikTokLocation)
  @ValidateNested()
  @IsOptional()
  @JSONSchema({
    description:
      'TikTok Business only, and only when content_posting_method=DIRECT_POST. Tags the post with a location (use the locationSearch function to find one).',
  })
  location?: TikTokLocation;

  @IsIn(['DIRECT_POST', 'UPLOAD'])
  @IsString()
  @JSONSchema({
    description:
      'Required. Use "DIRECT_POST" to actually publish the post to TikTok. ' +
      '"UPLOAD" does NOT publish: it only sends the media to the user\'s TikTok app inbox, ' +
      'where they must manually finish and publish it within 24 hours or it is discarded, ' +
      'and it makes TikTok ignore every other setting here. ' +
      'Only use "UPLOAD" when the user explicitly asks to review or edit the post inside the TikTok app before publishing.',
  })
  content_posting_method: 'DIRECT_POST' | 'UPLOAD';
}

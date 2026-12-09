import {
  IsArray,
  IsBoolean,
  IsDefined,
  IsIn,
  IsOptional,
  IsString,
  Matches,
  MaxLength,
  MinLength,
  registerDecorator,
  ValidateNested,
  ValidationArguments,
  ValidationOptions,
  ValidatorConstraint,
  ValidatorConstraintInterface,
} from 'class-validator';
import { MediaDto } from '@gitroom/nestjs-libraries/dtos/media/media.dto';
import { Type } from 'class-transformer';
import { JSONSchema } from 'class-validator-jsonschema';

// YouTube caps the combined length of all tags at 500 characters, and counts
// the comma between two tags toward it. Tags containing whitespace are
// wrapped in quotes by YouTube, which adds two extra characters per tag.
export const YOUTUBE_TAGS_MAX_LENGTH = 500;

// The title of the channel's additionalSettings entry that keeps YouTube's
// own "made for kids" answer for the channel (status.madeForKids), read when
// its page is picked. Create Post starts a video with it.
export const YOUTUBE_CHANNEL_MADE_FOR_KIDS = 'Made for kids';

export const YOUTUBE_TAGS_TOO_LONG = `YouTube tags can total at most ${YOUTUBE_TAGS_MAX_LENGTH} characters. Commas between tags count, and a tag with a space counts 2 extra. Remove some tags.`;

export function getYoutubeTagsLength(tags: YoutubeTagsSettings[]): number {
  return (tags ?? []).reduce((total, tag, index) => {
    const label = tag?.label ?? '';
    return (
      total + label.length + (/\s/.test(label) ? 2 : 0) + (index > 0 ? 1 : 0)
    );
  }, 0);
}

@ValidatorConstraint({ name: 'IsYoutubeTagsLength', async: false })
export class IsYoutubeTagsLengthConstraint
  implements ValidatorConstraintInterface
{
  validate(value: unknown, _args: ValidationArguments): boolean {
    if (!Array.isArray(value)) {
      return true;
    }
    return getYoutubeTagsLength(value) <= YOUTUBE_TAGS_MAX_LENGTH;
  }

  defaultMessage(_args: ValidationArguments): string {
    return YOUTUBE_TAGS_TOO_LONG;
  }
}

export function IsYoutubeTagsLength(validationOptions?: ValidationOptions) {
  return function (object: object, propertyName: string) {
    registerDecorator({
      target: object.constructor,
      propertyName,
      options: validationOptions,
      validator: IsYoutubeTagsLengthConstraint,
    });
  };
}

export class YoutubeTagsSettings {
  @IsString()
  value: string;

  @IsString()
  label: string;
}

export class YoutubeSettingsDto {
  // Any UTF-8 but < and > (videos resource); YouTube answers invalidTitle
  // after the video is already uploaded. The length is YouTube's own, 1-100:
  // its Required Minimum Functionality does not allow a stricter one.
  @IsString()
  @MinLength(1)
  @MaxLength(100)
  @Matches(/^[^<>]*$/, {
    message: 'YouTube titles cannot contain < or >',
  })
  @IsDefined()
  title: string;

  @IsIn(['public', 'private', 'unlisted'])
  @IsDefined()
  type: string;

  // Left out, YouTube applies the channel's own setting. Create Post always
  // sends an answer, '' while nobody chose one, which is refused here.
  @IsIn(['yes', 'no'], {
    message: 'Choose whether this video is made for kids',
  })
  @IsOptional()
  @JSONSchema({
    description:
      "Whether the video is made for kids, 'yes' or 'no'. Leave it out to use the channel's own setting on YouTube. YouTube turns comments off on a video made for kids.",
  })
  selfDeclaredMadeForKids?: 'no' | 'yes' | '';

  @IsOptional()
  @ValidateNested()
  @Type(() => MediaDto)
  thumbnail?: MediaDto;

  @IsArray()
  @IsOptional()
  @ValidateNested({ each: true })
  @IsYoutubeTagsLength()
  @Type(() => YoutubeTagsSettings)
  tags: YoutubeTagsSettings[];

  @IsOptional()
  @IsBoolean()
  @JSONSchema({
    description:
      'Discloses that the video has realistic altered or AI generated content (YouTube shows its altered or synthetic content label). YouTube asks for it only when the content looks realistic, not for animation or clearly unrealistic content.',
  })
  made_with_ai?: boolean;

  @IsOptional()
  @IsBoolean()
  @JSONSchema({
    description:
      'Declares that the video includes paid promotion: a paid product placement, sponsorship or endorsement (YouTube shows its "Includes paid promotion" label). Sent to YouTube as false when left out.',
  })
  paid_product_placement?: boolean;
}

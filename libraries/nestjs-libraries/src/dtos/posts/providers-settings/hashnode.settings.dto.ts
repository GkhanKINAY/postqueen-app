import {
  ArrayMaxSize,
  ArrayMinSize,
  IsArray,
  IsDefined,
  IsOptional,
  IsString,
  Matches,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Type } from 'class-transformer';
import { MediaDto } from '@gitroom/nestjs-libraries/dtos/media/media.dto';

// publishPost takes at most 15 tags (PublishPostInput.tags: "Tags as slugs
// (max 15)", Hashnode's GraphQL schema at https://gql-beta.hashnode.com, read
// 2026-12-09). The composer's tag picker stops at the same number.
export const HASHNODE_MAX_TAGS = 15;

export class HashnodeTagsSettings {
  @IsString()
  value: string;

  @IsString()
  label: string;
}

export class HashnodeSettingsDto {
  @IsString()
  @MinLength(6)
  @IsDefined()
  title: string;

  @IsString()
  @MinLength(2)
  @IsOptional()
  subtitle: string;

  @IsOptional()
  @ValidateNested()
  @Type(() => MediaDto)
  main_image?: MediaDto;

  @IsOptional()
  @IsString()
  @ValidateIf((o) => o.canonical && o.canonical.indexOf('(post:') === -1)
  @Matches(
    /^(|https?:\/\/(?:www\.|(?!www))[a-zA-Z0-9][a-zA-Z0-9-]+[a-zA-Z0-9]\.[^\s]{2,}|www\.[a-zA-Z0-9][a-zA-Z0-9-]+[a-zA-Z0-9]\.[^\s]{2,}|https?:\/\/(?:www\.|(?!www))[a-zA-Z0-9]+\.[^\s]{2,}|www\.[a-zA-Z0-9]+\.[^\s]{2,})$/,
    {
      message: 'Invalid URL',
    }
  )
  canonical?: string;

  @IsString()
  @IsDefined()
  publication?: string;

  @IsArray()
  @ArrayMinSize(1)
  @ArrayMaxSize(HASHNODE_MAX_TAGS, {
    message: `Hashnode takes at most ${HASHNODE_MAX_TAGS} tags`,
  })
  @Type(() => HashnodeTagsSettings)
  @ValidateNested({ each: true })
  tags: HashnodeTagsSettings[];
}

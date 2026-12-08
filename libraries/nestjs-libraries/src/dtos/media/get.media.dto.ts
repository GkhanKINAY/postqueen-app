import {
  IsIn,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
} from 'class-validator';
import { Transform } from 'class-transformer';

/** The kinds of file the media library can be filtered to. */
export const MEDIA_LIST_TYPES = ['image', 'image-static', 'video'] as const;
export type MediaListType = (typeof MEDIA_LIST_TYPES)[number];

export class GetMediaDto {
  @IsOptional()
  @IsInt()
  @Min(1)
  @Transform(({ value }) => parseInt(value, 10))
  page?: number = 1;

  // The library's search field takes as much (media.box.tsx), and so does
  // the MCP media list (media.list.tool.ts).
  @IsOptional()
  @IsString()
  @MaxLength(200)
  search?: string;

  /**
   * Only files of one kind, told apart by their path as the media library
   * does: `video` an MP4 or WebM, `image` anything else, `image-static` a JPEG
   * or PNG.
   */
  @IsOptional()
  @IsIn(MEDIA_LIST_TYPES)
  type?: MediaListType;
}

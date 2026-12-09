import {
  IsBoolean,
  IsInt,
  IsOptional,
  IsString,
  MaxLength,
  Min,
  MinLength,
} from 'class-validator';

export class AddCommentDto {
  @IsString()
  @MinLength(1)
  @MaxLength(2000)
  content: string;
}

export class CreatePublicCommentDto extends AddCommentDto {
  @IsOptional()
  @IsString()
  postId?: string;

  @IsOptional()
  @IsInt()
  @Min(0)
  anchorStart?: number;

  @IsOptional()
  @IsInt()
  @Min(0)
  anchorEnd?: number;

  @IsOptional()
  @IsString()
  @MaxLength(500)
  anchorQuote?: string;

  @IsOptional()
  @IsString()
  parentId?: string;

  @IsOptional()
  @IsString()
  @MinLength(1)
  @MaxLength(80)
  displayName?: string;

  // A Turnstile token is at most 2048 characters (otp.request.dto.ts).
  @IsOptional()
  @IsString()
  @MaxLength(2048)
  captchaToken?: string;
}

export class ResolveCommentDto {
  @IsBoolean()
  resolved: boolean;
}

import { IsDefined, IsOptional, IsString, IsUrl, MaxLength } from 'class-validator';

export class CreateOAuthAppDto {
  @IsString()
  @IsDefined()
  @MaxLength(100)
  name: string;

  @IsString()
  @IsOptional()
  @MaxLength(500)
  description?: string;

  @IsString()
  @IsOptional()
  pictureId?: string;

  @IsString()
  @IsDefined()
  // The consent screen sends the browser here, so only a web address: a
  // javascript: or data: URL would run on our origin
  @IsUrl({
    require_tld: false,
    require_protocol: true,
    protocols: ['http', 'https'],
  })
  redirectUrl: string;
}

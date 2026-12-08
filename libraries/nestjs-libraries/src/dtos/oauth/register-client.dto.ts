import {
  ArrayMaxSize,
  ArrayNotEmpty,
  IsArray,
  IsDefined,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class RegisterClientDto {
  // https, http loopback or a private-use scheme (cursor://...),
  // validated in OAuthService.registerDynamicClient. Every one is stored
  // with the client, so there are only so many, each a URL's length.
  @IsArray()
  @ArrayNotEmpty()
  @ArrayMaxSize(10)
  @IsString({ each: true })
  @MaxLength(2048, { each: true })
  @IsDefined()
  redirect_uris: string[];

  // Stored as its first 100 characters; a longer one is no client's name
  @IsString()
  @MaxLength(256)
  @IsOptional()
  client_name?: string;

  @IsString()
  @IsOptional()
  client_uri?: string;

  @IsString()
  @IsOptional()
  logo_uri?: string;

  @IsString()
  @IsOptional()
  token_endpoint_auth_method?: string;

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  grant_types?: string[];

  @IsArray()
  @IsString({ each: true })
  @IsOptional()
  response_types?: string[];

  @IsString()
  @IsOptional()
  scope?: string;
}

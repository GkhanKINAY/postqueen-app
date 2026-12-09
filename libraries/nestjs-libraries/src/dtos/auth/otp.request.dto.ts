import {
  IsDefined,
  IsEmail,
  IsOptional,
  IsString,
  MaxLength,
} from 'class-validator';

export class OtpRequestDto {
  @IsEmail()
  @IsDefined()
  email: string;

  // Cloudflare Turnstile token. Verified server-side when TURNSTILE_SECRET
  // is set; ignored otherwise. "Maximum length: 2048 characters":
  // https://developers.cloudflare.com/turnstile/get-started/server-side-validation/
  @IsString()
  @IsOptional()
  @MaxLength(2048)
  captchaToken?: string;
}

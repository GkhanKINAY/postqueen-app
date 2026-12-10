import {
  IsBoolean,
  IsDefined,
  IsEmail,
  IsEnum,
  IsOptional,
  IsString,
  MaxLength,
  MinLength,
  ValidateIf,
  ValidateNested,
} from 'class-validator';
import { Transform, Type } from 'class-transformer';
// The enums module has no Prisma runtime behind it, so the browser can load it
// too (the register form validates with this DTO).
import { Provider } from '@gitroom/nestjs-libraries/database/prisma/generated/enums';

// As `BillingSubscribeDto` cuts them. Not imported from there: the register
// form loads this DTO in the browser, and that one only on the server.
const clip = ({ value }: { value: unknown }) =>
  typeof value === 'string' ? value.slice(0, 200) : value;

// An ad click or browser id, dropped rather than cut when longer than a
// Stripe metadata value (500), as `BillingSubscribeDto` does: a cut one would
// not match.
const adId = ({ value }: { value: unknown }) =>
  typeof value === 'string' && value.length <= 500 ? value : undefined;

// The attribution half of the checkout's own fields (`BillingSubscribeDto`,
// and `BODY_METADATA_KEYS` in stripe.service.ts): keep them in step.
// The ads platforms' click and browser ids among them, kept only with the
// visitor's yes to ads measurement (AuthService.keepSignupVisit), like
// `AD_METADATA_KEYS` in stripe.service.ts.
export const SIGNUP_AD_KEYS = [
  'fbc',
  'fbp',
  'twclid',
  'li_fat_id',
  'ttclid',
  'ttp',
  'gclid',
  'wbraid',
  'gbraid',
] as const;
export const SIGNUP_ATTRIBUTION_KEYS = [
  'utm',
  'utm_medium',
  'utm_campaign',
  'utm_content',
  'utm_term',
  'referrer',
  'landing',
  'dub',
  'datafast_visitor_id',
  'datafast_session_id',
  ...SIGNUP_AD_KEYS,
] as const;

/**
 * The visit a sign-up came from, as the checkout sends it
 * (`BillingSubscribeDto`): UtmSaver's first visit, the Dub click, the
 * DataFast ids and the ads platforms' click and browser ids. Kept for the
 * checkout, which may run in another browser than the sign-up (an activation
 * link opened on a phone, another device), where none of it is stored
 * (UsersService.keepSignupAttribution). The answer on ads measurement is not
 * among them: each browser gives its own (adsConsent).
 */
export class SignupAttributionDto {
  @IsOptional()
  @IsString()
  @Transform(clip)
  utm?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  utm_medium?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  utm_campaign?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  utm_content?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  utm_term?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  referrer?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  landing?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  dub?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  datafast_visitor_id?: string;

  @IsOptional()
  @IsString()
  @Transform(clip)
  datafast_session_id?: string;

  // Meta _fbc / _fbp, X _twclid, LinkedIn li_fat_id, TikTok ttclid / _ttp
  @IsOptional()
  @Transform(adId)
  fbc?: string;

  @IsOptional()
  @Transform(adId)
  fbp?: string;

  @IsOptional()
  @Transform(adId)
  twclid?: string;

  @IsOptional()
  @Transform(adId)
  li_fat_id?: string;

  @IsOptional()
  @Transform(adId)
  ttclid?: string;

  @IsOptional()
  @Transform(adId)
  ttp?: string;

  // Google Ads clicks (gclid, and wbraid / gbraid from iOS)
  @IsOptional()
  @Transform(adId)
  gclid?: string;

  @IsOptional()
  @Transform(adId)
  wbraid?: string;

  @IsOptional()
  @Transform(adId)
  gbraid?: string;
}

export class CreateOrgUserDto {
  @IsString()
  @MinLength(8)
  @MaxLength(64)
  @IsDefined()
  // An email sign-up always has its own address and password, whatever else
  // the body carries: a provider token only stands in for them on a provider
  // sign-up.
  @ValidateIf((o) => o.provider === Provider.LOCAL || !o.providerToken)
  password: string;

  @IsString()
  @IsDefined()
  @IsEnum(Provider)
  provider: Provider;

  @IsString()
  @IsDefined()
  @ValidateIf((o) => !o.password)
  providerToken: string;

  @IsEmail()
  @IsDefined()
  @ValidateIf((o) => o.provider === Provider.LOCAL || !o.providerToken)
  email: string;

  @IsString()
  @IsDefined()
  @MinLength(3)
  @MaxLength(128)
  company: string;

  datafast_visitor_id: string;

  // Sent by the web app when it runs the ads pixels (the mobile app doesn't):
  // the sign-up goes to the platforms from the server, where the email is
  // known, and the response gives the browser pixels the same event id
  @IsOptional()
  @IsBoolean()
  trackSignup?: boolean;

  // The visitor's answer on ads measurement, when the app asked: '1' lets the
  // sign-up go to the ads platforms. Without it the cookies decide
  // (adsConsent), and no answer anywhere sends nothing. A value that is
  // neither a yes nor a no is no answer, not a refused sign-up.
  @IsOptional()
  @Transform(({ value }) =>
    value === '0' || value === '1' ? value : undefined,
  )
  ads_consent?: '0' | '1';

  @IsOptional()
  @ValidateNested()
  @Type(() => SignupAttributionDto)
  attribution?: SignupAttributionDto;
}

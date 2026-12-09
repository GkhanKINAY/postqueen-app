import {
  IsBoolean,
  IsDefined,
  IsIn,
  IsOptional,
  IsUrl,
  MaxLength,
} from 'class-validator';
import {
  allProviders,
  EmptySettings,
} from '@gitroom/nestjs-libraries/dtos/posts/providers-settings/all.providers.settings';

export class ConnectLinkDto {
  @IsDefined()
  @IsIn(allProviders(EmptySettings).map((p) => p.name), {
    message: `"integration" must be ${allProviders(EmptySettings)
      .map((p) => p.name)
      .join(', ')}`,
  })
  integration: string;

  // Offered as a button once the channel is connected, so only an absolute
  // http(s) URL (the service refuses a fragment or credentials too)
  @IsOptional()
  @MaxLength(2048)
  @IsUrl({
    protocols: ['http', 'https'],
    require_protocol: true,
    require_tld: false,
  })
  redirectUrl?: string;

  // Lets the page picker that follows the sign-in add several pages,
  // accounts or locations where the provider takes them (multiAdd: Facebook,
  // Instagram, LinkedIn Page, Google Business Profile). Without it, and on
  // YouTube and Tumblr, one is picked.
  @IsOptional()
  @IsBoolean()
  allowMultiple?: boolean;
}

import { Injectable } from '@nestjs/common';
import { createHash } from 'crypto';
import { Request, Response } from 'express';
import { User } from '@gitroom/nestjs-libraries/database/prisma/generated/client';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';

// Who bought, from the billing details the checkout collected. Every field is
// optional: a platform sends the ones it matches with.
export interface PixelCustomer {
  firstName?: string;
  lastName?: string;
  city?: string;
  state?: string;
  postalCode?: string;
  // ISO 3166-1 alpha-2, as Stripe gives it
  country?: string;
  company?: string;
}

// One conversion, in an ads platform neutral shape
export interface PixelEvent {
  // the browser pixels get the same id for the event, the platform keeps
  // only one of the two copies
  eventId: string;
  event: TrackEnum;
  ip?: string;
  userAgent?: string;
  user?: User;
  // main unit of the currency (29.5, not 2950)
  value?: number;
  currency?: string;
  // the ad click / browser ids of every platform (fbc, fbp, twclid, ...),
  // each provider reads its own
  identifiers: Record<string, any>;
  // when it happened (the payment, the trial's start), in unix seconds; now
  // when absent
  eventTime?: number;
  customer?: PixelCustomer;
  // the subscription a trial or a purchase belongs to
  subscriptionId?: string;
  // the plan bought, and the invoice that paid it
  contentId?: string;
  orderId?: string;
}

// What became of an event a platform was sent. TrackService tries an
// `unavailable` one once more, and warns about an `unauthorized` one.
export type PixelOutcome =
  | 'sent'
  // not mapped, or nothing the platform could match it with
  | 'skipped'
  | 'refused'
  // a 5xx, or no answer at all
  | 'unavailable'
  // the platform refused the access token
  | 'unauthorized';

// Meta refuses an event more than seven days old, the strictest window of
// the platforms
const EVENT_TIME_WINDOW = 7 * 24 * 60 * 60;

const sha256 = (value: string) =>
  createHash('sha256').update(value).digest('hex');

// Ads platforms (Facebook, X, ...) get the sign-ups, checkouts, trials and
// purchases from the server (Conversions API) next to their browser pixel,
// so the events survive adblockers and the payment webhooks.
export abstract class PixelProviderAbstract {
  // false when the platform isn't configured on this instance
  abstract isEnabled(): boolean;

  // Keeps the ad click the website or the app passed in the body in the
  // platform's own first party cookie, and returns the ids of the visitor
  // (the same keys the checkout saves on the subscription).
  abstract identify(
    req: Request,
    res: Response,
    body: Record<string, any>
  ): Record<string, string | undefined>;

  // The cookies the server keeps this platform's visitor ids in (written by
  // `identify`, or by an older version of the server), which a no to ads
  // measurement removes (TrackService.forget)
  abstract cookies: string[];

  // Called in the background, an event the platform has nothing to match
  // with is skipped.
  abstract track(event: PixelEvent): Promise<PixelOutcome>;

  // sha256 of the trimmed, lowercased value (emails), the format every
  // platform matches hashed user data with
  protected hashValue(value: string) {
    return sha256(value.trim().toLowerCase());
  }

  // A first name, a last name or a city, as the platforms match them:
  // composed (NFC), lowercased, letters and digits only (no spaces,
  // punctuation or symbols), then sha256. Nothing when nothing is left.
  protected hashText(value?: string | null) {
    const text = (value || '')
      .normalize('NFC')
      .toLowerCase()
      .replace(/[^\p{L}\p{M}\p{N}]/gu, '');
    return text ? sha256(text) : undefined;
  }

  // A state, then sha256: in the US only its two letter code, lowercased (a
  // full name would match no one); elsewhere as Meta asks for one outside
  // the US, lowercased without punctuation, special characters or spaces,
  // which keeps a two letter code (a Canadian province) as it is.
  protected hashState(value?: string | null, country?: string | null) {
    if (country?.trim().toUpperCase() !== 'US') {
      return this.hashText(value);
    }
    const code = (value || '').trim().toLowerCase();
    return /^[a-z]{2}$/.test(code) ? sha256(code) : undefined;
  }

  // A postal code lowercased, without spaces and dashes, then sha256. A US
  // ZIP code keeps its first five digits. A UK postcode stays whole, as in
  // Meta's own example ("m11ae" for M1 1AE): the area, district and sector
  // Meta names, with the unit its example keeps.
  protected hashPostalCode(value?: string | null, country?: string | null) {
    const code = (value || '').toLowerCase().replace(/[\s-]/g, '');
    const zip = country?.trim().toUpperCase() === 'US' ? code.slice(0, 5) : code;
    return zip ? sha256(zip) : undefined;
  }

  // A country as its lowercased ISO 3166-1 alpha-2 code, then sha256
  protected hashCountry(value?: string | null) {
    const code = (value || '').trim().toLowerCase();
    return /^[a-z]{2}$/.test(code) ? sha256(code) : undefined;
  }

  // An IPv4 address in dotted decimal, or nothing: X and LinkedIn take no
  // IPv6 address, and one could get the whole conversion rejected
  protected ipv4(ip?: string | null) {
    const value = (ip || '').replace(/^::ffff:/i, '');
    return /^\d{1,3}(\.\d{1,3}){3}$/.test(value) ? value : '';
  }

  // When the event happened, in unix seconds: its own time while every
  // platform still takes it, else now
  protected eventTime(event: PixelEvent) {
    const now = Math.floor(Date.now() / 1000);
    const at = Math.floor(Number(event.eventTime));
    return Number.isFinite(at) && at > now - EVENT_TIME_WINDOW
      ? Math.min(at, now)
      : now;
  }

  // What a refusal means for the caller: a token the platform no longer
  // takes, an outage worth one more try, or an answer about this event
  protected outcomeOf(status: number): PixelOutcome {
    if (status === 401 || status === 403) {
      return 'unauthorized';
    }
    return status >= 500 ? 'unavailable' : 'refused';
  }
}

export interface PixelProviderParams {
  provider: string;
}

export function PixelProvider(params: PixelProviderParams) {
  return function (target: any) {
    Injectable()(target);

    const existingMetadata =
      Reflect.getMetadata('pixel-provider', PixelProviderAbstract) || [];

    existingMetadata.push({ target, provider: params.provider });

    Reflect.defineMetadata(
      'pixel-provider',
      existingMetadata,
      PixelProviderAbstract
    );
  };
}

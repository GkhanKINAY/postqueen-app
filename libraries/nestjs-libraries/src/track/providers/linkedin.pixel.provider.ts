import { Logger } from '@nestjs/common';
import { Request, Response } from 'express';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import { trackCookieOptions } from '@gitroom/nestjs-libraries/track/track.cookies';
import {
  PixelEvent,
  PixelOutcome,
  PixelProvider,
  PixelProviderAbstract,
} from '@gitroom/nestjs-libraries/track/pixel.provider.interface';
import { LINKEDIN_API_VERSION } from '@gitroom/nestjs-libraries/integrations/social/linkedin.provider';

// LinkedIn Conversions API, authenticated with the access token Campaign
// Manager generates for a direct integration (Signals manager > Sources >
// Direct API > Generate access token), no developer app needed.
// https://learn.microsoft.com/en-us/linkedin/marketing/integrations/ads-reporting/conversions-api
// https://learn.microsoft.com/en-us/linkedin/marketing/conversions/deduplication
//
// LinkedIn counts the Insight Tag and the server in separate conversion
// rules: LINKEDIN_PIXEL_API_EVENTS maps the app's events to the server's
// rules ("CompleteRegistration:123,Purchase:456"), an event that isn't mapped
// isn't sent to LinkedIn.
@PixelProvider({ provider: 'linkedin' })
export class LinkedInPixelProvider extends PixelProviderAbstract {
  isEnabled() {
    return (
      !!process.env.LINKEDIN_PIXEL_ACCESS_TOKEN &&
      !!process.env.NEXT_PUBLIC_LINKEDIN_PIXEL
    );
  }

  readonly cookies = ['li_fat_id'];

  // The Insight Tag keeps the ad click in the li_fat_id cookie of the root
  // domain for 30 days. The server writes it the same way when the website
  // passes a new click on, so the click survives an adblocker and the tag
  // (when it loads) reuses it.
  identify(req: Request, res: Response, body: Record<string, any>) {
    const currentLiFatId =
      typeof req?.cookies?.li_fat_id === 'string' ? req.cookies.li_fat_id : '';
    const liFatId =
      typeof body.li_fat_id === 'string' && body.li_fat_id.length <= 500
        ? body.li_fat_id
        : '';

    if (liFatId && liFatId !== currentLiFatId) {
      res.cookie('li_fat_id', liFatId, trackCookieOptions(30, false));
    }

    return { li_fat_id: liFatId || currentLiFatId };
  }

  async track(event: PixelEvent): Promise<PixelOutcome> {
    const conversionId = LinkedInPixelProvider.conversionId(event.event);
    if (!conversionId) {
      return 'skipped';
    }

    try {
      const liFatId = event.identifiers?.li_fat_id;
      const user = event.user;
      const email = user?.email?.includes('@') ? user.email : '';
      const ip = this.ipv4(event.ip || user?.ip);
      const { firstName, lastName, company, country } = event.customer || {};
      // LinkedIn matches a conversion by the email, the ad click or the IPv4
      // address
      if (!liFatId && !email && !ip) {
        return 'skipped';
      }

      const response = await fetch(
        'https://api.linkedin.com/rest/conversionEvents',
        {
          method: 'POST',
          headers: {
            Authorization: `Bearer ${process.env.LINKEDIN_PIXEL_ACCESS_TOKEN}`,
            'Content-Type': 'application/json',
            // the version the LinkedIn channel providers call /rest with
            'LinkedIn-Version': LINKEDIN_API_VERSION,
            'X-Restli-Protocol-Version': '2.0.0',
          },
          body: JSON.stringify({
            conversion: `urn:lla:llaPartnerConversion:${conversionId}`,
            conversionHappenedAt: this.eventTime(event) * 1000,
            // LinkedIn keeps one of two copies by the event id only, so the
            // type is added to it, like the browser does
            eventId: `${event.eventId || user?.id}-${TrackEnum[event.event]}`,
            user: {
              userIds: [
                ...(email
                  ? [{ idType: 'SHA256_EMAIL', idValue: this.hashValue(email) }]
                  : []),
                ...(liFatId
                  ? [
                      {
                        idType: 'LINKEDIN_FIRST_PARTY_ADS_TRACKING_UUID',
                        idValue: liFatId,
                      },
                    ]
                  : []),
                // sent in plain text: LinkedIn hashes it with its own salt
                ...(ip ? [{ idType: 'PLAINTEXT_IP_ADDRESS', idValue: ip }] : []),
              ],
              // LinkedIn takes the rest of the person only with both names
              ...(firstName?.trim() && lastName?.trim()
                ? {
                    userInfo: {
                      firstName: firstName.trim(),
                      lastName: lastName.trim(),
                      ...(company?.trim()
                        ? { companyName: company.trim() }
                        : {}),
                      ...(/^[A-Za-z]{2}$/.test(country || '')
                        ? { countryCode: country!.toUpperCase() }
                        : {}),
                    },
                  }
                : {}),
            },
            ...(Number(event.value) > 0
              ? {
                  conversionValue: {
                    currencyCode: (event.currency || 'USD').toUpperCase(),
                    amount: Number(event.value).toFixed(2),
                  },
                }
              : {}),
          }),
          signal: AbortSignal.timeout(10000),
        }
      );

      if (!response.ok) {
        // Only LinkedIn's error codes: its message can quote the request,
        // and error lines go to Sentry.
        const answer = await response.json().catch(() => ({}) as any);
        Logger.warn(
          `[pixel] LinkedIn refused ${TrackEnum[event.event]}: ${
            response.status
          } ${JSON.stringify({
            code: answer?.code,
            serviceErrorCode: answer?.serviceErrorCode,
          })}`
        );
        return this.outcomeOf(response.status);
      }

      await response.body?.cancel();
      return 'sent';
    } catch (err: any) {
      Logger.warn(
        `[pixel] could not send ${TrackEnum[event.event]} to LinkedIn: ${String(
          err?.name || err
        )}`
      );
      return 'unavailable';
    }
  }

  // The id of the server's conversion rule, as Campaign Manager shows it
  private static conversionId(event: TrackEnum) {
    return (
      (process.env.LINKEDIN_PIXEL_API_EVENTS || '')
        .split(',')
        .map((p) => p.split(':').map((s) => s.trim()))
        .find(([name]) => name === TrackEnum[event])?.[1] || ''
    );
  }
}

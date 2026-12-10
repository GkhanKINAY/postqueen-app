import { SentryComponent } from '@gitroom/frontend/components/layout/sentry.component';

export const dynamic = 'force-dynamic';
import '../global.css';
import 'react-tooltip/dist/react-tooltip.css';
import '@copilotkit/react-ui/styles.css';
import LayoutContext from '@gitroom/frontend/components/layout/layout.context';
import { Metadata, Viewport } from 'next';
import { ReactNode } from 'react';
import clsx from 'clsx';
import { VariableContextComponent } from '@gitroom/react/helpers/variable.context';
import UtmSaver from '@gitroom/helpers/utils/utm.saver';
import { fontClassName } from '../fonts';
import { DubAnalytics } from '@gitroom/frontend/components/layout/dubAnalytics';
import { FacebookComponent } from '@gitroom/frontend/components/layout/facebook.component';
import { XPixelComponent } from '@gitroom/frontend/components/layout/x.pixel.component';
import { LinkedInPixelComponent } from '@gitroom/frontend/components/layout/linkedin.pixel.component';
import { TikTokPixelComponent } from '@gitroom/frontend/components/layout/tiktok.pixel.component';
import { AdsConsentSaver } from '@gitroom/frontend/components/layout/ads.consent';
import { GoogleTagManagerComponent } from '@gitroom/frontend/components/layout/gtm.component';
import { DataFastComponent } from '@gitroom/frontend/components/layout/datafast.component';
import { cookies } from 'next/headers';
import {
  cookieName,
  fallbackLng,
} from '@gitroom/react/translation/i18n.config';
import { HtmlComponent } from '@gitroom/frontend/components/layout/html.component';
import { ChangeDirClient } from '@gitroom/frontend/components/new-layout/change.dir.client';
import {
  resolveTheme,
  THEME_COOKIE,
} from '@gitroom/frontend/components/layout/theme';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
import { automationsEnabled } from '@gitroom/helpers/utils/automations.enabled';
import { isAiEnabled } from '@gitroom/helpers/utils/ai.enabled';
import { isClippingEnabled } from '@gitroom/helpers/utils/clipping.enabled';
import { isShortLinkEnabled } from '@gitroom/helpers/utils/short.link.enabled';
import { isProductNewsEnabled } from '@gitroom/helpers/utils/product.news.enabled';
import { isReviewAskEnabled } from '@gitroom/helpers/utils/review.ask.enabled';
import { isTrialFeatureLocksEnabled } from '@gitroom/helpers/utils/trial.feature.locks';
import { isEmailEnabled } from '@gitroom/helpers/utils/email.enabled';
import { isWalletLoginEnabled } from '@gitroom/helpers/utils/wallet.login';
import { isRegistrationDisabled } from '@gitroom/helpers/utils/registration.disabled';
import { areCookiesSecured } from '@gitroom/helpers/utils/cookies.secured';
import {
  AUTH_OG_IMAGE,
  AUTH_OG_IMAGE_PATH,
  FACEBOOK_OG_APP_ID,
} from '@gitroom/frontend/components/auth/auth.open-graph';

function metadataBaseUrl(): URL {
  try {
    const raw = process.env.FRONTEND_URL || '';
    if (raw) return new URL(raw);
  } catch {
    /* fall through */
  }
  // Only reached without a usable FRONTEND_URL. postqueen.com is not ours.
  return new URL('http://localhost:4200');
}

export const viewport: Viewport = {
  width: 'device-width',
  initialScale: 1,
  viewportFit: 'cover',
};

export const metadata: Metadata = {
  metadataBase: metadataBaseUrl(),
  title: {
    default: 'PostQueen',
    template: '%s · PostQueen',
  },
  description:
    'Schedule and generate posts with AI across 30+ social and chat channels.',
  // `?v=2` since the crown-bubble mark (2026-10-19): these paths are fixed and
  // unhashed, so browsers that cached the old crown would keep showing it.
  icons: {
    icon: [
      { url: '/logo.svg?v=2', type: 'image/svg+xml' },
      { url: '/favicon.ico?v=2', sizes: 'any' },
      { url: '/favicon.png?v=2', type: 'image/png', sizes: '48x48' },
    ],
    apple: [
      { url: '/apple-touch-icon.png?v=2', sizes: '180x180', type: 'image/png' },
    ],
  },
  openGraph: {
    siteName: 'PostQueen',
    type: 'website',
    images: [AUTH_OG_IMAGE],
  },
  twitter: {
    card: 'summary_large_image',
    images: [AUTH_OG_IMAGE_PATH],
  },
  facebook: {
    appId: FACEBOOK_OG_APP_ID,
  },
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const cookieStore = await cookies();
  const language = cookieStore.get(cookieName)?.value || fallbackLng;
  const mode = resolveTheme(cookieStore.get(THEME_COOKIE)?.value);
  return (
    <html>
      <head>
        <meta property="fb:app_id" content={FACEBOOK_OG_APP_ID} />
      </head>
      <ChangeDirClient />
      <body
        className={clsx(fontClassName, mode, 'text-primary !bg-primary')}
      >
        <VariableContextComponent
          // Same default the backend uses (`upload.factory.ts`). They used to
          // disagree: unset, the backend picked local and the frontend passed
          // `undefined` straight through to the uploader, which throws
          // "Unsupported storage provider" during render and takes the media
          // modal down with it.
          storageProvider={
            (process.env.STORAGE_PROVIDER || 'local') as 'local' | 'cloudflare'
          }
          uploadViaServer={process.env.UPLOAD_VIA_SERVER === 'true'}
          environment={process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV!}
          backendUrl={process.env.NEXT_PUBLIC_BACKEND_URL!}
          plontoKey={process.env.NEXT_PUBLIC_POLOTNO!}
          stripeClient={process.env.STRIPE_PUBLISHABLE_KEY!}
          onboardingVideoUrl={process.env.ONBOARDING_VIDEO_URL || ''}
          repositoryUrl={process.env.REPOSITORY_URL || ''}
          billingEnabled={isBillingEnabled()}
          aiEnabled={isAiEnabled()}
          clippingEnabled={isClippingEnabled()}
          automations={automationsEnabled()}
          shortLinkEnabled={isShortLinkEnabled()}
          emailEnabled={isEmailEnabled()}
          productNewsEnabled={isProductNewsEnabled()}
          reviewAskEnabled={isReviewAskEnabled()}
          trialFeatureLocks={isTrialFeatureLocksEnabled()}
          passwordlessLogin={process.env.PASSWORDLESS_LOGIN === 'true'}
          walletLogin={isWalletLoginEnabled()}
          disableRegistration={isRegistrationDisabled()}
          turnstileSiteKey={process.env.TURNSTILE_SITE_KEY || ''}
          frontEndUrl={process.env.FRONTEND_URL!}
          // Hosted PostQueen publishes Terms and Privacy on the marketing
          // site. Self-hosted stays empty unless LEGAL_URL is set, otherwise
          // signup would claim agreement while linking two 404s.
          legalUrl={
            process.env.LEGAL_URL ||
            (isBillingEnabled() ? 'https://postqueen.ai' : '')
          }
          affiliateUrl={process.env.AFFILIATE_URL || ''}
          // Our support address only on the hosted service. A self-hosted instance
          // leaves it empty unless SUPPORT_EMAIL is set, and the help menu hides the
          // mail rows, instead of sending its users' reports to us.
          supportEmail={
            process.env.SUPPORT_EMAIL ||
            (isBillingEnabled() ? 'support@postqueen.ai' : '')
          }
          changelogUrl={process.env.CHANGELOG_URL || ''}
          communityUrl={process.env.COMMUNITY_URL || ''}
          isGeneral={!!process.env.IS_GENERAL}
          genericOauth={!!process.env.POSTQUEEN_GENERIC_OAUTH}
          oauthLogoUrl={process.env.NEXT_PUBLIC_POSTQUEEN_OAUTH_LOGO_URL!}
          oauthDisplayName={process.env.NEXT_PUBLIC_POSTQUEEN_OAUTH_DISPLAY_NAME!}
          uploadDirectory={process.env.NEXT_PUBLIC_UPLOAD_STATIC_DIRECTORY!}
          cloudflareUrl={process.env.CLOUDFLARE_BUCKET_URL || ''}
          mainUrl={process.env.MAIN_URL || ''}
          mcpUrl={process.env.MCP_URL}
          overrideBackendUrl={process.env.NEXT_PUBLIC_OVERRIDE_BACKEND_URL}
          dub={!!process.env.DUB_PUBLISHABLE_KEY}
          facebookPixel={process.env.NEXT_PUBLIC_FACEBOOK_PIXEL!}
          xPixel={process.env.NEXT_PUBLIC_X_PIXEL || ''}
          xPixelEvents={process.env.NEXT_PUBLIC_X_PIXEL_EVENTS || ''}
          linkedinPixel={process.env.NEXT_PUBLIC_LINKEDIN_PIXEL || ''}
          linkedinPixelEvents={
            process.env.NEXT_PUBLIC_LINKEDIN_PIXEL_EVENTS || ''
          }
          // The server's Events API reads the same pixel as TIKTOK_PIXEL_ID
          tiktokPixel={
            process.env.NEXT_PUBLIC_TIKTOK_PIXEL ||
            process.env.TIKTOK_PIXEL_ID ||
            ''
          }
          telegramBotName={process.env.TELEGRAM_BOT_NAME!}
          neynarClientId={process.env.NEYNAR_CLIENT_ID!}
          appleClientId={process.env.APPLE_CLIENT_ID!}
          isSecured={areCookiesSecured()}
          disableImageCompression={!!process.env.DISABLE_IMAGE_COMPRESSION}
          disableXAnalytics={!!process.env.DISABLE_X_ANALYTICS}
          sentryDsn={process.env.NEXT_PUBLIC_SENTRY_DSN!}
          extensionId={process.env.EXTENSION_ID || ''}
          extensionStoreUrl={process.env.EXTENSION_STORE_URL || ''}
          googleAdsId={process.env.NEXT_PUBLIC_GTM_ID}
          googleAdsTrialTracking={process.env.NEXT_PUBLIC_TRACKING_TRIAL}
          googleAdsSubscribeTracking={process.env.NEXT_PUBLIC_TRACKING_SUBSCRIBE}
          googleAdsPurchaseTracking={process.env.NEXT_PUBLIC_TRACKING_PURCHASE}
          dataFastWebsiteId={process.env.DATAFAST_WEBSITE_ID || ''}
          language={language}
        >
          <SentryComponent>
            <HtmlComponent />
            <DubAnalytics />
            <FacebookComponent />
            <XPixelComponent />
            <LinkedInPixelComponent />
            <TikTokPixelComponent />
            <GoogleTagManagerComponent gtmId={process.env.NEXT_PUBLIC_GTM_ID} />
            <DataFastComponent />
            <LayoutContext>
              {/* It sends a refusal to the API through useFetch, which
                  LayoutContext provides. */}
              <AdsConsentSaver />
              <UtmSaver />
              {children}
            </LayoutContext>
          </SentryComponent>
        </VariableContextComponent>
      </body>
    </html>
  );
}

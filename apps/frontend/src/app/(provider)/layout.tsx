import { MantineWrapper } from '@gitroom/react/helpers/mantine.wrapper';

export const dynamic = 'force-dynamic';
import '../global.css';
import 'react-tooltip/dist/react-tooltip.css';
import '@copilotkit/react-ui/styles.css';
import LayoutContext from '@gitroom/frontend/components/layout/layout.context';
import { Metadata } from 'next';
import { ReactNode } from 'react';
import clsx from 'clsx';
import { VariableContextComponent } from '@gitroom/react/helpers/variable.context';
import UtmSaver from '@gitroom/helpers/utils/utm.saver';
import { fontClassName } from '../fonts';
import { cookies } from 'next/headers';
import {
  resolveTheme,
  THEME_COOKIE,
} from '@gitroom/frontend/components/layout/theme';
import { isBillingEnabled } from '@gitroom/helpers/utils/billing.enabled';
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

export const metadata: Metadata = {
  title: {
    default: 'PostQueen',
    template: '%s · PostQueen',
  },
};

export default async function AppLayout({ children }: { children: ReactNode }) {
  const mode = resolveTheme((await cookies()).get(THEME_COOKIE)?.value);
  return (
    <html>
      <head>
        <link rel="icon" href="/logo.svg?v=2" type="image/svg+xml" />
      </head>
      <body
        className={clsx(fontClassName, mode, 'text-primary !bg-primary')}
      >
        <VariableContextComponent
          language="en"
          storageProvider={
            (process.env.STORAGE_PROVIDER || 'local') as 'local' | 'cloudflare'
          }
          uploadViaServer={process.env.UPLOAD_VIA_SERVER === 'true'}
          stripeClient=""
          environment={process.env.SENTRY_ENVIRONMENT || process.env.NODE_ENV!}
          backendUrl={process.env.NEXT_PUBLIC_BACKEND_URL!}
          plontoKey={process.env.NEXT_PUBLIC_POLOTNO!}
          billingEnabled={isBillingEnabled()}
          aiEnabled={isAiEnabled()}
          clippingEnabled={isClippingEnabled()}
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
          dub={false}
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
          onboardingVideoUrl={''}
          repositoryUrl={''}
          disableImageCompression={!!process.env.DISABLE_IMAGE_COMPRESSION}
          disableXAnalytics={!!process.env.DISABLE_X_ANALYTICS}
          sentryDsn={process.env.NEXT_PUBLIC_SENTRY_DSN!}
          extensionId={process.env.EXTENSION_ID || ''}
          extensionStoreUrl={process.env.EXTENSION_STORE_URL || ''}
        >
          <MantineWrapper>
            <LayoutContext>
              <UtmSaver />
              {children}
            </LayoutContext>
          </MantineWrapper>
        </VariableContextComponent>
      </body>
    </html>
  );
}

'use client';

import { createContext, FC, ReactNode, useContext, useEffect } from 'react';
interface VariableContextInterface {
  stripeClient: string;
  billingEnabled: boolean;
  /** OpenAI key present — CopilotKit and CopilotTextarea are safe to mount. */
  aiEnabled: boolean;
  /**
   * Video clipping can run on this deployment (`isClippingEnabled`). Off, the
   * plan cards still list the clipping minutes, with a Soon badge.
   */
  clippingEnabled: boolean;
  /**
   * Comment automations are on for this deployment (`automationsEnabled`).
   * Off, nothing of them shows: no Channels panel, no page, no composer
   * picker.
   */
  automations?: boolean;
  /**
   * A link shortener is configured (`isShortLinkEnabled`). Without one the
   * backend never shortens a link and has no clicks to report, so the
   * shortlink preference and the short link statistics are not offered.
   */
  shortLinkEnabled: boolean;
  /**
   * Mail can actually be delivered. `/auth/forgot` always answers success so it
   * cannot be used to discover which addresses are registered, which means the
   * screen can never learn from the response that nothing was sent — so the
   * offer has to be withheld up front instead.
   */
  emailEnabled: boolean;
  /**
   * Customers get product news (`isProductNewsEnabled`). Sign-up says so and
   * Settings offers the switch only then.
   */
  productNewsEnabled: boolean;
  /**
   * REVIEW_ASK_URL holds an https address (`isReviewAskEnabled`). Only then
   * does the calendar mount the review ask banner, which asks the backend
   * whether this person is due.
   */
  reviewAskEnabled: boolean;
  /**
   * TRIAL_FEATURE_LOCKS (`isTrialFeatureLocksEnabled`): a trial holds back X,
   * Seedance, clipping and AI Copilot. Off (the default) nothing is locked in
   * the trial, so no lock card shows; the backend gates read the same switch.
   */
  trialFeatureLocks: boolean;
  passwordlessLogin: boolean;
  /** Solana wallet sign-in. Separate from billing; off unless WALLET_LOGIN. */
  walletLogin: boolean;
  /** Sign-up is off. Login hides Create account; /auth still checks can-register. */
  disableRegistration: boolean;
  turnstileSiteKey: string;
  onboardingVideoUrl: string;
  repositoryUrl: string;
  /** Store listing for this deployment's own browser extension build. */
  extensionStoreUrl: string;
  isGeneral: boolean;
  genericOauth: boolean;
  oauthLogoUrl: string;
  oauthDisplayName: string;
  mcpUrl?: string;
  /**
   * The backend's public address when it differs from backendUrl
   * (NEXT_PUBLIC_OVERRIDE_BACKEND_URL). The MCP server advertises it in OAuth
   * discovery, so the addresses Connections gives agents use it too.
   */
  overrideBackendUrl?: string;
  cloudflareUrl: string;
  mainUrl: string;
  frontEndUrl: string;
  /**
   * Where this deployment publishes its Terms and Privacy pages. Separate
   * from frontEndUrl because the app and the marketing site can live on
   * different hosts. Hosted PostQueen (billing on) falls back to
   * https://postqueen.ai; self-hosted stays empty unless LEGAL_URL is set.
   */
  legalUrl: string;
  /**
   * Affiliate programme of whoever runs this install. Read here rather than
   * from process.env in the menu: NEXT_PUBLIC_* is inlined when the image is
   * built, so a client component could never see a runtime value.
   */
  affiliateUrl: string;
  /**
   * Inbox behind the Help menu's Contact support and Report a bug rows.
   *
   * Sentry is the richer path for bugs, but it is optional and a deployment
   * without it still has to leave a way to reach a human — so this one has
   * a default rather than hiding its rows when unset. Whoever
   * runs the install should point it at their own inbox.
   */
  supportEmail: string;
  /** Release notes, if this deployment publishes any. Unset hides the row. */
  changelogUrl: string;
  /** Community/chat invite, if one exists. Unset hides the row. */
  communityUrl: string;
  plontoKey: string;
  storageProvider: 'local' | 'cloudflare';
  /**
   * Post files to the backend and let it write them to storage, instead of
   * having the browser upload to the bucket directly with a presigned URL.
   * Direct uploads are faster but fragile: anything that rewrites the request
   * on its way out — a privacy extension trimming query parameters, a corporate
   * proxy — invalidates the signature, and the browser reports the resulting
   * rejection as a CORS error that says nothing about the cause.
   */
  uploadViaServer: boolean;
  backendUrl: string;
  environment: string;
  uploadDirectory: string;
  facebookPixel: string;
  xPixel: string;
  xPixelEvents: string;
  linkedinPixel: string;
  linkedinPixelEvents: string;
  tiktokPixel: string;
  telegramBotName: string;
  neynarClientId: string;
  appleClientId: string;
  isSecured: boolean;
  disableImageCompression: boolean;
  disableXAnalytics: boolean;
  language: string;
  dub: boolean;
  sentryDsn: string;
  extensionId: string;
  googleAdsId?: string;
  googleAdsTrialTracking?: string;
  // Google Ads conversion labels of a plan paid at once and of a credits pack
  googleAdsSubscribeTracking?: string;
  googleAdsPurchaseTracking?: string;
  // DATAFAST_WEBSITE_ID, empty when DataFast is not configured
  dataFastWebsiteId?: string;
}
const VariableContext = createContext({
  stripeClient: '',
  billingEnabled: false,
  aiEnabled: false,
  clippingEnabled: false,
  automations: false,
  shortLinkEnabled: false,
  emailEnabled: false,
  productNewsEnabled: false,
  reviewAskEnabled: false,
  trialFeatureLocks: false,
  passwordlessLogin: false,
  walletLogin: false,
  disableRegistration: false,
  turnstileSiteKey: '',
  isGeneral: true,
  genericOauth: false,
  onboardingVideoUrl: '',
  repositoryUrl: '',
  extensionStoreUrl: '',
  oauthLogoUrl: '',
  googleAdsId: '',
  googleAdsTrialTracking: '',
  googleAdsSubscribeTracking: '',
  googleAdsPurchaseTracking: '',
  dataFastWebsiteId: '',
  oauthDisplayName: '',
  mcpUrl: '',
  overrideBackendUrl: '',
  cloudflareUrl: '',
  mainUrl: '',
  frontEndUrl: '',
  legalUrl: '',
  affiliateUrl: '',
  supportEmail: '',
  changelogUrl: '',
  communityUrl: '',
  storageProvider: 'local',
  uploadViaServer: false,
  plontoKey: '',
  backendUrl: '',
  uploadDirectory: '',
  isSecured: false,
  telegramBotName: '',
  facebookPixel: '',
  xPixel: '',
  xPixelEvents: '',
  linkedinPixel: '',
  linkedinPixelEvents: '',
  tiktokPixel: '',
  neynarClientId: '',
  appleClientId: '',
  disableImageCompression: false,
  disableXAnalytics: false,
  language: '',
  dub: false,
  sentryDsn: '',
  extensionId: '',
} as VariableContextInterface);
export const VariableContextComponent: FC<
  VariableContextInterface & {
    children: ReactNode;
  }
> = (props) => {
  const { children, ...otherProps } = props;
  useEffect(() => {
    if (typeof window !== 'undefined') {
      // @ts-ignore
      window.vars = otherProps;
    }
  }, []);
  return (
    <VariableContext.Provider value={otherProps}>
      {children}
    </VariableContext.Provider>
  );
};
export const useVariables = () => {
  return useContext(VariableContext);
};
export const loadVars = () => {
  // @ts-ignore
  return window.vars as VariableContextInterface;
};

'use client';

// CreateOrgUserDto nests SignupAttributionDto with class-transformer's @Type,
// which reads decorator metadata when the class is defined: load the
// polyfill before the DTO, as the other pages that import DTOs do.
import 'reflect-metadata';

import { FormProvider, SubmitHandler, useForm } from 'react-hook-form';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Button } from '@gitroom/react/form/button';
import { Input } from '@gitroom/react/form/input';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { classValidatorResolver } from '@hookform/resolvers/class-validator';
import { CreateOrgUserDto } from '@gitroom/nestjs-libraries/dtos/auth/create.org.user.dto';
import { useRouter, useSearchParams } from 'next/navigation';
import { LoadingComponent } from '@gitroom/frontend/components/layout/loading';
import clsx from 'clsx';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import {
  readClickIdsFromUrl,
  rememberSignupEvent,
  useAdIds,
  usePixelEvent,
  usePixelsEnabled,
} from '@gitroom/react/helpers/use.track';
import { adsConsentValue } from '@gitroom/frontend/components/layout/ads.consent';
import { TrackEnum } from '@gitroom/nestjs-libraries/user/track.enum';
import dynamic from 'next/dynamic';
import { WalletUiProvider } from '@gitroom/frontend/components/auth/providers/placeholder/wallet.ui.provider';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { getCookie } from 'react-use-cookie';
import { readAttribution } from '@gitroom/helpers/utils/utm.saver';
import { UNVERIFIED_PROVIDER_EMAIL } from '@gitroom/helpers/auth/account-security';
import { useDubClickId } from '@gitroom/frontend/components/layout/dubAnalytics';
import { AuthShell } from '@gitroom/frontend/components/auth/auth-shell';
import { AuthModeFooter, authSubtitleClass, authTitleClass } from '@gitroom/frontend/components/auth/auth-chrome';
const WalletProvider = dynamic(
  () => import('@gitroom/frontend/components/auth/providers/wallet.provider'),
  {
    ssr: false,
    loading: () => <WalletUiProvider />,
  },
);
// Same shape as the DTO the resolver validates, rather than a copy of it: the
// copy had drifted to `provider: string` and no `datafast_visitor_id`.
type Inputs = CreateOrgUserDto;
export function Register() {
  const getQuery = useSearchParams();
  const router = useRouter();
  const fetch = useFetch();
  const [provider] = useState(getQuery?.get('provider')?.toUpperCase());
  const [code, setCode] = useState(getQuery?.get('code') || '');
  const [state] = useState(getQuery?.get('state') || '');
  const [show, setShow] = useState(false);
  useEffect(() => {
    if (provider && code) {
      load();
    }
  }, []);
  const load = useCallback(async () => {
    const res = await fetch(
      `/auth/oauth/${provider?.toUpperCase() || 'LOCAL'}/exists`,
      {
        method: 'POST',
        body: JSON.stringify({
          code,
          state,
          // A new account opens here: its sign-up goes to the ads platforms
          // only with the visitor's yes
          ads_consent: adsConsentValue(),
        }),
      },
    );
    if (!res.ok) {
      // Google or Apple did not verify the address: the sign-in page says
      // so. Any other refusal goes back there as before.
      const message = await res.text().catch(() => '');
      router.replace(
        message === UNVERIFIED_PROVIDER_EMAIL
          ? '/auth/login?error=unverified_email'
          : '/auth/login',
      );
      return;
    }
    const body = await res.json();
    // A new account: the page is left at once, its pixels fire on the next
    rememberSignupEvent(body.track);
    if (body.linked) {
      router.replace('/settings?tab=account');
      return;
    }
    const { token } = body;
    if (token) {
      setCode(token);
      setShow(true);
    }
  }, [provider, code, router, fetch, state]);
  if (!code && !provider) {
    return <RegisterAfter token="" provider="LOCAL" />;
  }
  if (!show) {
    return <LoadingComponent />;
  }
  return (
    <RegisterAfter token={code} provider={provider?.toUpperCase() || 'LOCAL'} />
  );
}
function getHelpfulReasonForRegistrationFailure(httpCode: number) {
  switch (httpCode) {
    case 400:
      return 'Email already exists';
    case 404:
      return 'Your browser got a 404 when trying to contact the API, the most likely reasons for this are the NEXT_PUBLIC_BACKEND_URL is set incorrectly, or the backend is not running.';
  }
  return 'Unhandled error: ' + httpCode;
}
export function RegisterAfter({
  token,
  provider,
}: {
  token: string;
  provider: string;
}) {
  const t = useT();
  const { walletLogin, legalUrl, productNewsEnabled } = useVariables();
  const [loading, setLoading] = useState(false);
  const router = useRouter();
  const pixelsEnabled = usePixelsEnabled();
  const dub = useDubClickId();
  const pixelEvent = usePixelEvent();
  const adIds = useAdIds();
  const isAfterProvider = useMemo(() => {
    return !!token && !!provider;
  }, [token, provider]);
  const resolver = useMemo(() => {
    return classValidatorResolver(CreateOrgUserDto);
  }, []);
  const form = useForm<Inputs>({
    resolver,
    defaultValues: {
      providerToken: token,
      // Read off the query string, so it is a bare string until the DTO says
      // which providers exist.
      provider: provider as Inputs['provider'],
    },
  });
  const fetchData = useFetch();
  const email = form.watch('email');
  const password = form.watch('password');
  const company = form.watch('company');
  const canSubmit = isAfterProvider
    ? Boolean(String(company ?? '').trim())
    : Boolean(
        String(email ?? '').trim() &&
          String(password ?? '') &&
          String(company ?? '').trim(),
      );
  // After a provider round-trip only Organization is on the form, so a
  // refusal (registration closed, say) shows there.
  const errorField = isAfterProvider ? 'company' : 'email';
  const onSubmit: SubmitHandler<Inputs> = async (data) => {
    setLoading(true);
    await fetchData('/auth/register', {
      method: 'POST',
      body: JSON.stringify({
        ...data,
        // Read when the form is sent, not when it mounted: DataFast's script
        // runs after the page has loaded, so on a first visit that starts on
        // this page its cookie did not exist yet when the form mounted.
        datafast_visitor_id: getCookie('datafast_visitor_id'),
        ...(pixelsEnabled ? { trackSignup: true } : {}),
        // The answer on ads measurement, and an ad click in this page's
        // address, for the sign-up's server event
        ads_consent: adsConsentValue(),
        ...readClickIdsFromUrl(),
        // The visit this sign-up came from, as the checkout sends it. The
        // server keeps it while the activation link is opened, which may be
        // in another browser that has none of it.
        attribution: {
          ...readAttribution(),
          ...(dub ? { dub } : {}),
          // A pair or neither, as the checkout sends them.
          ...(getCookie('datafast_visitor_id') &&
          getCookie('datafast_session_id')
            ? {
                datafast_visitor_id: getCookie('datafast_visitor_id'),
                datafast_session_id: getCookie('datafast_session_id'),
              }
            : {}),
          // The ads ids, kept with the visit for a checkout in another
          // browser
          ...adIds(),
        },
      }),
    })
      .then(async (response) => {
        setLoading(false);
        if (response.status === 200) {
          // the server sent the sign-up to the ads platforms, the browser
          // pixels get the same event id: here when the activation step
          // follows on this page, else on the page the sign-up opens
          if (pixelsEnabled) {
            const { track } = await response.json().catch(() => ({}));
            if (response.headers.get('activate') !== 'true') {
              rememberSignupEvent(track);
            } else if (track) {
              pixelEvent(TrackEnum.CompleteRegistration, undefined, track, {
                email: data.email,
              });
            }
          }
          // Only the activation branch navigates from here. The other one
          // carries `onboarding`, which the fetch wrapper has already acted
          // on by the time this runs, so pushing a route on top of it raced
          // the browser and could land a signed-in user back on the sign-in
          // form holding a valid session.
          if (response.headers.get('activate') === 'true') {
            router.push('/auth/activate');
          }
        } else {
          const message = await response.text();
          // The provider sign-in behind this form is older than an hour or
          // already used. Nothing on the form can fix that: start over from
          // the sign-in page, as a failed `exists` does above.
          if (isAfterProvider && message === 'Invalid provider token') {
            router.replace('/auth/login');
            return;
          }
          form.setError(errorField, { message });
        }
      })
      .catch((e) => {
        form.setError(errorField, {
          message:
            'General error: ' +
            e.toString() +
            '. Please check your browser console.',
        });
      });
  };
  // The fields + submit shared by the email step and the after-OAuth path
  // (which only needs Company). email/password render only when not returning
  // from a provider round-trip.
  const emailFields = (
    <div className="flex flex-col gap-[12px]">
      <div className="flex flex-col gap-[8px] text-textColor">
        {!isAfterProvider && (
          <>
            <Input
              label="Email"
              translationKey="label_email"
              {...form.register('email')}
              type="email"
              autoFocus
              placeholder={t('email_placeholder', 'name@example.com')}
            />
            <Input
              label="Password"
              translationKey="label_password"
              {...form.register('password')}
              autoComplete="off"
              type="password"
              placeholder={t('password_placeholder', '••••••••')}
            />
          </>
        )}
        <Input
          label="Organization"
          translationKey="label_organization"
          {...form.register('company')}
          autoComplete="off"
          type="text"
          placeholder=""
        />
      </div>
      {/* Only claim the user agreed to terms when this deployment actually
          publishes them. Without LEGAL_URL these links resolved to pages the
          app does not serve, so self-hosted signups pointed at a 404 while
          still asserting agreement. Only after a provider round-trip: the
          first screen is AuthShell, which carries AuthTermsNotice, and
          two agreement lines on one form say the same thing twice. */}
      {!!legalUrl && isAfterProvider && (
        <div className={clsx('text-[12px] text-textItemBlur')}>
          {t(
            'by_registering_you_agree_to_our',
            'By registering you agree to our',
          )}
          &nbsp;
          <a
            href={`${legalUrl}/terms-of-service`}
            className="underline hover:font-bold text-newTextColor"
            rel="nofollow"
          >
            {t('terms_of_service', 'Terms of Service')}
          </a>
          &nbsp;
          {t('and', 'and')}&nbsp;
          <a
            href={`${legalUrl}/privacy-policy`}
            rel="nofollow"
            className="underline hover:font-bold text-newTextColor"
          >
            {t('privacy_policy', 'Privacy Policy')}
          </a>
          &nbsp;
        </div>
      )}
      {/* Customers get product news unless they turn it off, so they are told
          here, where they give the address, and how to get out of it. */}
      {productNewsEnabled && (
        <div className="text-[12px] text-textItemBlur">
          {t(
            'signup_product_news_notice',
            'We’ll email you product news now and then. Unsubscribe from any of them in one click.',
          )}
        </div>
      )}
      <div className="w-full flex">
        <Button
          type="submit"
          disabled={!canSubmit}
          className={
            canSubmit
              ? 'flex-1 rounded-[10px] !h-[52px] focus-visible:!outline-none'
              : 'flex-1 rounded-[10px] !h-[52px] !bg-pqBrandSoft !text-pqFocused !opacity-100 shadow-[inset_0_0_0_1px_color-mix(in_srgb,var(--brand)_28%,transparent)] focus-visible:!outline-none focus-visible:ring-0 focus-visible:ring-offset-0'
          }
          loading={loading}
        >
          {t('sign_up_1', 'Sign up')}
        </Button>
      </div>
    </div>
  );

  // Sign in / Create account sits next to the logo and again under the form.
  const subtitle = t(
    'sign_up_subtitle',
    'Connect your first channel in seconds.',
  );

  return (
    <FormProvider {...form}>
      <form className="flex-1 flex" onSubmit={form.handleSubmit(onSubmit)}>
        {isAfterProvider ? (
          // Returning from an OAuth round-trip: no provider choice, just the
          // remaining Company field.
          <div className="flex flex-col flex-1">
            <div className="flex flex-col gap-[4px]">
            <h1 className={authTitleClass}>
              {t('create_your_account', 'Create your account')}
            </h1>
            <p className={authSubtitleClass}>
              {subtitle}
            </p>
            </div>
            <div className="min-h-[320px] flex flex-col mt-[24px]">
              {emailFields}
              <AuthModeFooter />
            </div>
          </div>
        ) : (
          <AuthShell
            title={t('create_your_account', 'Create your account')}
            subtitle={subtitle}
            extraProviders={walletLogin ? <WalletProvider /> : undefined}
            emailStep={emailFields}
          />
        )}
      </form>
    </FormProvider>
  );
}

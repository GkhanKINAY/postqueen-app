'use client';

import { useState } from 'react';
import { useFetch } from '@gitroom/helpers/utils/custom.fetch';
import { Button } from '@gitroom/react/form/button';
import { Input } from '@gitroom/react/form/input';
import { useT } from '@gitroom/react/translation/get.transation.service.client';
import { useVariables } from '@gitroom/react/helpers/variable.context';
import { TurnstileWidget } from '@gitroom/frontend/components/auth/turnstile.widget';
import { adsConsentValue } from '@gitroom/frontend/components/layout/ads.consent';
import { rememberSignupEvent } from '@gitroom/react/helpers/use.track';

/**
 * Email-code step, rendered as the AuthShell `emailStep` on the sign-in screen
 * when PASSWORDLESS_LOGIN is on. Enter email -> receive a 6-digit code ->
 * verify.
 *
 * Sign-up does not use this. Making people wait on a mail round-trip at the
 * moment they have just decided to try the product is the expensive place to
 * spend it; signing in is rare, and is exactly when a password has been
 * forgotten, so the same round-trip is nearly free there.
 *
 * The backend still creates the account on first verify, so an unknown address
 * entered here does sign up. That is deliberate: it is the recovery path for
 * accounts that have no password to begin with.
 *
 * On a successful verify the shared fetch interceptor (layout.context) reads
 * the auth/onboarding/reload headers and redirects, so there is nothing to do
 * here on 200 beyond letting the navigation happen.
 */
export function OtpEmailStep({ submitLabel }: { submitLabel: string }) {
  const t = useT();
  const fetchData = useFetch();
  const { turnstileSiteKey } = useVariables();
  const [phase, setPhase] = useState<'email' | 'code'>('email');
  const [email, setEmail] = useState('');
  const [code, setCode] = useState('');
  const [captchaToken, setCaptchaToken] = useState('');
  // Bumped to render the captcha again: a token is spent once the server
  // has checked it, whatever the answer.
  const [captchaRound, setCaptchaRound] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState('');

  const requestCode = async (e?: { preventDefault?: () => void }) => {
    e?.preventDefault?.();
    if (!email || loading) return;
    setError('');
    setLoading(true);
    const res = await fetchData('/auth/otp/request', {
      method: 'POST',
      body: JSON.stringify({ email, captchaToken }),
    });
    setLoading(false);
    // Turnstile tokens are single-use; drop it so a resend, or another try
    // after a refusal, solves a fresh one.
    setCaptchaToken('');
    if (res.status === 200) {
      setPhase('code');
    } else {
      setCaptchaRound((round) => round + 1);
      setError(
        (await res.text()) || t('something_went_wrong', 'Something went wrong')
      );
    }
  };

  const verifyCode = async (e?: { preventDefault?: () => void }) => {
    e?.preventDefault?.();
    if (code.length !== 6 || loading) return;
    setError('');
    setLoading(true);
    const res = await fetchData('/auth/otp/verify', {
      method: 'POST',
      // The code can open a new account: its sign-up goes to the ads
      // platforms only with the visitor's yes
      body: JSON.stringify({ email, code, ads_consent: adsConsentValue() }),
    });
    // Success navigates via the fetch interceptor; only errors surface here,
    // and a new account's sign-up event, which the next page fires.
    if (res.status === 200) {
      rememberSignupEvent((await res.json().catch(() => ({})))?.track);
    }
    if (res.status !== 200) {
      setLoading(false);
      setError(
        (await res.text()) || t('invalid_or_expired_code', 'Invalid or expired code')
      );
    }
  };

  if (phase === 'email') {
    return (
      <form onSubmit={requestCode} className="flex flex-col gap-[12px]">
        <div className="text-textColor">
          <Input
            label="Email"
            translationKey="label_email"
            name="email"
            disableForm
            removeError
            value={email}
            onChange={(e) => setEmail(e.target.value)}
            type="email"
            autoFocus
            placeholder={t('email_placeholder', 'name@example.com')}
          />
        </div>
        {turnstileSiteKey && (
          <TurnstileWidget
            key={captchaRound}
            siteKey={turnstileSiteKey}
            onToken={setCaptchaToken}
          />
        )}
        {error && <p className="text-red-400 text-[13px]">{error}</p>}
        <div className="w-full flex mt-[12px]">
          <Button
            type="submit"
            className="flex-1 rounded-[10px] !h-[52px]"
            loading={loading}
            disabled={!!turnstileSiteKey && !captchaToken}
          >
            {t('send_code', 'Send code')}
          </Button>
        </div>
      </form>
    );
  }

  return (
    <form onSubmit={verifyCode} className="flex flex-col gap-[12px]">
      <p className="text-[13px] text-textItemBlur">
        {t('code_sent_to', 'We sent a 6-digit code to')}{' '}
        <span className="text-newTextColor font-[500]">{email}</span>
      </p>
      <div className="text-textColor">
        <Input
          label="Code"
          translationKey="label_code"
          name="code"
          disableForm
          removeError
          value={code}
          onChange={(e) =>
            setCode(e.target.value.replace(/\D/g, '').slice(0, 6))
          }
          type="text"
          inputMode="numeric"
          autoComplete="one-time-code"
          autoFocus
          placeholder={t('six_digit_code', '6-digit code')}
        />
      </div>
      {error && <p className="text-red-400 text-[13px]">{error}</p>}
      <div className="w-full flex mt-[12px]">
        <Button
          type="submit"
          className="flex-1 rounded-[10px] !h-[52px]"
          loading={loading}
        >
          {submitLabel}
        </Button>
      </div>
      <div className="flex items-center justify-between text-[13px] mt-[4px]">
        <button
          type="button"
          className="underline text-textItemBlur hover:font-bold"
          onClick={() => {
            setPhase('email');
            setCode('');
            setError('');
          }}
        >
          {t('use_a_different_email', 'Use a different email')}
        </button>
        <button
          type="button"
          className="underline text-textItemBlur hover:font-bold disabled:opacity-50"
          onClick={() => {
            // With a captcha, a fresh token is required, so return to the email
            // step to re-solve rather than replaying a spent token.
            if (turnstileSiteKey) {
              setPhase('email');
              setCode('');
              setError('');
            } else {
              requestCode();
            }
          }}
          disabled={loading}
        >
          {t('resend_code', 'Resend code')}
        </button>
      </div>
    </form>
  );
}

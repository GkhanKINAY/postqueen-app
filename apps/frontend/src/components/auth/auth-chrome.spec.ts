import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';

const chrome = readFileSync(
  fileURLToPath(new URL('./auth-chrome.tsx', import.meta.url)),
  'utf8'
);
const shell = readFileSync(
  fileURLToPath(new URL('./auth-shell.tsx', import.meta.url)),
  'utf8'
);
const register = readFileSync(
  fileURLToPath(new URL('./register.tsx', import.meta.url)),
  'utf8'
);

const layout = readFileSync(
  fileURLToPath(new URL('../../app/(app)/auth/layout.tsx', import.meta.url)),
  'utf8'
);
const appLayout = readFileSync(
  fileURLToPath(new URL('../../app/(app)/layout.tsx', import.meta.url)),
  'utf8'
);
const oidc = readFileSync(
  fileURLToPath(new URL('./login.with.oidc.tsx', import.meta.url)),
  'utf8'
);
const en = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        '../../../../../libraries/react-shared-libraries/src/translation/locales/en/translation.json',
        import.meta.url
      )
    ),
    'utf8'
  )
);

describe('auth mode chrome', () => {
  it('puts create-account next to the logo, keeps the footer, and drops the title tabs', () => {
    assert.match(chrome, /data-pq="auth-header-cta"/);
    assert.match(chrome, /flex w-full items-center justify-between/);
    assert.match(chrome, /t\('create_a_new_account', 'Create a new account'\)/);
    assert.match(chrome, /t\('dont_have_an_account'/);
    assert.match(chrome, /t\('create_one', 'Create one'\)/);
    assert.match(shell, /AuthModeFooter/);
    assert.doesNotMatch(chrome, /AuthModeSwitch/);
    assert.doesNotMatch(shell, /AuthModeSwitch/);
    assert.doesNotMatch(register, /AuthModeSwitch/);
    assert.doesNotMatch(chrome, /create_account_tab/);
    assert.match(
      layout,
      /max-w-\[452px\][\s\S]*AuthNav[\s\S]*AuthFooter/
    );
    // The split is 45/55, not even: the form column is pinned and the product
    // panel takes the rest. Asserting the exact width covers the old 46% and
    // 50/50 shapes without needing a doesNotMatch per superseded value.
    assert.match(layout, /lg:w-\[45%\]/);
    assert.match(layout, /pt-12/);
    assert.doesNotMatch(layout, /py-\[24px\]/);
    assert.match(
      chrome,
      /font-display text-pretty text-\[28px\] font-semibold leading-\[130%\] tracking-\[-1\.12px\] text-pqText/
    );
    assert.match(
      chrome,
      /text-\[16px\] font-normal leading-\[150%\] text-pqMuted/
    );
    assert.match(chrome, /rounded-\[8px\] border border-pqBorder/);
    assert.doesNotMatch(chrome, /rounded-full border border-pqBorder/);
    assert.match(shell, /flex flex-col gap-\[4px\]/);
    assert.match(shell, /authTitleClass/);
    assert.match(shell, /authSubtitleClass/);
    assert.match(
      appLayout,
      /isBillingEnabled\(\) \? 'https:\/\/postqueen\.ai'/
    );
  });
});

describe('terms agreement line', () => {
  it('sits under the form on every AuthShell screen, so login, the code step and every provider are covered', () => {
    assert.match(chrome, /export const AuthTermsNotice/);
    assert.match(
      chrome,
      /t\(\s*'by_continuing_you_agree_to_our',\s*'By continuing, you agree to our',?\s*\)/
    );
    assert.match(chrome, /\$\{legalUrl\}\/terms-of-service/);
    assert.match(chrome, /\$\{legalUrl\}\/privacy-policy/);
    assert.match(
      shell,
      /\{emailStep\}\s*<AuthTermsNotice \/>\s*<AuthModeFooter \/>/
    );
    assert.equal(
      en.by_continuing_you_agree_to_our,
      'By continuing, you agree to our'
    );
  });

  it('stays hidden where LEGAL_URL is unset', () => {
    assert.match(
      chrome,
      /AuthTermsNotice = \(\) => \{[\s\S]*?if \(!legalUrl\) \{\s*return null;/
    );
  });

  it('shows one line per screen: register keeps its own only after a provider round-trip', () => {
    assert.match(register, /\{!!legalUrl && isAfterProvider && \(/);
    assert.doesNotMatch(register, /<AuthTermsNotice/);
  });

  it('covers the OIDC sign-up shown while registration is closed', () => {
    assert.match(oidc, /<OauthProvider \/>[\s\S]*<AuthTermsNotice \/>/);
  });
});

describe('an email sign-up waiting on its activation link', () => {
  const activate = readFileSync(
    fileURLToPath(new URL('./activate.tsx', import.meta.url)),
    'utf8'
  );

  it('sends the visit it came from, which the checkout may not find', () => {
    // The checkout's own fields (first.billing.component.tsx), so the server
    // can fill them in when the link is opened in another browser.
    assert.match(register, /attribution: \{\s*\.\.\.readAttribution\(\),/);
    assert.match(register, /\.\.\.\(dub \? \{ dub \} : \{\}\)/);
    // The DataFast ids as a pair or not at all, as the checkout sends them.
    assert.match(
      register,
      /getCookie\('datafast_visitor_id'\) &&\s*getCookie\('datafast_session_id'\)/
    );
  });

  it('can send the email again, or go back for a mistyped address', () => {
    assert.match(activate, /fetch\('\/auth\/resend-activation'/);
    // Back to the sign-up form, as the auth footer links it, and only where
    // it takes sign-ups.
    assert.match(
      activate,
      /\{!disableRegistration && \([\s\S]*?t\('wrong_email_address', 'Used the wrong address\?'\)[\s\S]*?href="\/auth"[\s\S]*?t\('create_one', 'Create one'\)/
    );
    assert.doesNotMatch(activate, /'create_account'/);
  });
});

describe('a Google or Apple address the provider did not verify', () => {
  const login = readFileSync(
    fileURLToPath(new URL('./login.tsx', import.meta.url)),
    'utf8'
  );
  const otp = readFileSync(
    fileURLToPath(new URL('./otp-email-step.tsx', import.meta.url)),
    'utf8'
  );

  it('is said on the sign-in page, by a code rather than the text', () => {
    assert.match(
      register,
      /message === UNVERIFIED_PROVIDER_EMAIL\s*\?\s*'\/auth\/login\?error=unverified_email'\s*:\s*'\/auth\/login'/
    );
    assert.match(
      login,
      /useSearchParams\(\)\?\.get\('error'\) === 'unverified_email'/
    );
    assert.match(login, /\{unverifiedEmail && \([\s\S]*?'provider_email_not_verified'/);
  });

  it('a refused code request solves a fresh captcha', () => {
    // The token is spent once the server checked it, whatever the answer.
    assert.match(otp, /setCaptchaToken\(''\);\s*if \(res\.status === 200\)/);
    assert.match(otp, /setCaptchaRound\(\(round\) => round \+ 1\)/);
    assert.match(otp, /<TurnstileWidget\s+key=\{captchaRound\}/);
  });
});

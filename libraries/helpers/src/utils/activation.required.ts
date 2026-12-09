/**
 * Whether a local sign-up must click an emailed link before it can log in.
 *
 * On unless a deployment opts out with `REQUIRE_EMAIL_ACTIVATION=false`, as
 * upstream does it: an email+password account is not usable until its inbox
 * is proven. Without that anyone could hold an account under somebody else's
 * address. Callers pair this with a configured email provider, because
 * requiring activation with nothing able to send the link would lock every
 * new account out, so an install that cannot send mail stays without it.
 *
 * Sign-ins that prove the inbox themselves (an emailed code, Google or Apple
 * with a verified address) never wait on the link.
 */
export const isEmailActivationRequired = () =>
  process.env.REQUIRE_EMAIL_ACTIVATION !== 'false';

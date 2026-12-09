/**
 * Whether a free trial holds back the features that cost the most per use:
 * connecting X, Seedance video, clipping and the in-app AI Copilot. Off unless
 * TRIAL_FEATURE_LOCKS=true.
 *
 * Off, the trial is the whole product, as in Postiz: everything that costs
 * money per use spends the trial's credits, which bound it (owner,
 * 2026-12-09). On, those features wait for the first payment and each one
 * offers to end the trial now (the X 406, the video and clipping 406s, the
 * Copilot lock card).
 *
 * Read by every backend gate (`integration.service.ts` assertConnectAllowed,
 * `media.service.ts`, `clipping.service.ts`) and passed to the frontend as
 * `trialFeatureLocks`, so the lock cards show exactly when the API refuses.
 * The trial itself, its checks and its anti-abuse rules do not depend on it.
 */
export const isTrialFeatureLocksEnabled = () =>
  process.env.TRIAL_FEATURE_LOCKS === 'true';

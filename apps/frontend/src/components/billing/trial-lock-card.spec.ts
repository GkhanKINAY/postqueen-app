import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { useTrialFeatureLocked } from './trial-lock-card.tsx';
import { UserContext } from '../layout/user.context.tsx';
import { VariableContextComponent } from '@gitroom/react/helpers/variable.context';

// The components render through the classic JSX transform here, which looks
// React up as a global.
(globalThis as any).React = React;

const read = (rel: string) =>
  readFileSync(fileURLToPath(new URL(rel, import.meta.url)), 'utf8');

const card = read('./trial-lock-card.tsx');
const agent = read('../agents/agent.tsx');
const composer = read('../new-launch/compose.ai.assistant.tsx');
const addChannel = read('../launches/add.provider.component.tsx');
const context = read(
  '../../../../../libraries/react-shared-libraries/src/helpers/variable.context.tsx'
);
const layouts = ['(app)', '(provider)', '(extension)'].map((group) =>
  read(`../../app/${group}/layout.tsx`)
);

// TRIAL_FEATURE_LOCKS: off (the default) the trial is the whole product and
// no lock card shows; on, X and AI Copilot wait for the first payment, as the
// backend's gates do with the same switch.
describe('the trial lock cards follow TRIAL_FEATURE_LOCKS', () => {
  it('reach the frontend the way the other switches do', () => {
    assert.match(context, /trialFeatureLocks: boolean;/);
    assert.match(context, /trialFeatureLocks: false,/);
    for (const layout of layouts) {
      assert.match(layout, /trialFeatureLocks=\{isTrialFeatureLocksEnabled\(\)\}/);
    }
  });

  /** What useTrialFeatureLocked answers for this switch and this person. */
  const locked = (
    trialFeatureLocks: boolean,
    user: { isTrailing?: boolean; lifetimePaymentPending?: boolean }
  ) => {
    const Probe = () =>
      React.createElement('i', null, String(useTrialFeatureLocked()));
    return renderToStaticMarkup(
      React.createElement(
        VariableContextComponent as any,
        { trialFeatureLocks },
        React.createElement(
          UserContext.Provider,
          { value: user as any },
          React.createElement(Probe)
        )
      )
    );
  };

  it('lock nothing in the trial with the switch off, as the API does', () => {
    assert.equal(locked(false, { isTrailing: true }), '<i>false</i>');
    assert.equal(locked(false, { isTrailing: false }), '<i>false</i>');
  });

  it('lock a trialing workspace with the switch on, and nobody past the trial', () => {
    assert.equal(locked(true, { isTrailing: true }), '<i>true</i>');
    assert.equal(locked(true, { isTrailing: false }), '<i>false</i>');
  });

  it('lock a founding fee still owed after its trial either way', () => {
    assert.equal(locked(false, { lifetimePaymentPending: true }), '<i>true</i>');
    assert.equal(locked(true, { lifetimePaymentPending: true }), '<i>true</i>');
  });

  // Wiring: the screens take the lock from the hook above.
  it('lock AI Copilot, page and composer, through that hook', () => {
    for (const source of [agent, composer]) {
      assert.match(source, /const trialLocked = useTrialFeatureLocked\(\);/);
      assert.match(source, /\{trialLocked && \(\s*<TrialLockCard/);
    }
  });

  it('lock a trialLocked provider in Add Channel through that hook', () => {
    assert.match(addChannel, /const lockedForTrial = useTrialFeatureLocked\(\);/);
    assert.match(addChannel, /locked=\{!!step\.trialLocked && lockedForTrial\}/);
    assert.match(addChannel, /item\.trialLocked && lockedForTrial/);
  });
});

describe('the date a lock card gives', () => {
  // A Stripe trial starts at checkout: signup + 7 days was the wrong day.
  it("is Stripe's trial end for a workspace on a Stripe plan", () => {
    assert.match(
      card,
      /const stripePlan =\s*!!user\?\.tier && user\.tier\.current !== 'FREE' && !user\.isLifetime;/
    );
    assert.match(card, /useRenewal\(\s*stripePlan && isAdmin/);
    assert.match(card, /renewal\?\.trialing && renewal\.renewsAt/);
    assert.match(card, /new Date\(renewal\.renewsAt \* 1000\)/);
  });

  it('is the window from signup only without a Stripe plan, and never a guess', () => {
    assert.match(
      card,
      /: stripePlan\s*\? stripeTrialEnd\s*: trialWindow\(user\?\.createdAt\)\.endsAt;/
    );
    // no date known: the line without one
    assert.match(card, /'or_wait_until_trial_ends'/);
  });
});

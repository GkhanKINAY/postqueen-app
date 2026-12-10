# Taking commits from upstream

PostQueen is a fork of [`gitroomhq/postiz-app`](https://github.com/gitroomhq/postiz-app).
Upstream keeps fixing things we still have, so we keep taking their work — but the
frontend here is a full redesign and the two trees have diverged far enough that
"merge upstream/main" is not an option.

This is how the sync is done, written after the first full one so the next is
cheaper.

## What the divergence actually looks like

Measured at the August 2026 sync, fork point `c90b6c62`:

| | |
|---|---|
| Upstream commits since the fork | 42 |
| Ours | 335 |
| Files upstream touched | 78 |
| Of those, files we had also touched | 68 |

That 87% overlap sounds fatal and is not. Our changes to the provider files are
**one or two lines each** — a `category` and a `trialLocked` property — so most
"conflicts" are a two-line resolution. The real work concentrates in three
places: the frontend components we rewrote, `post.activity.ts`, and anything
that collides on a filename.

## Rules

**Cherry-pick in date order, never by theme.** This is the one that cost the most
to learn. These commits form a dependency chain: the pending-post contract is
commit 12 of 42 and later commits patch the methods it introduces. Batching by
theme pulled commits past their own foundations and collided three separate
times. After switching to chronological order, one run landed ten of eleven
commits with no conflict at all.

Group *consecutive* runs into a PR. Do not group by subject matter.

**Always check for a workflow filename collision.** Upstream wrote a
`post.workflow.v1.0.6.ts` exporting `postWorkflowV106` — so had we, for a
different fix, 386 lines apart. A workflow replays against the code it started
with, so overwriting one that is running breaks every post in flight with a
non-determinism error. Theirs became our v1.0.7; ours was left byte-identical.
Check this before every sync, not just when something looks suspicious.

**Take their structure, keep our improvement.** Almost every conflict in the
first sync had this shape. Worked examples:

- `postSocial` split into `postSocialInternal` — took the split, kept
  `isBillingEnabled()` over their bare `STRIPE_SECRET_KEY` check.
- `sendWebhooks` — took their outer try, kept our three-argument scoped payload
  and abort timeout.
- Impersonation dropdown — took their sizing, kept `border-pqLine` over their
  deprecated `border-customColor6`.

**Never copy deprecated tokens or their branding.** `text-customColor*` is on
this repo's deprecated list, and hex literals do not belong in components.
Upstream markup also carries `docs.postiz.com` links and Postiz product names.

**Check whether we already fixed it, and better.** Several upstream commits
duplicated work we had done. Sometimes theirs superseded ours (their duplicate-
post guard sets `posted` before `updatePost`, covering a case ours did not, so
ours was dropped rather than layered on). Sometimes ours was better and theirs
was dropped — our `fail()` helper on AI video stays quiet when the user
dismissed the billing dialog and is translated; upstream's replacement is a
hardcoded English toast.

**Merge translation key sets, do not choose a side.** And take only the keys
belonging to the commit being picked: upstream's side of a conflict carries keys
from commits not yet picked, which would otherwise scatter dead strings for
unbuilt features across sixteen locales.

**Some commits are theirs, not ours.** `48bf76af` points the security policy at
`postiz.gadvisory.org`, upstream's own advisory intake. Taking it would send
anyone reporting a vulnerability in our product to a different company.

## Verification, per PR

```
scripts/ui-migration-check.sh   # in a throwaway worktree
pnpm run lint
```

Baselines move on a feature addition, and that is fine when it is **additions
only** — the shape to be suspicious of is a removal. Run `--update`, commit the
baseline, and say why in `docs/ui-migration-log.md`.

Typecheck all three apps. Upstream's own tree is not always clean against ours:
`e287a14d` arrived with three `@ts-ignore` comments that suppress the *next
line*, and two of those expressions wrap, so the error landed on the
continuation line and the backend would not compile.

## August 2026: what happened

**41 of 42 taken, 1 skipped.** Seven PRs, #38 through #44, released as v3.4.0.
Every taken commit carries its upstream hash in the message; `48bf76af` is the
only one not present, for the reason above.

Highlights worth remembering: provider uploads no longer buffer whole videos
into a container capped at 4 GB; the pending-post contract landed as v1.0.7; SSRF
protection reaches the axios paths; publishing an already-published post now
needs an explicit opt-in.

## September 2026: what happened

**79 commits past the watermark: 53 taken, 8 already here or empty once
adapted, 18 skipped.** Six PRs: #60, #61, #62, #64, #65 and the one that moved
this watermark (#63 was a Next.js security hotfix raised during the sync).
Every taken commit carries its upstream hash in the message.

**Post workflow numbers now lag upstream's.** Our v1.0.7 is upstream's v1.0.6
(the August collision above). Upstream then wrote v1.0.7 through v1.1.2 in a
month. None of the intermediate ones ever ran here, and a workflow file on
`main` can never change again, so none was taken: each commit that introduced
one came in without the file, its export and its start-name bumps (three of
them were nothing else, and are logged as empty). The final one, upstream's
v1.1.2, is our **v1.0.8**: the same file with three lines changed, the
generated Prisma import, the function name and the `startChild` that re-queues
a repeat post.

**Our v1.0.9 is ours, not upstream's** (September, after this sync): v1.0.8
plus a claim on the post before it is published (`claimPost`, `Post.publishClaim`),
a failed comment marking the comment instead of the root post, no "Already
posted" error on a run that finds the post already published, and a single
failure for a channel whose setup was never finished. We have since written
v1.0.10 through v1.0.12 ourselves (October 2026: v1.0.12, `postWorkflowV1012`,
is the one running, still after the December 2026 sync). So upstream's next
post workflow becomes our **v1.0.13**:
take only the newest, adapt the three lines above, carry our own changes into
it (the header comments of v1.0.9 to v1.0.12 list them), and move both call
sites (`posts.service.ts`, and the missed-posts sweep in `post.activity.ts`).

Lessons, in the order they cost time:

- **A local typecheck can pass on an import that does not exist.** Upstream
  still imports `@prisma/client`; this fork generates its client into
  `database/prisma/generated`. A stale `@prisma/client` left in node_modules
  kept `tsc` quiet, and CI, installing clean, failed. Grep every batch for
  `from '@prisma/client'` before pushing.
- **Schema changes need a migration here; upstream ships none.**
  `PRISMA_MIGRATE=true` installs only apply `migrations/`. Generate each one
  from the app root (the Prisma config is read from the working directory):
  `pnpm exec prisma migrate diff --from-schema <previous> --to-schema <current> --script`.
  It catches what a hand-written one misses: making a relation optional turns
  its foreign key from ON DELETE RESTRICT into SET NULL.
- **Upstream lands some commits twice**, through two branches. Same patch-id,
  different hash; the second is logged as a duplicate, not taken twice.
- **Upstream's hosted service shows up in their diffs**:
  `claude.ai/directory/postiz`, `mcp.postiz.com`, their ChatGPT app listing,
  `docs.postiz.com`. Taking them sends our users to their product.
- **A fix of ours can be undone by a refactor of theirs.** When upstream moves
  code into a new method (`validateVideoRequest`, the billing provider switch),
  the check we had hardened in the old place arrives in its original form in
  the new one. Resolving the conflict is not enough; re-apply the hardening.

## September 2026 (second sync): what happened

**64 commits past the watermark (`c9382d98..6f107801`): 31 taken, 5 already
here or empty, 10 skipped, 18 left for an owner decision.** One branch,
`sync/upstream-2026-09`, picked in `git log --reverse` order. Every taken
commit carries its upstream hash; the ones that needed more than a conflict
resolution say how in an "Adapted for this fork" paragraph. Commits of our
own follow the picks: one carries an upstream fix into code only this fork
has (Facebook per-post video statistics), and the rest answer a review of the
picked code. The review found upstream's signer throttle keyed on a header
the client writes, so it could be bypassed; a closed Farcaster approval view
that kept polling and later closed whatever modal was open; a Threads preview
still cropping by characters; and mixed forms of address in German and
Spanish.

Measured first, because it was asked: a trial `git merge-tree` of
`upstream/main` into `main` conflicts in 145 files, and would also have added
upstream's `post.workflow.v1.1.2.ts` next to our identical v1.0.8 and reopened
every skip below. Cherry-picking stays the method.

What landed: the three the owner asked for (LinkedIn Page connect no longer
takes over the personal LinkedIn channel, `03bea3de`; Pinterest per-Pin
statistics read `summary_metrics`, `8f92a37e`; Farcaster login and connect
through Neynar managed signers, `2c2f788e` and four follow-ups), plus Facebook
video/reel analytics, curated `(#200)` messages on Facebook and Instagram, a
reconnect flag for Facebook channels holding a user token, TikTok's image-size
check, Bluesky disconnecting only on a
4xx, Threads counted in UTF-8 bytes, Instagram collaborators on the carousel
container, email claims for DCR clients on verified domains,
`client_secret_basic` on the token endpoint, Sentry sampling, admin stats per
creation source, the Change Bot Picture picker and custom-fields reconnect.

Lessons, in the order they cost time:

- **A fix can target code the redesign removed.** `ed721b4f` fixes the
  launches channel menu, which this fork no longer renders. The same bug lived
  in the Channels page's reconnect, so that is where it went. Most other
  surfaces already send a reconnect to that page through
  `useOpenReconnectInChannels`; three refresh-URL factories remain
  (`agents/agent.tsx`, `platform-analytics/platform.analytics.tsx`,
  `platform-analytics/render.analytics.tsx`) and would pick the fix up by
  switching to that hook.
- **Read a picked guard as if it were ours.** `889f87f4`'s throttle trusted
  the first `X-Forwarded-For` entry, which our own
  `ThrottlerBehindProxyGuard` comment already warns against; our nginx
  appends to that header, so the last entry is the only one a client cannot
  write.
- **This fork has some paths twice.** Pinterest and Facebook each have
  upstream's single-post `postAnalytics` and our per-post `postsAnalytics`
  (the statistics tables). Both upstream fixes touched only the first, so both
  were carried into the second: inside the `8f92a37e` pick, and as a follow-up
  commit for Facebook.
- **Upstream's translation tool back-fills unrelated keys** into every locale
  of whatever commit it runs on. `2c2f788e` carried the onboarding strings of
  the modal skipped last time, and `"apple": "Elma"` (the fruit) in Turkish.
  Take only the picked commit's keys, and check the Turkish register.
- **A dependency change needs a real install to verify.** The sync worktree's
  `node_modules` was a symlink into the main checkout; it was replaced by a
  local `pnpm install`, so `qrcode` could be added and the lockfile
  regenerated without touching the main checkout, and so `tsc` saw what CI
  sees.

## September 2026 (third sync): what happened

**The 18 left for an owner decision, plus 21 new commits (`6f107801..8b84b0dc`).**
The owner's word on the 18 was to take everything that can be taken without
breaking the app, and the clipping port above followed from it. Of the 18:
16 taken (the eight superadmin commits as one adapted commit without their
cross-tenant header, and the Mastra mirror measured rather than copied), 2
left out because they only serve that header. Of the 21: 11 taken, 5 already
here, 5 skipped.
The second sync's branches, the five fix branches of the same day
(`fix/mcp-oauth-discovery`, `fix/hashnode-endpoint`, `fix/platform-limit-validation`,
`fix/connect-guides`, `chore/remove-medium`) and all of this landed together.

What landed from the 18: URL uploads that stream to a temp file instead of
buffering the body (`118d89c0`, onto our spooled upload path); the MCP OAuth
issuer split with `/mcp-oauth-chatgpt` (`2a0d6885`, `48490b81`, on the
base-path fix so `/api` survives); Mastra 1.67 and CopilotKit 1.72
(`c589175a`); the MCP upload widget (`2c29ea3e`, `c6bfe135`, `1251b5a0`, on
`spooledFileInterceptor` and `CustomFileValidationPipe`, so the allow-list and
the video normalizer apply to it); and the superadmin debug endpoints
(`facc77d8` and seven follow-ups), for the calling organization only.

From the 21: Facebook page analytics throws on a Graph error instead of
caching an empty result, Facebook reels get statistics, Google Business posts
link to Google's `searchUrl`, Slack's `ok: false` answers fail the post
instead of marking it published, Sentry stops tracing MCP stream GETs and
samples at 0.1, clipping asks for
the fit before it starts and gets public API endpoints, and a multipart
`.mov` or `.mp4` is accepted in either ISO brand.

Lessons, in the order they cost time:

- **Measure the Mastra mirror; do not copy upstream's.** Upstream mirrored its
  own production database, which carries tables, types and index names from
  Mastra versions this fork's tables were never created with (`mastra_threads.metadata`
  is text here, not jsonb). The mirror in `schema.prisma` is now what
  `migrate deploy` plus Mastra's own `PostgresStore.init()` produce on an
  empty database, read back with `prisma db pull`. Do the same after every
  `@mastra/*` upgrade: `prisma migrate diff` from that database to the
  schema must list nothing for `mastra_*`, and from the previous schema to
  the new one it must contain no DROP of a column that holds data.
- **Prisma 7 refuses `db push --accept-data-loss` from an agent** without the
  user's consent text. Do not work around it. `migrate deploy` onto a scratch
  database is the production path anyway, and `migrate diff` reads, it
  never writes.
- **The same diff found six columns no migration adds** (`Post.publishClaim`,
  `Integration.autoDisabledAt`, `Organization.subscriptionEndedAt`, three
  subscription tiers). They date from before production moved to
  `PRISMA_MIGRATE`. `20260922120000_db_push_catch_up` adds them with
  `IF NOT EXISTS`, which changes nothing where they exist.
- **Our `ULTIMATE` is not upstream's.** Since
  `20260924120000_rename_agency_to_ultimate` the top plan (formerly `AGENCY`)
  is keyed `ULTIMATE`, and upstream's own `ULTIMATE` tier ($99 / $950, 100
  channels) is our retired `LEGACY_ULTIMATE`. An upstream hunk that touches
  `ULTIMATE` in `pricing.ts`, the `SubscriptionTier` enum or the RevenueCat
  parser means `LEGACY_ULTIMATE` here and has to be merged by hand. `AGENCY`
  is still accepted as input through `TIER_ALIASES`.
- **Upstream's CVE fixes can arrive after ours.** CVE-2026-94455 and -94456
  were both closed here earlier and more strictly (a separate
  `ENTERPRISE_SECRET`; a CSPRNG behind `makeId` itself rather than a second
  function every caller has to remember).
- **Read a support tool as an attack surface.** `x-postiz-org` makes a
  superuser organization's API key a key to every tenant, and this fork puts
  that key in the `/mcp/<key>` URL people paste into AI clients. The
  endpoints came in for the calling organization only; impersonation in the
  web app, session based and superuser only, stays the way to look into a
  customer's workspace.

## September 2026 (fourth sync): what happened

**42 commits past the watermark (`5ff9e0b2..374fb202`, merges not counted):
38 taken, 1 already here, 3 skipped.** The first run since `main` records
upstream as merged, so `main..upstream/main` listed exactly these. Five PRs:
the fixes (#261), the preview comments on their own because they carry a
schema change and a restyle (#262), three commits upstream merged while
those were in review (#263), the `-s ours` merge (#264), and the preview
opened before publishing with the MCP preview link that needs it (#265).

What landed: platform errors mapped to readable reasons or the right outcome
(Instagram checkpoints and container errors, five Facebook Graph rejections
and a page without a page token, six X rejections plus Unauthorized media
uploads, Threads container retries, Pinterest
board ids, Lemmy, VK, Telegram and Dribbble); tag deletion cleaning up its
post assignments; a deleted post group answering 404; the uploader not
calling `clear()` mid-upload; three third-party errors kept away from
Sentry's report dialog; connected OAuth clients in the admin stats;
upstream's inline comments on `/p/:id`; and, from the late three, a checkout
that says so when Stripe.js is blocked, Instagram's 2207085 video error, and
the activation page no longer reading a response it is navigating away from.

Lessons, in the order they cost time:

- **Upstream's preview is a review step before publishing.** `f95bd486`
  (2026-08-09) had limited `/p/:id` to published posts and stopped it naming
  the owning organization. The comments first came in published-only to
  match, and `8c63e686` (the MCP schedule tool handing out `/p/<id>` for a
  post just scheduled) was skipped for it. The owner then chose upstream's
  way (2026-09-25, #265): every state is shown again, the Preview button is
  back on every post, and `8c63e686` is taken. What stays from `f95bd486` is
  the field picking: the page is still not told the owning organization, so
  a signed-in viewer's `canResolve` comes from `GET /posts/:id/comments`. An
  unpublished post's page asks crawlers not to index it.
- **Upstream keyed a new public rate limit on the first X-Forwarded-For entry
  again**, this time inside the global guard. The second sync's lesson
  applies unchanged: `ThrottlerRealIpGuard` on the route, global guard left
  alone.
- **Upstream brought its own captcha (Google reCAPTCHA); this fork already
  has one.** Anonymous comments use the Turnstile check of the passwordless
  login instead: a `preview_comment` action in `AbuseGuardService`, on by
  default once `TURNSTILE_SECRET` is set, and `TurnstileWidget` in the name
  dialog. No new env, no Google script on the page. Look for an existing
  mechanism before taking a second one along with a feature.
- **`/p/:id` has no `ViewportProvider`**, so `useViewport().touch` is always
  false there and the comments pane is inline at every width. Mobile
  behaviour on that page cannot hang off the viewport context.
- **The migration check's api list only sees `fetch()` of a literal path.**
  A path chosen by a ternary or held in a variable drops out of the list
  and reads as a removed endpoint. Write each call as its own literal.
- **Upstream keeps merging while a sync is in review.** Three commits landed
  after the watermark had been picked. Check `main..upstream/main` again
  right before the `-s ours` merge, and merge an exact hash, so what is
  recorded as handled is only what was.
- **Never take upstream's `@RealIP()`.** It reads the first X-Forwarded-For
  entry, which the client writes. Production is two proxies deep (host nginx,
  then the container's nginx behind the Docker gateway), so this fork sets
  Express `trust proxy` to private hops only and reads the client with
  `ClientIp` (`libraries/nestjs-libraries/src/user/client.ip.ts`). ESLint
  refuses `nestjs-real-ip`, so a synced commit that brings it back fails CI.
  The package itself is no longer installed; if a synced `package.json`
  change lists it again, drop the line.
- **Keep this fork's Sentry settings when upstream touches the
  `initialize.sentry*` files, `sentry.server.config.ts` or `global-error.tsx`.**
  Here there is no Session Replay (upstream's was unmasked), no crash-report
  dialog, `sendDefaultPii` is off, the OpenAI integration records no prompts
  or answers, the http integration keeps no request bodies, and only warn and
  error console lines are sent, as logs and as breadcrumbs. Every event,
  transaction, log and feedback also goes through `scrubForSentry`
  (`libraries/helpers/src/utils/sentry.scrub.ts`): even with
  `sendDefaultPii` off the SDK copies full URLs, cookies, request headers and
  sign-in bodies, which put provider access tokens, the `auth` session token,
  passwords and visitors' IPs in Sentry. The privacy policy on postqueen.ai
  describes what is left; loosening any of it needs the policy changed first.
- **Never take a workflow change that exposes secrets to forks.** The repo is
  public and holds one secret, `SENTRY_AUTH_TOKEN`, which only the container
  build reads, only for a tag pushed here, and only as a BuildKit secret.
  `scripts/check-workflows.sh` (first step of `build.yml`) fails CI if any
  workflow gains `pull_request_target` or `workflow_run`, if another workflow
  reads the token, or if `build-containers.yml` loses its guard. If a synced
  commit trips it, drop or rewrite that workflow change; never loosen the
  script.
- **Copy an upstream hash with `git rev-parse`, never by eye.** Two
  "(cherry picked / adapted from commit ...)" lines in this run first went in
  with a mistyped full hash; `git merge-base --is-ancestor <hash> upstream/main`
  over every such line caught them.

## October 2026: what happened

**143 commits past the watermark (`374fb202..91c91f633`, merges not counted):
about 70 taken or adapted, about 35 already here, about 38 skipped.** The
largest sync so far, and the first one done as parallel branches: the list
was split into four consecutive ranges for analysis, then into seven PRs by
dependency (not by theme, and never pulling a commit past its foundation),
each one reviewed by a separate read-only agent before it was merged:

- #328 fixes (34 commits; `UserOrganization` index, migration `20261009120000`),
  with #330 split out because any `package.json` change runs the dependency scan
- #326 Stripe duplicate-subscription guard, `cancelAt` written at once,
  billing history (`GET /billing/invoices`)
- #329 TikTok public post ids, `GET /posts/:id/release-url` behind the
  open-post icon, bounded media reads
- #325 rename a channel (`Integration.customName`, migration `20261009130000`)
  and a channel group, server-side channel filter on the posts list
- #324 automatic text direction (`dir="auto"`) and pictures inside the
  editor for X articles, WordPress and ListMonk
- #327 one rate-limited `sendSingleEmailWorkflowV1` per email on the `email`
  and `email-bulk` queues
- #333 a post's channels at their own times (`Post.batchId`, migration
  `20261009140000`)

Two PRs of our own came out of the reviews: #331 (the OSV known list had gone
stale, 71 of 80 new advisories closed by upgrades) and #332 (three bugs the
reviews found that predate the sync).

Lessons, in the order they cost time:

- **Review every sync PR before it merges, with an agent that did not write
  it.** The reviews found a stored XSS in the inline-picture port
  (`&amp;quot;` decoded into a quote at publish time), a path where the
  duplicate-subscription guard cancelled the only paying subscription, and,
  older than the sync, `GET /posts/:id` sending the channel's decrypted tokens
  to the browser and html mode publishing typed `<script>` as a tag.
- **Upstream edits workflow files in place** (`185044d50`, `1f5f24e5f`,
  `273c7b504` change `autopost`, `missing.post`, `send.email` and `streak`).
  Here those files never change: the email change became a new
  `send.single.email.workflow.v1.ts` with the old singleton left to drain, the
  autopost and missing-post fixes were already in our V2s, and the streak
  rewrite was skipped (below).
- **Upstream added a post workflow and deleted it again** (`b6ead58bf` added
  v1.1.3, `9554e9f60` removed it). Diff the range before porting a workflow;
  the net change here was activity code only.
- **`dir="auto"` changes stored HTML for every new post.** Anything that
  matches a bare `<p>` breaks: Telegram's paragraph regex and the agent draft
  card did. Grep for `<p>` literals and regexes whenever the editor's output
  shape changes. DOMPurify also drops unknown attributes it checks as URIs,
  so `dir` needs `ADD_URI_SAFE_ATTR`, which upstream missed.
- **Upstream's DOMPurify hook is registered on the shared instance.** Scope a
  hook to the one call (add, sanitize, remove in `finally`).
- **A required check can rot without a code change.** The dependency scan
  compares against `.github/osv-known.txt`; advisories published since it was
  regenerated blocked every PR touching `package.json`.

## October 2026 (second sync): what happened

**85 commits past the watermark (`91c91f633..a5affe62c`, merges not counted):
60 taken or adapted, 16 already here (six of them picked ahead of the sync),
9 skipped.** Every commit was triaged against `origin/main` before anything
was picked, by three read-only agents over consecutive ranges, and every PR
was reviewed by an agent that did not write it before it merged:

- #394 security, released on its own as v3.6.165: `returnUrl` held to this
  app's origin (`9a8895983`, with #344's expiry kept), and a post's media and
  `(post:id)` tags kept from reading files off the worker
  (`5f18f1ca6` + `12db9bd2f`: tag URLs no longer round-trip the post through
  JSON, every local media read is confined to `UPLOAD_DIRECTORY`). Both holes
  were open here. Upstream's JWT bypass (`a5affe62c`) was already closed;
  only its defence-in-depth checks came in. Its `/integrations/function`
  allow-list (`9383f5be4`, CVE-2026-115931) was matched only by name: ours
  held a list of method names, good on any provider with a method by that
  name. The per-provider allow-list (`isDashboardCallable`) came in later,
  see the dashboard functions entry below.
- #398 fixes (Instagram, VK on vk.ru, Telegram, admin stats, Sentry noise
  spans, the block-tag rewrite in the sanitizer, paste, the public preview's
  blank lines, a re-added page keeping its login).
- #396 billing: 3D Secure in the app when the trial ends early, a confirmation
  before End free trial charges, the renewal date, the paywall's billing
  history, the downgrade's team warning, and account deletion cancelling the
  subscription and removing the other members.
- #397 media, MCP and HubSpot: a video cover from the media library, cover and
  alt text in the post settings, MCP attachment objects, `deletePostTool` and
  `mediaStatusTool` (25 tools with a key, 24 with sign-in), dual-era MCP
  serving, and HubSpot's MCP OAuth client and install flow, dormant until its
  env is set.
- #395 analytics and dependencies: PostHog removed, the Meta Conversions API
  called without the business SDK (dormant until its env is set), and the
  packages upstream moved past ours.
- #403 a per-user timezone (`2f671180f`, migration
  `20261027120000_user_timezone_name`, additive).

Our own PRs from the same pass: #399 (the post sanitizer's cost bounded),
#400 (a stored XSS in shared AI chats), #401 (Bluesky requests through the
SSRF-safe dispatcher) and #402 (zod 4.6.7).

Lessons, in the order they cost time:

- **Check an upstream security fix against this tree before calling it
  duplicated.** Two of upstream's five were already closed here and two were
  wide open. Each was read on `origin/main`, and the ones taken came with a
  spec that fails on the old code.
- **Sweep upstream's published advisories every sync**
  (`gh api repos/gitroomhq/postiz-app/security-advisories?state=published`).
  All 19 were closed here, and the sweep found three holes of the same
  classes that upstream still has: an AI chat bubble rendering a member's
  text as HTML, Bluesky's agents fetching outside the SSRF guard after login,
  and the post sanitizer's parse time.
- **Fuzz a parser guard; reading it is not enough.** Two reviews of the
  sanitizer bounds each found shapes that got past them, and generated tag
  soup found two more (non-void `/>`, and nodes DOMPurify removes costing as
  much as their siblings under jsdom). The worst case went from 25 s to
  143 ms. The shapes are in `sanitize.post.content.spec.ts`.
- **The dependency scan rots between syncs.** Ten advisories published since
  the known set was last touched blocked the first PR that changed
  `package.json`; same-major overrides closed eight and two were accepted with
  their path.
- **A peer range can move a whole library's zod.** Moving our zod to 4.6.7
  also moved LangChain's peer from zod 3 to 4, which turned out to fix a
  silent bug: LangChain's zod 3 path had been dropping every field
  `description` from the schemas the AI post generator sends OpenAI. Check
  structured output against a faked endpoint on both lockfiles.
- **A tracker can be taken dormant.** The Meta Conversions API and HubSpot came
  in switched off by their env. Before either is switched on: the Cookie and
  Privacy policies have to name the server-side events, and HubSpot needs our
  own app.
- `integration.profile.spec.ts` fails twice on a European clock across a DST
  change; run the suite with `TZ=UTC`, as CI does.

## November 2026: what happened

**140 commits past the watermark (`a5affe62c..44df988cb`, merges not counted):
23 taken as they were, 76 adapted, 1 taken only for its guard, 17 already
here, 17 skipped, 6 skipped on the owner's word.** A commit counts
as adapted when the commit that carries its hash here has an "Adapted for this
fork" paragraph, and a folded commit counts once per upstream hash. All 100
(the guard included) are named by their full hash in a commit message on
`main`. The guard is `4ff97adfa`'s (see the lessons). The owner's six are in
the skip table below. One commit, the model switch `2a86ee059`, was deferred
at the sync and taken on 2026-11-26 (#437, see "Taken after the sync"); that
made `1bf6d7665`, until then skipped, one already here.

As in October, every commit was triaged against `origin/main` before anything
was picked, by three read-only agents over consecutive ranges, and the owner
settled what the triage could not. Each PR was written by its own agent in its
own worktree and reviewed, before it merged, by an agent that did not write
it. Upstream's four advisories published on 2026-11-02 (GHSA-fw23-6gv6-pr5p,
GHSA-q6r4-5ph8-gr45, GHSA-jwv2-hpxf-9gwr, GHSA-jhfm-m4vp-jcpc) were all
closed here already.

Security went out first, as v3.6.175 on its own:

- #419: channel token reuse scoped (`356045009` + `9d9529c98`, with the
  `isPageId` of `58a915fc3`). A renewed LinkedIn or LinkedIn Page token now
  reaches only channels of the same provider and the same login, never a
  removed one. A page pick takes over only a channel of the same provider
  (another provider's channel answers 400). LinkedIn Page refuses a login
  without a member id and a page id that is not an organization id. Also in
  it: the SSRF guard ignores proxy env (`ad57f595f`) and judges the
  `::ffff:0:a.b.c.d` form by its IPv4 (`59e9af4c9`), the encryption prefix
  guard of `4ff97adfa`, the kept-group sweep of a post save scoped to the
  organization (`f4d7ca7aa`), and an organization admin required on the three
  remaining billing reads (`8cee785e4`). Ours in the same PR: the Facebook
  page picker's list carries no page access tokens.
- #418: Next.js 16.4.6 (`e9ec50525`, Next's November security release), with
  same-major overrides for the advisories published since the last dependency
  pass.

Everything else is to be released as v3.6.176: #420, #421, #423 to #430, and
#432.

- #420 fixes, range A: a logged-out invite joined on every sign-in path, a
  second invite to a workspace already joined is a no-op, one reconnect notice
  per disconnect, a refresh that lost a race uses the tokens the other flow
  stored, `getPosts` linear with repeating posts expanded only inside the
  window, TikTok chunk retries, Bluesky logins normalized, Instagram alt text,
  `MUSE_CHALLENGE`, and the missing-post sweep re-reading each post.
- #421 billing: unpaid invoices of cancelled subscriptions voided (our tag
  `'postqueen'`), the card that pays one kept, a late-paid invoice of a
  subscription Stripe ended re-subscribes with that period's credits granted
  once, refunds of disputed charges blocked, plain members told to ask an
  admin, and the cancel request sending its intent beside our feedback step.
- #423 editor: soft line breaks (Shift+Enter, pasted `<br>`), and every reader
  of stored post HTML taught `<br>`: the sanitizer, `stripHtmlValidation`,
  Telegram, X posts and articles, the counters and the previews.
- #424 fixes, ranges B and C: Threads counted in characters again (with its
  preview crop), Mastodon media through `/api/v2/media`, readable reasons for
  posts whose publish could not be confirmed, a post's error returned only
  while it is in ERROR, extension channels reconnected through the extension,
  Facebook and Instagram pages not granted shown as disabled, and the owner's
  per-channel checklist (`e4798dea3`) in the save and delete dialogs.
- #425 page selection: a post to a channel that never picked its page fails
  before it is charged, and the channel shows its picker again.
- #426 indexes: migration `20261125150000_post_media_notification_indexes`
  (seven indexes added, eight dropped, `Post_releaseURL_idx` kept), and the
  calendar's post query split in two.
- #427 dependencies: a dormant Amazon SES email provider
  (`EMAIL_PROVIDER="ses"`), and `md5`, `@swc-node/register`, `react-refresh`
  and five root ESLint plugins removed.
- #428 MCP and API: connect links (a PostQueen page that connects a channel to
  the workspace that made the link), `integrationAnalyticsTool`, and the
  attachments of an unpublished post replaced in place. 28 MCP tools with a
  key, 27 with sign-in.
- #429, our own: two things the sync's screenshots showed, "Notify me" drawn
  over the date label in the composer footer, and paragraphs run together in
  previews.
- #430 labels: YouTube's official mark and the fields its policies ask for in
  the composer. The mark is its own asset (`youtube-mark.svg` and its white
  and black versions), used only by `PlatformMark`. Made with AI is sent only
  where the platforms document it: Instagram on a feed post, reel or carousel
  container with either login, never on a story; Threads on its containers;
  Facebook through one v27.0 edit after the post is live, which never fails
  it; YouTube as `status.containsSyntheticMedia`.
- #432: the `-s ours` merge of `44df988cb` (merge commit `549897d16`), which
  records the range as handled. GitHub shows 0 commits behind.

The triage and the reviews found more than upstream's diffs said. What was
open here, and is now closed:

- Channel token reuse was not limited to the same provider and login here
  either (upstream's fix, in #419 above).
- An emailed invite joins only the account with the address it was sent to;
  a copied link still joins whoever signs in (#420).
- Instagram stories skip the blocked-publish recovery, which reads the feed
  and would not find them (#420).
- `21a57a2bf` (#420) logged the whole Instagram token exchange answer when it
  had no top-level token, which Instagram's documented answer does not have.
  Every such line now goes through one helper that leaves token fields out
  (#424).
- A settings or attachments update of a repeating post wrote
  `intervalInDays: null` and stopped it repeating. This was on `main` before
  the sync (`postSettingsTool`, `PUT /posts/:id/settings`); the post keeps its
  interval now (#428).
- A connect link is spent once a channel is saved through it, and is stored
  under the hash of its token (#428). Upstream's stays usable for its hour.
- Next 16.4.5 sends no `Content-Length` from route handlers, so a self-hosted
  install that serves `/uploads` from Next (local storage, no proxy in front)
  could not size its own media and failed to post. Our own uploads are now
  sized from disk (#418).
- Smaller: the trigger tool and the public function route sent a second
  reconnect notice (#420); opening the page picker of an Instagram channel
  past its stored expiry flagged it, now skipped through `cannotRefreshToken`
  (#425); the composer's failed-post banner reads errors the way the calendar
  does (#424); an empty bold or underline no longer styles the text after it
  (#423).
- `nestjs-temporal-core` is served from `vendor/`, the same 3.4.0 tarball
  under the same integrity: npm marks every version of it "no longer
  supported" and its source repository is gone, so an install could not count
  on the registry keeping it (#435).
- The unpaid invoices left payable by subscriptions cancelled before #421
  and #436 were voided by hand on 2026-11-26, with the owner's OK. What a
  cancelled subscription leaves payable now is only a renewal of one Stripe
  ended after its retries, which paying restores.

Left for later:

- YouTube's official mark is now on every screen of the app that shows a
  platform's icon (calendar cards, posts panel, Channels, channel filter and
  pick lists, analytics, Add Channel, getting started, connect links, the
  sign-in showcase), drawn by `PlatformMark` or the brand-aware
  `ChannelAvatar` (#439). The plugs lists draw it the same
  way, though YouTube has no plugs today. Two places are left. The emails
  still show `youtube.png` with rounded corners: Gmail does not show SVG, so
  they need a PNG of the mark, which `scripts/email-icons.mjs` could draw.
  The empty-state art (`no-channels.svg`, `no-channels-colors.svg`) has a
  tilted YouTube icon among its decorations, which is a design question for
  the owner. (`MenuComponent` in `launches.component.tsx` had its own
  YouTube case; nothing rendered it, and it was removed in December 2026.)
- An X article with a soft break has not been tried against X's API.

Taken after the sync:

- **The model switch, `2a86ee059` (#437, 2026-11-26).** Deferred at the sync until
  its cost was weighed against the credit rates, then taken because OpenAI
  shuts down `gpt-4.1-2025-04-14` and `gpt-4o-2024-08-06`, which the AI text
  calls used, on 2027-01-14. Every OpenAI text call now uses `gpt-6.2-sol`,
  the Copilot agent's `gpt-5.2` included, as upstream did; image models did
  not change. Every call asks for low reasoning effort: the model reasons by
  default and bills its reasoning as output, so fixed credit prices stay
  covered and the Copilot stays about as quick as before. Adapted: our two
  Copilot routes and the Mastra agent kept their metering and changed the
  model and its effort, `gpt-6.2-sol` got its credit rates (its uncached
  input priced at the rate it bills for writing a prompt to its cache, see
  `LLM_CREDIT_RATES`), and its TikTok Business scope deletion and reformat
  were left out. `1bf6d7665`, which put those scopes back upstream, is
  therefore empty here.

**No post workflow came in.** `postWorkflowV1012` is still the one running,
and upstream's next post workflow would still become our v1.0.13 (see
September above). The only workflow file in the range, `4ff97adfa`'s
`encrypt.tokens.workflow.ts`, was not taken. Activity code changed in three
places, with no parameter change: `finalizePost` repeats a refused LinkedIn
create after a refresh (`abe99bea0`), the missing-post sweep re-reads each
post before it starts a workflow (`7b18262a1`), and a post to a channel that
never picked its page stops before `payForPublish` (`32a6d0e64`).

Lessons, in the order they cost time:

- **Never take upstream's token encryption (`4ff97adfa`).** It uses the same
  `enc:v1:` prefix and the same `ENCRYPTION_KEY` name as ours (since
  v3.6.102), in a different format: their value carries a key id, and their
  `ENCRYPTION_KEY` is the 32-byte key itself in base64, where ours derives a
  key from it. Taken, every stored token would fail to decrypt. Only its
  guard came in: a value that already starts with the prefix is refused on
  write. Their `encrypt` / `encryptFields` / `decryptTokens` calls,
  `ENCRYPTION_PROVIDER`, the KMS provider, `encrypt.tokens.workflow.ts` and
  the `omit` on `getIntegrationsList` (it breaks `revokeAccessForAccount`
  here) stay out of every later pick, and an upstream commit that calls them
  is adapted without the calls. Ours also uses a random IV, so one token never
  encrypts to the same string twice: upstream code that compares tokens
  (`878636e82`) must compare the decrypted rows Prisma returns, never
  ciphertext.
- **More than about three agents building at once overloads the machine.**
  The PRs ran their builds and full suites in parallel, the load average
  reached 30 to 225, and the wall-clock bounds in
  `sanitize.post.content.spec.ts` (and at times `sentry.scrub.spec.ts` and
  `strip.html.validation.spec.ts`) failed in nearly every PR's full run, each
  passing when run alone. Keep parallel builds to three, and rerun a timing
  failure on its own before reading it as a regression.
- **Count on production, read-only, before merging a behaviour change.**
  Three changes could have reached live data: LinkedIn renewals scoped to one
  provider and login (#419), the page-selection gate that stops posts (#425),
  and the new stored shape of soft breaks and bold (#423). A read-only count
  before each merge showed that none of them touched an existing channel or
  queued post, which turned every "could break" into "touches nobody".
- **During a GitHub outage a push can miss its PR.** The branch moved, but the
  PR kept showing and checking the old head (#418). Closing and reopening the
  PR resynced it.
- **When PRs overlap, merge `main` into the branch instead of rebasing and
  force-pushing.** Several sync PRs touched the same locale catalogs,
  `i18n.lock`, `docs/ui-migration-log.md` and the integration repository.
  Merging `main` in kept every review and every other worktree on history
  that still existed, and the conflicts stayed append-only: both sides' keys
  and log entries, lock checksums recomputed.
- **Read a framework security release for behaviour changes.** Next 16.4.5
  drops `Content-Length` from route handler responses, HEAD included, which
  broke posting from self-hosted local storage (above). Check its notes
  against our own route handlers, not only the build.
- **A picked log line can carry a token.** `21a57a2bf` logged the whole token
  exchange answer when it lacked a top-level `access_token`; the documented
  answer keeps the token inside a `data` list. A spec in a later PR caught it
  after the merge. Read every log line a pick adds as if it printed the
  provider's whole answer.
- **Keep production numbers out of public text.** #426's migration comment and
  PR body first carried production row counts. The repository is public: the
  counts were removed, and the PR was squash-merged so the history holds only
  the clean message. Write "small enough for a plain CREATE INDEX", not the
  count.
- **Parallel agents share one scratchpad directory.** Two agents writing a log
  or a fixture under the same file name read each other's output. Give each
  PR its own subfolder.

## December 2026: what happened

Watermark: `2a4f078e5` (upstream head 2026-12-08, merged with `-s ours` in #457).

**96 commits past the watermark (`44df988cb..74534b681`, merges not counted):
62 taken or adapted, 12 already here, 22 skipped.** Several of the 62 were
taken only in part; the parts left out are named in the paragraph after the
already-here table. All 62 are named by their full hash in a commit message on
`main`. Two upstream commits that landed after `74534b681` are taken in a
follow-up (below), so the watermark is a later upstream head than the end of
this range.

As in November, every commit was triaged against `origin/main` before anything
was picked, by four read-only agents over consecutive ranges (1 to 24, 25 to
44, 45 to 71, 72 to 96). The owner's word for this sync was to follow upstream
by default and let Claude decide, keeping security fixes, behaviour-neutral
hardening of ours, the earlier owner decisions (Slack private channels, the
cancellation feedback step, the republish guard, no LeadJourney, no staff
credit grant) and the fork rules. Three things the owner settled directly:
tracking pixels like upstream, comment automations taken switched off, and
the review ask built now and switched off. Each PR was written by its own
agent in its own worktree and reviewed, before it merged, by an agent that did
not write it.

Upstream published nine advisories on 2026-12-01. Three were closed here
already: GHSA-wwhf-37f4-qvmv (tag edits), GHSA-p4x5-q7x2-fwgv (login and
register error responses) and GHSA-p9hv-vqgm-29jj (the AI credits race). The
other six were open here in whole or in part and are fixed in v3.6.180:
GHSA-f54r-x899-cm8j (social sign-in), GHSA-5p8c-ff57-jhw8 (the sanitizer's
`data-*` attributes; the tooltip that reached them upstream is not rendered
here), GHSA-x3p8-v79m-6r68 (editor previews), GHSA-3v4v-qc6v-4v7c (Discord),
GHSA-px3j-4c85-c42f (Telegram) and GHSA-qvhq-8w7p-6qp5 (WordPress). Upstream's
own audit of 2026-12-07 (`e8e01dfa4`, `6e0a37db9`), not published as
advisories when this sync started, went out in v3.6.180 and v3.6.181.

Security went out first, in v3.6.180 (#441, #442, #443):

- #442: GHSA-f54r. A social sign-in that still needs the company form no
  longer hands the provider's token to the browser and takes it back. The
  client holds a server-issued handle instead (`makeId(64)`, an hour in
  Redis, single use: deleted once the sign-in or the registration has gone
  through). Beyond upstream, `POST /auth/login` refuses every provider except
  `LOCAL`, and `POST /auth/register` refuses `GOOGLE` and `APPLE`; no client
  of ours sends either. A read-only look at production found no sign the hole
  had been used, so no sessions were ended.
- #441: Discord publishes only to text and announcement channels of the
  connected server; Telegram connects only the chat that posted the server's
  own connect word; WordPress publishes only under the site's own post types;
  the post sanitizer drops `data-*` attributes other than the mention's; the
  composer previews escape post text before adding their markup; and
  `stripHtmlValidation` escapes `<` and `>` inside attribute values and
  comments (`ccbc0f00b`). The provider checks run at publish or connect time,
  so they cover the dashboard, the public API, MCP and auto-post alike, and
  every refusal is a typed `BadBody`.
- #443: OAuth app redirects must be full http(s) addresses, a static app with
  any other redirect is refused at authorize, and the consent page never
  follows a script address. The consent page names the workspace and the
  server answers 409 when the active workspace changed (`e2c1ad22c`). Each
  connect state remembers the provider it was issued for, a credential
  provider's connect needs a live state and spends it, and a credential, web3
  or custom-instance connect cannot replace another provider's channel with
  the same id. Copilot answers 415 to a POST that is not JSON, the super-admin
  API counts only a superuser who owns the workspace, `/public/stream` streams
  only this server's own files, and `/oauth/authorize` and
  `/user/approved-apps` answer with selected fields. Dependencies (`7edebd847`):
  `ws` ^8.23.1, `dompurify` ^3.5.1, `cross-spawn` overrides, plus a `terser`
  override and three entries in `.github/osv-known.txt` for advisories
  published since the scan last passed.

Then v3.6.181:

- #444: a stale `showorg` or impersonation cookie answers 403 with `reload`
  instead of running the request in another workspace (`cb40ba13a`,
  `615bbd6d5`). From `6e0a37db9`: the session cookie wins over an `auth`
  header, `?loggedAuth=` is read only on `/provider/` pages, every page sends
  `frame-ancestors 'self'` and `X-Frame-Options: SAMEORIGIN`, a password reset
  link works once, an email sign-up always validates its address and
  password, and the Chrome extension sends refreshed cookies only to the
  backend it was built for (version 2.0.2; the store upload is the owner's).
- #445: the plan's channel limit is checked where a channel is saved, not
  only where its link is made: at the OAuth callback (the enterprise route
  included) and in the page picker's save (at most 100 pages, refused before
  any write), with the public page save throttled per IP. The Configure
  Channel dialog shows a refused save instead of closing (`cc51a3bc9`).

Everything else is in v3.6.182:

- #446 analytics: the previous period on the headline tiles of Facebook,
  Threads, YouTube and LinkedIn Page, breakdown panels, "More metrics" and
  period totals; post statistics for Bluesky, Mastodon, Lemmy, Hashnode,
  Dev.to, VK, Tumblr and Listmonk (Farcaster's too, dormant with Farcaster);
  more Instagram post metrics; X reads its metrics from the timeline instead
  of a second lookup that failed above 100 posts; and the hour's post
  analytics cache is read again. `integrationAnalyticsTool` returns the new
  fields. The UI is drawn in our design.
- #447 post search: `GET /posts/search` and a search dialog from the
  calendar's toolbar.
- #448 fixes: TikTok's token expiry as TikTok gives it, Image Text Slides
  bounded to 3 to 5 slides, an accessible shared Slider, `auth_type=rerequest`
  on the Facebook Login dialogs, the user ID on the account page for
  Farcaster, wallet and SSO sign-ups, Pinterest alt text, a page picture that
  storage refuses no longer breaking the avatar, a YouTube Short's thumbnail
  set after processing, refresh tokens for static OAuth apps, `Post.publishedAt`
  (migration `20261208120000_post_published_at`, additive; nothing reads it
  yet), and the frontend reporting `SENTRY_ENVIRONMENT`.
- #449 multi-page picker: the picker marks pages that are channels already and
  stops new picks at what the plan has left, the Configure Channel dialog asks
  `GET /integrations/provider/:id/limits`, and connect links take
  `allowMultiple` (public API and `integrationConnectTool`; the MCP tool count
  is unchanged).
- #450 pixels, switched off: X pixel and Conversions API, LinkedIn Insight
  Tag and Conversions API, the sign-up sent from the server with the hashed
  email, InitiateCheckout on the trial form, and CDN fallbacks for the Meta
  pixel and Google Tag Manager.
- #451 comment automations, switched off: a public reply and a private
  message on a matching comment, for Facebook Pages and Instagram (migration
  `20261208130000_comment_automations`, additive).
- #452 fixes: a queued post moved with "update" is re-armed for its new date,
  a team invite whose email could not be queued answers with the link, the
  music pickers play the attached track, and an Instagram (Standalone) scope
  failure logs which account the token belongs to.
- #453: the container build reads its tag as data, checks it and quotes it
  (the idea of `0600c4385`).
- #454 review ask, switched off: a banner above the calendar and a block at
  the bottom of the hourly digest email (migration
  `20261208180000_user_review_ask`, additive).

Taken in a follow-up, #456 for v3.6.183: `d3eff9ce8` (reset, activation
and session tokens told apart) and `6ffa0bbbd` (the public API key accepted
with a `Bearer` prefix; written in August, landed upstream on 2026-12-08).

Where ours differs from upstream's, on purpose (keep these in later syncs):

- **Token types (#456).** Reset links keep our `purpose: 'reset'` instead of
  upstream's `type: 'forgot'`, so links sent just before a deploy keep
  working; `forgotReturn` requires that purpose. The middleware refuses a
  token with `activated: false` only when it also has no `exp`: every session
  signed since v3.6.0 has `exp`, so only activation links from before v3.6.0
  match. Do not widen it to upstream's "any `activated: false`", and do not
  re-add `type: 'forgot'`.

- **Sanitizer and previews (#441).** The sanitizer keeps the six attributes
  TipTap 3's mention writes and reads back (`MENTION_ATTR`). Upstream keeps
  two, which would turn a saved mention into plain text when the post is
  opened again. The previews read post text through `previewText`, so plain
  text from the API or MCP is decoded like editor content before it is
  escaped, and the escaping covers our own `threads.preview.tsx` and the
  channel name in the Instagram preview. `escapeAttributes` reads a comment up
  to its end instead of watching quotes in it; upstream's emptied the text
  after a comment holding a lone `"`.
- **Providers (#441).** WordPress reads its post types at publish time through
  `readWordpressJson`, so sites that print PHP notices before their JSON keep
  publishing. Telegram's pairing is written where our `getBotId` spends its
  `telegram:connect:<word>` record.
- **Sign-in (#442, #444).** The provider-token handle is single use (upstream's
  lives for its hour), stored under its sha256 like connect links, and checked
  for its shape before the lookup. The login and register refusals above are
  ours. `POST /auth/login` and `POST /auth/register` take JSON only, read with
  `req.is('application/json')` as the Copilot gate does. Every check of
  `NOT_SECURED` goes through `areCookiesSecured()`, so `NOT_SECURED=false`
  means secured; `cb40ba13a` and our own sign-in state check had read any
  value, `false` included, as not secured. Upstream's always-true `if (!organization)` is
  `if (!setOrg)` here.
- **Sessions and frames (#444).** No `sessionsValidAfter` column: upstream's
  column is our existing `sessionsNotBefore`, which a reset now moves. No frame
  exception for upstream's docs site; nothing of ours frames the app from
  another origin. The extension pins its backend to the build-time
  `NEXT_PUBLIC_BACKEND_URL` instead of a fixed origin list.
- **Channel limits (#445).** Our picker reuses the login's row for the first
  page and saves every page or none, so upstream's check per page became one
  count before any write. For each workspace, that count and its save take a
  turn through a short-lived Redis key, so two saves finishing together
  cannot both take the last slot; a reconnect takes no slot and skips the
  turn. A disconnected or removed channel counts as new, because saving the
  page brings it back. A page save keeps a channel switched off by hand off;
  one a plan change switched off comes back only when the plan has room. The
  public API reconnect (`?refresh=` with a row id) is found by either id, so a
  workspace at its limit can reconnect through the API.
- **Connect links (#449).** A link made from v3.6.182 on allows one page
  unless `allowMultiple` is true, but a link stored without the field keeps
  several pages, as it did before; upstream set one page whenever the value
  was not true. A connect-link visitor gets `maxNew` clamped to their own
  listed pages that are not channels, so the picker never tells them how many
  slots the plan has left.
- **Analytics (#446).** X stays manual-only and 7 days, and never enters the
  previous-period path, because every read is billed. `analyticsIntervals`
  stays (upstream's `analyticsDays()` is not taken), and rates keep our
  `average` plus `unit`, not upstream's `ratio`. Tumblr sets upstream's
  `noRefreshBeforeCall`, honoured here only before post statistics. The post
  cache stores only answers that have metrics, and a cached empty answer is a
  miss.
- **Post search (#447).** Every query, thread roots included, is scoped to the
  workspace, its live channels and the picked customer and channels. Keywords
  are 2 to 200 characters, the route has its own throttle, `<br>` and `</p>`
  become a space before the markup is stripped, entities are decoded once,
  and İ matches as the database matches it. The keyword escaping of
  `c00481725` was measured before it was taken (see the lessons).
- **Fixes (#448, #452).** Auto-plug text posts as written on X, Bluesky and
  Threads (`plugPostText`) and is capped at `MAX_PLUG_FIELD_LENGTH`, both
  ours. `Post.publishedAt` is also cleared on reschedule and on unschedule to
  draft. `SENTRY_ENVIRONMENT` was added to the frontend only, with scrubbing
  and sampling unchanged. `publishedText` is the one place stored content
  becomes a channel's message: it undoes the HTML escapes once for channels
  that do not take HTML, so plain API text posts as sent. `changeDate`
  re-arms only a queued, not deleted, first post of its thread, and only if
  the row is still queued after the update. The calendar offers "Just update"
  only where the server accepts it (`canJustUpdateDate`), and a month-view
  drop never lands in the past (`monthDropAt`).
- **Pixels (#450).** `/t` keeps our `BROWSER_EVENTS` allow-list (ViewContent
  and InitiateCheckout only), with bounded values and a per-IP throttle;
  upstream's refactor called `track()` from `/t` directly. CompleteRegistration
  comes only from account creation, StartTrial and Purchase only from the
  Stripe webhooks. `@ClientIp()`, never `@RealIP()`. Our Meta Conversions API
  without the business SDK moved unchanged into `FacebookPixelProvider`, and
  logs carry platform error codes, never an answer. Pages whose address
  carries a secret load no ads tag (`untracked.pages.ts`,
  `useTrackingAllowed()`). X runs with its automatic page reading off and,
  since 2026-12-09, without `hide_page_location`, as upstream does; Meta with
  `autoConfig` false. LinkedIn's Conversions API
  sends `202610`, the version our LinkedIn providers use. Cookie domains come
  from `FRONTEND_URL`.
- **Comment automations (#451).** One fail-closed switch,
  `AUTOMATIONS_VERIFY_TOKEN`: empty means off everywhere, and every connect
  dialog then asks for exactly the permissions it asked for before. The new
  permissions are requested only while automations are on. The new screens
  say "Comment automations", because "Automations" alone already labels the
  Plugs panel here, and there is no rail item: the way in is Channels → a Facebook
  or Instagram channel → Automations, which links to `/automations`. Create,
  edit, switch and delete need a workspace admin, with billing on or off. The quota
  is per plan, `AUTOMATION_RUNS_PROPOSAL` (CREATOR 1,000, GROWTH 3,000, PRO
  10,000, ULTIMATE 30,000, FREE 0), a proposal the owner sets before switching
  on, gated on `isBillingEnabled()`. The cleanup workflow starts only under
  `RUN_CRON` and with automations on. Instagram Login falls back to comments
  only when Instagram refuses the messages field. Granted scopes travel with
  the connect save like `platformUserId`. The scope refill of older channels
  is not taken (skip table).
- **Review ask (#454).** The switch is `REVIEW_ASK_URL`, an https review page;
  empty or anything else is fully off. Never billing or `IS_GENERAL`
  (upstream's `STRIPE_PUBLISHABLE_KEY` is also true on a self-hosted install
  with its own Stripe). Upstream's `digest.email.workflow.v2.ts` has the file
  and export name of our own, different, v2, so ours is
  `digestEmailWorkflowV3` (`digest_email_v3_<org>`) built on our v2, plus a
  new activity method, `claimReviewAskEmail`. The hand-over is by signal
  routing: `NotificationService` now signal-with-starts v3, so an item
  signalled before the deploy is sent by v2 at the end of its open hour, every
  later item by v3, none twice and none lost. Links are signed with a key
  derived for this purpose (HKDF) over the action and the user, and the email
  block is an `EmailBlock` in our email design, not appended HTML.

Switched off until the owner turns them on:

- **Comment automations (#451).**
  1. `AUTOMATIONS_VERIFY_TOKEN` on the backend, the orchestrator and the
     frontend (compose lines in postqueen-deploy). Optionally
     `AUTOMATIONS_WEBHOOKS_ONLY=true` first, to verify the callbacks before
     App Review: only the webhooks answer, nothing else changes.
  2. Meta app (Facebook Login): the Webhooks product; the Page object
     subscribed to `feed` and `messages` with callback
     `<backend>/public/automations/facebook`, the Instagram object to
     `comments` and `messages` with callback
     `<backend>/public/automations/instagram`, verify token =
     `AUTOMATIONS_VERIFY_TOKEN`. Add Messenger and Instagram messaging.
  3. Instagram Login app: webhooks to `<backend>/public/automations/instagram`,
     fields `comments` and `messages`, the same verify token.
  4. App Review for `pages_manage_metadata`, `pages_messaging`,
     `instagram_manage_messages` and `instagram_business_manage_messages`.
     Instagram accounts allow access to messages (Connected tools) for
     private replies.
  5. Still in webhooks-only mode, check on a real account what the code
     assumes: an Instagram channel connected through Facebook Login gets its
     comment deliveries with its Page subscribed to `feed` alone; an
     Instagram private reply is accepted at `/me/messages` with the Page
     token (and with the Instagram Login token), not only at
     `/<IG_ID>/messages`; the account's own top-level comment carries the
     account's id in `from.id`, the check that keeps an automation from
     answering the account itself; and a comment on a boosted post arrives
     with `original_media_id` and reads back with the ad's media.
  6. Set the real `automation_runs` per plan, then clear
     `AUTOMATIONS_WEBHOOKS_ONLY`. Existing channels reconnect to grant the new
     permissions; the Channels panel offers it.
  7. The privacy policy and terms name replies and private messages sent on a
     customer's behalf, the 90-day run log and the STOP opt-out.
- **Pixels (#450).** Consent comes first: the app has no consent gate, the
  same as for the Meta pixel already here, and naming a pixel in the policy is
  not consent for visitors in the EU. The owner decides on consent (a banner,
  or keeping the ids off) before any id goes live. Then the privacy and cookie
  policies on the site name each pixel, its cookies and the server events.
  The new variables get compose lines, empty by default:
  `NEXT_PUBLIC_X_PIXEL`, `NEXT_PUBLIC_X_PIXEL_EVENTS`, `X_PIXEL_ACCESS_TOKEN`,
  `NEXT_PUBLIC_LINKEDIN_PIXEL`, `NEXT_PUBLIC_LINKEDIN_PIXEL_EVENTS`,
  `LINKEDIN_PIXEL_ACCESS_TOKEN`, `LINKEDIN_PIXEL_API_EVENTS`. The ids are read
  at runtime, so setting one in `deploy.env` and restarting is enough. Note
  that `NEXT_PUBLIC_FACEBOOK_PIXEL` or `NEXT_PUBLIC_GTM_ID` set on a server now
  loads the script from Meta's or Google's CDN, because the image carries no
  `/f.js` or `/g.js`. The site's links into the app should carry the click ids
  (`fbclid`, `twclid`, `li_fat_id`).
- **Review ask (#454).**
  1. The compose line `REVIEW_ASK_URL: ${REVIEW_ASK_URL:-}` (empty).
  2. Once PostQueen has a review profile: `REVIEW_ASK_URL=https://<the review
     page>` in `deploy.env`, then `deploy.sh`. Nothing else.
  3. Optional housekeeping, at least a day after the v3.6.182 deploy and never
     while an older image is live: the v2 digests left waiting hold nothing
     and can be ended. Count them first with `temporal workflow count` and the
     same query, then
     `temporal workflow terminate --query "WorkflowType='digestEmailWorkflowV2' AND ExecutionStatus='Running'" --reason "replaced by digestEmailWorkflowV3"`.

Found during the sync and fixed, ours rather than upstream's:

- A workspace at its channel limit could not reconnect a channel through the
  public API, and a page save switched on a channel that was off whatever the
  plan said (#445).
- An empty provider identity from Farcaster or the wallet was accepted on the
  sign-in paths (#444).
- Plain text from the public API or MCP holding `<` or `&` posted with HTML
  escapes, and the length check counted them (#452). Auto-plug text had no
  length limit and posted `&amp;` on X, Bluesky and Threads (#448).
- The posts side panel showed raw entities, and a month-view drop on today's
  cell after noon published a queued post at once (#452).
- The Telegram connect logged the whole chat answer; it logs the chat's id
  and type now (#443).

Left for later:

- In the page picker, a page that is another provider's channel (the same
  Instagram account under both Instagram logins) is neither marked nor capped;
  the save refuses it, as before (#449). From before the sync: the Configure
  Channel dialog hides every page whose id is any channel's internal id, so a
  Tumblr primary blog named like the login cannot be picked there.
- Accounts opened through Google, Apple or the emailed code never go through
  `/auth/register`, so they send no CompleteRegistration (#450). None did
  before.
- Our other `contains` searches (media, channels, admin) still read `%` and
  `_` as wildcards, as post search did before `c00481725`. Low impact.
- `/third-party/function` could be limited further (`checkConnection`,
  `sendData` and `importMedia` stay callable); the optional tightening of
  `6e0a37db9` was not taken. (Done after the sync, in #467: see "Ours after
  the December sync".)
- The `#ae8afc` mention colour in the eight composer previews is still a
  literal; moving it to a token is a separate change (#441).
- LinkedIn first comments on `202610` without the `*_feed` scopes, which
  upstream says comment calls now need, are still to be seen on a real post.

**No post workflow came in.** `postWorkflowV1012` is still the one running,
and upstream's next post workflow would still become our v1.0.13 (see
September above). No workflow file on `main` changed. Three are new files:
`automationWorkflow` and `automationCleanupWorkflow` (#451) and
`digestEmailWorkflowV3` (#454). Activity code: a new `automation.activity.ts`,
a new `EmailActivity.claimReviewAskEmail`, and `post.activity.ts` building
its messages with `publishedText` inside the existing methods, with no
parameter change (#452). A queued post moved with "update" is re-armed through
the existing start of `postWorkflowV1012`.

Lessons:

- **Read an advisory against our own callers, not against upstream's note.**
  GHSA-f54r reached further here than upstream's note said, through code only
  this fork has. The fix went out as a hotfix ahead of everything else, and
  also refuses two request shapes no client of ours sends (#442).
- **Upstream reused one of our workflow names.** `88de107f3`'s
  `digest.email.workflow.v2.ts` exports `digestEmailWorkflowV2`, the file and
  export of our own, different, v2. Compare every new upstream workflow with
  ours by file and export name before porting it. And a digest never ends (it
  continues as new each hour), so "start v3 once no v2 runs" would never start
  it: send new signals to the new version and let the old one drain.
- **The independent review found real problems in most PRs.** Among them: a
  Reposts card that would have been drawn from Instagram's shares (#446), ads
  tags on pages whose address carries a secret (#450), sanitizing auto-plug
  text, which would have changed what LinkedIn pages post (#448), "Just
  update" offered where the server refuses it (#452), the composer's
  automation select showing none over a post that has one (#451), the page
  picker dialog showing an earlier opening's count (#449), and a moved thread
  listed twice in search (#447). Keep the review step for every sync PR.
- **Prove that a switched-off feature changes nothing, by comparing with
  `main`.** Automations: Channels, Add Channel, the composer and Settings
  compared pixel by pixel, and the exact permissions of every connect dialog.
  Pixels: the hosts contacted, scripts, cookies and request body keys of a
  production build in a browser. Review ask: v2's and v3's rendered emails for
  the same hour. Reading the code was not enough to say "dormant".
- **Count on production, read-only, before a security merge.** Queued Discord
  and WordPress posts, Telegram chats in more than one workspace, static OAuth
  apps whose redirect is not a web address, and workspaces past their channel
  limit were each counted before the PR that could refuse them merged, so
  every "could break" was known before it shipped. The numbers stay out of
  this file.
- **Parallel PRs collide on append-only files, and on each other's lists.**
  Locale catalogs, `i18n.lock`, `docs/ui-migration-log.md` and the migration
  baselines kept both sides on every merge of `main`, as in November. One
  collision was not textual: #450 lists the pages whose address carries a
  secret, and #454 added one (`/review-ask/[action]`, signed links), which
  joined the list in `9853c5942`. The spec that walks every page asks for any
  page with a value in its path, which is what makes such a list hold.
- **Prisma 7's `contains` does not escape `%`, `_` or `\`.** Measured on a
  scratch database (Prisma 7.9.1, PostgreSQL 17): `mode: 'insensitive'` sends
  `ILIKE` with the value as it is, so `50%` also found `500`. Upstream's
  escaping (`c00481725`) was taken after that measurement; had Prisma escaped,
  it would have escaped twice.

## December 2026 (second sync): what happened

**Eight commits past the watermark (`2a4f078e5..820a02f08`, merges not
counted), all of 2026-12-09: 6 taken or adapted, 1 already here, 1
skipped.** The owner's word was "yeni güncellemeleri de al doğru şekilde":
follow upstream, and keep the earlier owner decisions. Every commit was
triaged against `origin/main` before anything was picked (the final review
of 2026-12-10), then picked in date order on three branches. Each branch was
reviewed, before it was opened, by an agent that did not write it. No
workflow file and no activity parameter changed. One migration, additive:
`20261210120000_user_send_info_emails`. The `-s ours` merge of `820a02f08`
follows once the three PRs have merged.

- #517, `e97d5c2e6` and `a3c2b83eb`:
  - **Facebook labels video posts made with AI.** A labelled video returns
    `pending` (`postType: 'video'`, `videoId`, `started`). `checkPostStatus`
    polls the video's status inside the post workflow's pending checks, and
    `finalizePost` reads the video's Page post (`post_id` on v27.0) and edits
    it with `is_ai_generated`. That edit is the only place Facebook shows the
    label on a video. Neither step publishes. A failed check is tried again,
    and a processing error, a missing start time or 7 minutes without a
    ready video complete the post unlabelled.
  - The blocking `post()` of workflows before v1.0.7 returns such a video at
    once, unlabelled, as it always did. Upstream waits there too, but a wait
    after a long upload could outlast those workflows' 10-minute activity
    timeout, and their retry would publish the video again.
  - **Held: `is_ai_generated` on `photo_stories`.** Upstream sends it there
    too; Meta documents it only on `video_stories`. A photo story goes out
    unlabelled as before, and the composer offers the box on every post and
    on stories with a video. Revisit when Meta documents the field, or after
    a live test story.
  - **Telegram's connect dialog adds the bot through Telegram's admin links**
    (a QR code, "Open in Telegram", or the exact username with a warning).
    The links hook runs before our early return for an install without
    `TELEGRAM_BOT_NAME`. `GET /integrations/telegram/links` answers empty
    without `TELEGRAM_TOKEN`, and an empty or failed answer keeps the earlier
    step. Upstream's hex colours became tokens (`--telegram` is new), and the
    ten keys are in all 16 locales.
- #518, `67527094c`: **channel status emails can be turned off**
  (`User.sendInfoEmails`, on by default).
  - Upstream's switch covers every `info` email. Ours covers only the
    channel status emails: the reconnect, turned-off and setup-unfinished
    notices and the alert when a channel loses access. They carry a
    `channel` footer, and `sendEmailsToOrg` reads the switch only for that
    footer. Trial, dispute, founding-plan and plan-change notices always go.
  - The post workflow's channel notices used to wait for the hourly digest,
    whose workflow (`digestEmailWorkflowV3`) cannot change and sends every
    `info` item to everyone. They are now emailed at once, after the
    once-per-channel-per-24h check, and stay out of the digest.
  - The cost is one email per broken channel per day instead of one hourly
    summary. A new digest workflow that reads the switch would bring the
    summary back.
  - Two runs that reach one channel's notice at the same moment would both
    pass the 24-hour check. The first to hold
    `channel-notice:<org>:<channel>:<notice>` in Redis (two minutes, `SET
    NX`) sends it; a Redis that does not answer holds nothing back.
  - A notice whose post could not be read, and notices from workflows
    before v1.0.12, still go through the digest.
- #519, `bfad81eb8`, `cc0fa12b1` and `b84d72c3a`:
  - **A post stopped for its channel reads as a sentence on the public API
    and MCP** ("We couldn't post to Instagram because your Bakery channel
    needs to be reconnected."). Upstream builds it in the repository's
    `curatedError`, which this fork does not have. Here it is
    `PostsService.getPostsWithReasons`, read by `GET /public/v1/posts` and
    `postsListTool` only, because the calendar keys on the stored strings
    and translates them. "Channel setup not finished" gets a sentence too.
  - **X articles keep their links and inline pictures** under
    `STRIP_LINKS_FROM_X_POSTS`. Our `hasXLink` and `uniqueTextPerAccount`
    read the post's settings too, so an article is priced and compared with
    its links.
  - **One URL pattern for short links, X link stripping and bold text.** A
    bold or underlined link stays clickable, a one-letter bold works, and
    non-Latin links are shortened percent-encoded. Upstream's
    `convertToAscii` split the text with one pattern for anchors, mentions,
    tags and links. That pattern took 7.8 s on 90 KB of unclosed "<a", so
    ours walks the text tag by tag. `strip.links.spec.ts` holds the pattern
    to well under a second on 19 hostile inputs and `convertToAscii` on 6.

Lessons:

- **Fuzz the pattern a pick introduces, and the code around it.** The URL
  pattern passed every hostile input it was written against; the split
  built on it in another file did not.
- **An option the workflow cannot honour moves to the activity.** The digest
  workflow sends every `info` item to everyone. So the only way to honour a
  per-person switch without a new workflow version was to keep those items
  out of it and send them at once, with the throttle the activity already
  had.

## December 2026 (third sync): what happened

**Three commits past the watermark (`820a02f08..630f52f10`, merges not
counted), all of 2026-12-10, all taken: the two logging commits, one line
narrowed, and one Instagram fix adapted to the part this tree did not
have, with the rest of its class closed.** One PR, #529, in date order. No
workflow file, no activity parameter and no migration. The `-s ours` merge
of `630f52f10` is #530.

- `388ba9031`: **a refused connect or reconnect is logged.** The connect
  route logs an expired or used link with its workspace, a rejection from
  the provider or its reconnect check with the provider, workspace and the
  channel being reconnected, and a reconnect refused by the account check
  (`migrateIntegration`). Here the workspace is read before the link check,
  as upstream does, so the first line can name it. Adapted for this fork:
  the last line carries the error's message only, as our other connect logs
  do, not the whole error object; a handle in it reads `@[hidden]`, because
  our logs name a channel by its id; and the id of the account that logged
  in is left out, since it is not a channel of the workspace. All three are
  `console.log`, which stays out of Sentry (only warnings and errors go
  there: `initialize.sentry.ts` and `sentry.scrub.ts`).
- `fa8c47c88`: **2207032 on `media_publish` is no longer sent again.**
  - Upstream's loop that creates a container again on 2207032 (three
    attempts, 5 seconds apart) was already here in another shape: our
    `handleErrors` has answered 2207032 with `retry` since `f305e9368`, so
    `fetch` sends the same container request again up to three times more,
    5 seconds apart. Not taken.
  - Upstream's probe (`igPublishedFailedMediaCreate`) reads the container
    after a 2207032 refusal on `media_publish` and reports a published one.
    Our `igMediaPublish` already reads the container after any
    `media_publish` refusal that comes back as a bad body (#514), so the
    probe was not taken either.
  - What this tree lacked: that `retry` also applied to `media_publish`, so
    `fetch` sent the same container up to three more times before our read
    ever ran, and a container Instagram had published could go out twice.
    2207032 is now a bad body on `media_publish`, and `retry` everywhere
    else. It is not one of the passing errors that are published once more:
    a published container is reported, and anything else fails with "Failed
    to create media, please try again", as upstream does.
  - The rest of that class, closed in the same PR: 2207003, 2207052 and
    2207008 were `retry` on every call too, `media_publish` included. Rather
    than one more per-code ternary each, `handleErrors` now has one rule: on
    `media_publish`, any mapped `retry` comes back as a bad body with the
    same text, so `igMediaPublish` reads the container: published is
    reported, and an unpublished one fails, except after a passing error
    (2207001, 2207082, code 1), which is published once more after a pause,
    as since #514. The mappings
    themselves live in `instagramError`, and the ternaries of 2207001,
    2207082, 2207032 and the unknown error's `media_publish` branch folded
    into the rule with the same answers. The one exception is 2207027, read
    from Graph's `error_subcode`: not finished, so that container cannot
    have been published, and `media_publish` is still sent again. Creating
    a container and a container's status text get exactly the answers they
    had.
- `f1d789285`: **Google Business logs why a location check failed.**
  Taken as it is, with one code comment added: the status and body of a refused accounts or locations
  listing, and the location id with the number of listed locations when it
  is missing. Google's error body carries no token. These are
  `console.error`, so they reach Sentry's logs through `scrubForSentry`.

Lessons:

- **A rule about a call belongs to the call, not to each code.** Our
  2207032 mapping was right for creating a container and wrong for
  publishing one, and the media_publish rule from #514 was written code by
  code, so 2207032, 2207003, 2207052 and 2207008 were missed. Upstream's own
  comment ("not a 'retry' in handleErrors: that would also resend
  media_publish") is what showed it. The rule now sits in `handleErrors`
  itself, so a code mapped to `retry` later is covered without anyone
  remembering `media_publish`.

## Ours after the December sync (#466 to #486)

Twenty-one PRs of our own merged on 2026-12-08 and 2026-12-09, after the
December watermark. Two take an idea of upstream's, named in their entries:
the calendar's hour clock of `47175b5af` (#466) and the dashboard-function
allow-list of `6e0a37db9` (#467). No workflow file and no activity
parameter changed. Two migrations, both
additive: `20261209120000_media_ai_generated` (#472) and
`20261209140000_automation_run_claim` (#485). The container's PID 1 (#471)
is recorded under "Where the sync currently stands". #468, #474 to #477,
#479, #480 and #483 change billing paths that upstream's Stripe code does
not have (declined charges, the trial reminder, the checkout form, pending
upgrades), so they add only the one line under "Smaller" below.

Where ours now differs from upstream's, on purpose (keep these in later syncs):

- **Resending a failed request (#470, #478, #484, #485).** The rule: a retry
  resends only where the docs say the failed call created nothing. So an
  unmapped 500 is resent only for a GET or HEAD, a request that carries an
  `Idempotency-Key`, an OAuth token request (`grant_type` in the address or
  body, so a passing 500 on a refresh no longer disconnects a channel), and
  the writes a provider names through `resendsServerError(url, method, body)`
  in `social.abstract.ts`: upload steps and draft containers that nobody sees
  until the call that publishes. Upstream resends every unmapped 500, POSTs
  included, which could publish a post twice. A 502 or 503 is resent only with
  an `Idempotency-Key` (Mastodon's statuses and replies), a 504 never, and the
  wait follows the platform's `Retry-After` (capped at 30 s) instead of a
  fixed 5 s. `handleErrors` is told the failed request as a third argument,
  so a provider can make a mapped retry final on the call that publishes:
  Pinterest's `POST /v5/pins`, Facebook's publishing calls and private
  replies, LinkedIn's `POST /rest/posts` and comments, X's `POST /2/tweets`
  and article calls, and Instagram's replies, private messages and first
  comment now fail with a refusal that says it may be live. Instagram's
  `media_publish` and Threads' `threads_publish` are not named, because Meta's
  docs do not say a container can be published only once. When upstream adds
  a `retry` mapping or a resend, check whether that call publishes before
  taking it as it is.
- **"May be live" in the failure email and Create Post (#470, #473, #486).**
  An unmapped server error on a publish write stores `SERVER_ERROR_MAY_BE_LIVE`
  (`social.abstract.ts`), and every mapped "may be live" refusal carries the
  sentence `NOT_SENT_AGAIN`
  (`libraries/helpers/src/utils/post.error.message.ts`). The post workflows
  hand the notice activity only the failure's text, so that
  sentence is the signal: `isUnconfirmedPostError` recognises it, the failure
  email reads like the "couldn't confirm" one, and Create Post's banner says to
  check the network first. A spec scans the providers so a new "may be out
  anyway" line cannot leave it out. In a run that publishes again (post
  workflows v1.0.8 and later), the "didn't go out" email waits for a final
  cause, and a raw error stores a line saying we are trying again
  (`ENDS_WITHOUT_ITS_OWN_NOTICE` and `INTERNAL_FAILURE_RETRYING` in
  `post.activity.ts`). None of this is upstream's. A synced provider message
  that says a post may have gone out must carry `NOT_SENT_AGAIN`.
- **LinkedIn Page on `/rest` (#470).** The page picker, the Page profile
  re-read, the page, follower and share statistics and `socialActions` call
  `/rest` with the versioned header (`organizationAcls`, `organizationsLookup`
  and the Images API take the place of `/v2` decorations). Only `/v2/me` and
  `/v2/userinfo` stay; they have no `/rest` form. Upstream still calls `/v2`
  there, with a `LinkedIn-Version` header that `/v2` ignores. Both LinkedIn
  tiles and the LinkedIn pixel read one exported `LINKEDIN_API_VERSION` in
  `linkedin.provider.ts`, `202610` here. Upstream has a constant of the same
  name in the same file at `202611` (`8cd3af502`, its value not taken in
  December), and still pins its comment call to `202306`, which LinkedIn
  sunset on 2024-12-16. On a conflict keep our value and our `/rest`
  addresses, and move the version on purpose, for both tiles and the pixel at
  once.
- **HeyGen on v3, and the dashboard functions (#470, #467).**
  `heygen.provider.ts` calls `/v3/users/me`, `/v3/models/audio/voices`,
  `/v3/avatars/looks`, `POST /v3/videos` and `GET /v3/videos/{id}`. Upstream
  still calls v1 and v2, which HeyGen stopped supporting on 2026-10-31. The
  method names and signatures are upstream's, so a synced HeyGen change is
  mapped onto the v3 calls. `POST /third-party/function/:id/:name` runs only
  methods marked `@DashboardFunction`, as upstream's `6e0a37db9` does (left out
  in December, taken here). Ours adds an optional `creditCost` to the
  decorator, charged by `ThirdPartyManager.callFunction`, so HeyGen's
  `generateVoice` costs what `autopostText` costs; its metadata is the options
  object, not upstream's `true`. `/integrations/function` runs only a
  channel provider's `@Tool` methods and the ones marked `@DashboardFunction`
  (`IntegrationManager.isDashboardCallable`, upstream's `9383f5be4`), and
  only names on `CALLABLE_PROVIDER_FUNCTIONS` reach it. Ours also marks X's
  `subscriptionInfo` and WordPress's `publishStatuses`, lookups upstream does
  not have; keep a new lookup marked when it is synced.
- **Discord API v10 (#470).** Every call goes to
  `https://discord.com/api/v10` (`DISCORD_API`) with the
  `DiscordBot (url, version)` User-Agent that Discord asks bots to send.
  Upstream calls the unversioned `/api`, which is the deprecated v6. Map a
  synced Discord address onto `DISCORD_API`.
- **API version pins (#470).** Whop's `/api/v1` calls send
  `Api-Version-Date: 2025-01-01` (`WHOP_API_VERSION`), the behaviour the
  provider was written against. DEV sends Forem's v1 `Accept` header
  (`application/vnd.forem.api-v1+json`), as v0 is deprecated. Google Business
  Profile reads the location picture from the v4 media list, since v1 has no
  media read. VK reads one `VK_API_VERSION`. Upstream sends none of these
  headers. Keep them on any synced call.
- **Twitch token validation (#470).** Twitch's token is validated at
  `id.twitch.tv/oauth2/validate` at most once an hour per channel before it is
  used (a Redis key, `twitch:token-validated:<id>`), as Twitch requires of
  every app. Upstream never validates.
- **X: one text per account (#484).** X's developer policy forbids identical
  or substantially similar content across accounts, and a breach can cost the
  app its API access. `uniqueTextPerAccount(message, settings)`, a new
  optional method that only X sets, lets `PostsService.repeatedTextChannels`
  refuse the same text on more than one X account in one request: in
  `validatePosts`, in `createPost` before anything is written, across the MCP
  schedule tool's channels, and in Auto Post, which saves the later X channels
  as drafts. The **Add Re-posters** plug (`x-repost-post-users`, other X
  accounts reposting the post) is removed for the same reason, and a post saved
  with it is skipped by `processInternalPlug` without a charge. Upstream has
  neither the check nor the removal: never take the plug back. Also ours on X:
  pictures keep their format (only a real GIF goes as a GIF, others are made
  2,048 px wide only when wider) where upstream re-encodes every picture as a
  1,000 px GIF; alt text through `POST /2/media/metadata`; a 402
  credits-depleted answer mapped and sent to the owner through the new
  optional `ownerAlert(body)`; and `creditCost` finding links with
  `twitter.extractUrls`.
- **YouTube (#484).** `selfDeclaredMadeForKids` is sent only when it is
  `'yes'` or `'no'`; left out, the channel's own setting applies. Upstream
  always sends it, as false unless `'yes'`, which overrode the channel. The
  channel's `status.madeForKids` is read when the channel is picked
  (`fetchPageInformation`) and kept as a "Made for kids" entry in its
  additional settings, which the composer starts from. Channels connected
  earlier are backfilled through the new optional
  `missingAdditionalSettings(accessToken, internalId, current)`, asked after a
  token refresh and after a reconnect; it adds only an entry of a title the
  channel has none of, so an answer edited in Publishing options is never
  replaced. Paid promotion is a new `paid_product_placement` setting, always
  sent as `paidProductPlacementDetails.hasPaidProductPlacement`: since
  2026-11-16 an upload that leaves it out is not declared free of paid
  placement, and upstream leaves it out. Post statistics read through
  `videos.batchGetStats`, and the new optional `dailyPublishCap` (100 a day,
  America/Los_Angeles) warns the alerts channel at 50% and 80%.
- **Instagram (Facebook Login) reads with the Page token (#482).** Container
  status, the permalink, the blocked-publish check and a comment's permalink
  try the Page token first and ask with the user token only when Graph refuses
  the Page token (`pageTokenRead`). The provider has `tokenNeverExpires`, so
  the user token's 59-day expiry no longer flags the channel and stops its
  posts. Upstream reads with the user token whenever there is one and only
  sets `noRefreshBeforeCall` (`82121e28c`). Audio search keeps the user token,
  which the Audio API asks for, and when it is refused the picker says the
  music list is unavailable without flagging the channel.
- **TikTok (#482).** `refreshToken` returns the exchange's answer with no
  profile read after it. TikTok rotates refresh tokens since 2026-11-30, and
  upstream's read after the exchange threw the new pair away when it failed,
  so the channel needed a reconnect. Keep the refresh free of reads. Each
  Direct Post reads `creator_info` first and is refused before anything is sent
  when the answer says the creator cannot post that way, because TikTok counts
  `privacy_level_option_mismatch` as misuse of the API; upstream reads
  `creator_info` only for the video length. TikTok Business refuses a Direct
  Post video that is not public, since its video endpoint has no privacy
  field, and its photos can carry `is_ai_generated`.
- **"Made with AI" for media our generators made (#472, #482).**
  `Media.aiGenerated` marks what our image and video generators, the post
  generator and Auto Post made. Each provider names its label's settings key
  (`aiLabelSetting`), the composer ticks the label when such media is
  attached, and on providers with `aiLabelAutoApply` the server sets it on a
  saved post whose caller left the key out (MCP, public API, CLI, Auto Post,
  Copilot cards); a value sent either way is kept. Since #482 that is X,
  YouTube, TikTok, TikTok Business, Facebook, both Instagram tiles and Threads:
  Meta's label parameters are now documented for every API version, and
  Facebook's label is an edit after publishing that cannot fail a post.
  Facebook story videos carry it on the finish call; Instagram stories carry
  it too since the parity batch below, as upstream sends it. Pinterest has
  `aiLabelSetting` only (#478), so the composer ticks it and the server never
  sets it. Upstream has the labels but never ticks them.
- **Mastodon and Bluesky (#478).** #478 stopped sending Mastodon
  `visibility: public` so the account's default applied; the parity batch
  below sends `public` again, as upstream does. Bluesky
  pictures are downscaled only above 2,000,000 bytes
  (`BLUESKY_IMAGE_MAX_BYTES`, the current `app.bsky.embed.images` blob limit),
  where upstream downscales above about 976 KB, and a video over 300,000,000
  bytes is refused before scheduling. A self-hosted PDS older than the April
  2026 lexicon change may still refuse pictures between 1 and 2 MB; that risk
  was accepted.
- **Threads counting (#482).** Emoji count as their UTF-8 bytes toward the
  500, as Threads documents, through a per-network option in `count.length.ts`
  (`PER_CHARACTER`), so no other network changes. Upstream counts Threads in
  characters, which this fork took in November (#424). Keep the option when
  upstream changes the counters.
- **Comment automations (#485).** On top of the December entry above, none of
  it upstream's: `AutomationRun.claimedAt` is set with one conditional write
  before the first send, as a post's `claimPost` is, and a run found claimed
  is closed as unconfirmed, never sent again. Deleting an automation clears
  `Post.automationId`, so its posts fall back to the channel's automation. An
  Instagram comment on a boosted post is matched through `original_media_id`.
  A connect, a reconnect, a page pick or `/enable` subscribes the channel at
  once. When upstream changes `runAutomation`, keep the claim ahead of the
  first platform call.
- **Roles (#467, #486).** With billing off, `PermissionsService.check` still
  asks for an `ADMIN` or `SUPERADMIN` role for the `ADMIN` section; only the
  plan sections open up. Upstream opens every section, `ADMIN` included, to
  every member when billing is off. A refusal of the `ADMIN` section answers
  403 (`SubscriptionException`), where upstream answers 402 for every section,
  so the app no longer opens its Payment Required dialog for a role refusal.
  Changing a webhook needs `[Create, ADMIN]`, where upstream checks the
  `WEBHOOKS` plan section. Adding and removing a third-party API key, and the
  answer of API key rotation, are upstream's again (see "Back to upstream's
  behaviour: API, MCP and teams").
- **Session writes and invites (#467, #486).** `AuthMiddleware` refuses a
  change signed in by the session cookie unless its `Origin`, or its `Referer`
  when there is no `Origin`, is on `FRONTEND_URL` (`isSessionWriteAllowed` in
  `libraries/helpers/src/auth/same-origin.ts`); a request with the `auth`
  header and no `Origin` (the mobile apps, the frontend's server-side calls)
  passes. The check is ours: keep it when upstream changes
  `auth.middleware.ts`. Invite links are single use (`invite:used:<org>:<id>`
  in Redis, `SET NX`), a signed-in visit joins through the same email check as
  a sign-in, and `POST /user/join-org` answers a `reason` (`expired`, `used`,
  `no_team_seats`, `other_email`) that the proxy carries to `?invite=` for a
  translated toast. Upstream's route answers `{ id }` only.
- **Public API, MCP and OAuth registration (#469, #472).** An untyped
  `POST /public/v1/posts` is a `schedule`, with every check a schedule gets
  (upstream passes the missing type on). A post to a disabled,
  needs-reconnect or unfinished channel is saved again, as upstream saves it
  (see "Back to upstream's behaviour: API, MCP and
  teams").
  `POST /oauth/register` is throttled per address (`OAUTH_REGISTER_LIMIT`, 60
  an hour when unset) and caps `redirect_uris` and `client_name`; the MCP
  schedule tool has an hourly cap of its own (`MCP_POST_LIMIT`, 300 when
  unset); a member who is not an admin can deny on the consent page. Channel
  analytics `?date=N` reads the shortest offered window that covers `N`.
  `POST /public/v1/generate-video` takes an `Idempotency-Key`, and
  `/generate-video/start` with `/generate-video/status/:jobId` run the same job
  as the app and MCP; without the key the synchronous route is unchanged for
  n8n. None of these limits or routes is upstream's.
- **Copilot (#472).** `@copilotkit/react-textarea` 1.72 sends nothing, so
  Plugs, Auto Post and Signatures use plain textareas, and the
  `/copilot/chat` route that only those fields used is removed, with
  `GET /copilot/credits` and `GET /copilot/:thread/list`, which nothing called.
  Upstream still has all three routes: a synced change to them is a
  modify/delete conflict, drop it. A person's message in a turn is capped at
  25,000 characters (413), and composer runs ask Mastra memory for no thread
  title.
- **Posts (#486).** A `type: 'update'` save that changes a queued main post's
  date re-arms its workflow after the save, and refuses a date already past
  first, the rule `changeDate` already had. Upstream's `createPost` starts no
  workflow for an update, so the post still went out at the old time. Keep
  this when upstream changes `createPost`.
- **Product news at sign-up (#481).** With billing on, sign-up, activation and
  invite joins call `NewsletterService.registerAtSignup`, which adds nobody,
  and a buyer is added when a charge of our plan is paid
  (`StripeService.paymentSucceeded`): the soft opt-in the list relies on covers
  customers only. Without billing everyone is added at sign-up, as upstream
  does. A synced `NewsletterService.register` call on a sign-up path becomes
  `registerAtSignup`.
- **Calendar (#466).** The week and month cells read one hour clock from the
  calendar context (`useNow('hour')`), the clock of upstream's `47175b5af`,
  adapted; its now line and month-day badge are not taken, as our calendar has
  its own now marker. The refusal of a drop on a past hour and the next
  five-minute mark for a drop on the current hour are ours.
- **Other provider changes (#470, #478, #482, #484).** Each is checked against
  the platform's docs, linked beside the code; on a conflict keep ours. Kick,
  Twitch, DEV, Hashnode, ListMonk and Moltbook refuse attached media in
  `checkValidity` instead of publishing the text without it. LinkedIn: a `#`
  that starts a word with a letter in it is a real hashtag (upstream escapes
  every `#`), comments are plain text with mention `attributes`, a video goes
  up part by part to each upload instruction's own address, and images carry
  alt text. Alt text is also sent on Discord, Slack and WordPress. Pinterest
  maps `PINNER_DATA_ACCESS_DENIED` and pages its boards through `bookmark`.
  Google Business Profile posts in the location's own `languageCode` (upstream
  sends `'en'`). Instagram asks for `follower_count` in a call of its own.
  Slack's channel list pages through `conversations.list`, and Hashnode takes
  up to 15 tags (`HASHNODE_MAX_TAGS`).
- **Smaller (#466, #468, #486).** `GET /media` takes an optional `type`
  (`image`, `image-static`, `video`), also on the public API, and searches the
  name the library shows. `getIntegrationsList` orders its rows (enabled
  first, then network, name and id). Channel analytics keep an answer without
  data points for 5 minutes, not the hour. `/user/subscription` answers
  `platform: null` for a plan no registered provider sells, where upstream
  leaves the field out. `ConfigurationChecker` warns, without refusing to
  boot, on a shipped or short `JWT_SECRET`, on `ENCRYPTION_KEY` unset on an
  install others can reach, and on open registration with billing off.

Not recorded, because upstream has no counterpart or it is a plain fix: the
Seedance status retries, Image Text Slides and the post generator (#472),
Slack's permalink fallback and Lemmy's partial publish (#470), and the
Configure Channel page count, review-ask banner and post-search fixes (#486).

Since then, in the PR that follows #486:

- **DataFast (`datafast.component.tsx`).** It loads whenever
  `DATAFAST_WEBSITE_ID` is set, as upstream's does, but from a client
  component that skips the pages whose address carries a secret
  (`untracked.pages.ts`), like the ads tags; upstream's is a plain `<Script>`
  in the root layout that also runs on reset, activation, invite, connect and
  preview links and reports their address. Its `data-domain` is the root
  domain of the page's own host, measured in the browser, where upstream
  hardcodes `postiz.com`. The sign-up reads `datafast_visitor_id` when the form
  is sent, not when it mounted (the script runs after the page loads, so a
  first visit that starts on the form had no cookie yet). Keep all three.
- **A comment on a post preview tells the team (`createPublicComment`).**
  Upstream only writes the comment. Here a guest's comment, or one from an
  account outside the workspace, adds an in-app notification linking to
  `/p/<id>?share=true`, at most once an hour per preview (a Redis `SET NX`
  key), and the notifications panel gives `/p/` links an "Open preview" button
  (a new tab, so the ads tags and DataFast of the app page never see the
  preview's address) whatever the comment says. No email: the publishing emails follow the
  success and failure preferences, and a comment is neither.
- **LinkedIn comment ids.** A first comment keeps its own `commentUrn` and
  links to `feed/update/<post URN>`; upstream stores the parent post's URN
  (`object`) and an `embed/feed/update` link.
- **Instagram `music()` removed.** It called `/music/search`, which Meta does
  not document; `audioSearch` (`/ig_audio`) is the audio search. If upstream
  touches `music()`, leave it out.
- **Sign-in proves the inbox (account linking hardening).** Upstream finds a
  Google or Apple sign-in by its provider id only and requires activation.
  Ours links Google, Apple and an emailed code to the account that has the
  address, so it records when an inbox was first proven
  (`User.emailVerifiedAt`, migration `20261209170000_user_email_verified_at`).
  The column defaults to now, so every account that existed when it was added
  counts as proven, whether the install migrates or runs `db push`, and only
  an email+password sign-up starts null (`createOrgAndUser`). Google and Apple
  link by address only when they say they verified it (`emailVerified` from
  `getUser`; GitHub's verified primary counts too), and an unverified one
  opens no new account. The first proof that reaches an account by its address
  (`UsersService.proveEmail`: a code, Google, Apple or a reset link) removes,
  on an account nobody had proven, its password (a reset keeps the one it
  sets), the sign-ins linked to it other than the provider it was made with,
  and every signed-in session, and emails the inbox (not when the account was
  still waiting on its activation link: nobody could sign in with it).
  Activation is upstream's rule again: on whenever an email provider can send
  the link, `REQUIRE_EMAIL_ACTIVATION=false` opts out. A sign-up waiting on
  its link keeps the visit it came from in Redis for 30 days
  (`keepSignupAttribution`), and `/billing/embedded` and `/billing/subscribe`
  fill what the browser did not send. Keep all of it on a sync that touches
  `findExistingOauthUser`, `verifyOtp` or `forgotReturn`.
- **The abuse guard counts the sender first.** `AbuseGuardService.challenge`
  counts the IP, then checks Turnstile, and only then counts the address, so
  requests without a solved captcha no longer lock an address out of its
  sign-in code. The siteverify call stops after 10 seconds and refuses an
  answer solved on another host than `FRONTEND_URL`'s, and a captcha token is
  at most 2048 characters. `/auth/resend-activation` is capped like
  `/auth/forgot`.

And in the long-tail networks and AI PR (`fix/longtail-networks-ai-2026-12`),
each against a vendor doc cited in the code:

- **Lemmy logs in only when it must.** Upstream logs in on every post, comment
  and community search; Lemmy counts logins in its `register` rate limit
  (lemmy.world: 5 a day per IP). Here the session saved at connect is used, a
  write Lemmy refuses with `not_logged_in` logs in once and is sent again, and
  the search sends the saved session without a login. A connect that gets no
  `jwt` (an account awaiting approval or email confirmation) is refused. Posts
  take 50,000 characters and comments 10,000 (upstream: 10,000 for both); a
  second picture or comment media is refused at schedule time.
- **Moltbook verification challenges are answered** once, by
  `solveWordProblem` in `openai.service.ts`; a post or comment Moltbook keeps
  hidden ends as `PublishedWithError`, never as published.
- **OpenAI `safety_identifier`** (sha256 of the organization id) on every
  OpenAI call made for an organization: `OpenaiService`, the generator and
  autopost LangChain models (built per organization) and the Copilot's
  provider options. `OpenaiService.meteredClient` and its metering helpers are
  gone (no caller).
- **AI vendor outages reach the alerts channel** (`aiVendorOutage`,
  `AiVendorError`), at most once an hour per vendor and reason.
- **HeyGen renders as a job**: `/third-party/:id/submit` answers `{ jobId }`
  and `GET /third-party/:id/submit/:jobId` saves the video once, marked as made
  with AI. The engine is sent as Avatar III, as v2 rendered.
- **Smaller:** Nostr takes `nsec` keys, connects to a relay with a 5 s limit
  and tags replies per NIP-10; VK uses API 5.199, checks the granted scope at
  connect and uploads one file at a time; Listmonk lists with `per_page=all`,
  connects without `settings:get` and links only an archived campaign;
  Farcaster sends `idem`, keeps to 2 embeds and checks the signer at connect;
  Twitch tokens are validated hourly (`validateSession`); Kick cuts at code
  points; R2 writes send no ACL or `ChecksumMode` and have timeouts; Kutt reads
  `visit_count`; Short.io's domain is `SHORT_IO_SHORT_LINK_DOMAIN`; the unused
  short-link conversion and listing methods are removed; Reel.Farm pages by
  `total` and shows greenscreen videos; fal gets only the parameters
  ideogram/v2 documents; the image sets `COPILOTKIT_TELEMETRY_DISABLED`.

## Notifications, the trial and the X pixel (parity batch D, 2026-12-09)

Owner decisions from the same audit.

- **The bell is upstream's again:** `GET /notifications/list` marks the
  notifications read and returns the cutoff from before, which paints the
  unread rows; the panel asks for it only when it opens. Our
  `POST /notifications/read` is gone, and **Mark all read** only clears the
  highlight. Keep upstream's side here on a later sync.
- **Ours on top: notices are pushed.** No polling. Every notification
  `NotificationService.inAppNotification` saves is published on the Redis
  channel `notifications:live` (`LiveChannel` in
  `libraries/nestjs-libraries/src/redis/live.channel.ts`), never awaited, so
  an unreachable Redis cannot hold an activity. Each backend process
  subscribes once and writes it to the open `GET /notifications/stream`
  responses of that organization: server-sent events with a `ping` every
  25 s, `resync` when the subscriber's Redis connection comes back, and
  `bye` after about a minute, when the stream ends so the tab signs in again
  through the auth middleware (an ended session or a removed member stops
  getting notices). `X-Accel-Buffering: no`; at most 20 streams per person
  in a process (429 above). The browser shows a toast and lights the dot
  (`live.bridge.tsx`), keeps one stream per visible tab, drops it a minute
  after the tab is hidden, reopens one that is silent for a minute, and
  reconnects with a growing wait. `main.ts` ends the streams on SIGTERM.
  Without REDIS_URL only notifications made in the backend's own process are
  pushed; the rest wait for the bell. Upstream has no stream; keep ours.
  `GET /notifications/list` does not mark read for a page on another site
  (`isForeignCrossSiteRequest`), since GETs pass the session's CSRF rule.
- **The trial is the whole product** unless `TRIAL_FEATURE_LOCKS=true`.
  Upstream locks Seedance and clipping in the trial (`trial: false`,
  `isTrailing`); ours reads the switch in `assertConnectAllowed` (X),
  `media.service.ts` (Seedance) and `clipping.service.ts`, and the frontend
  shows the lock cards only with it (`trialFeatureLocks`). The 412 for a
  channel another account connected during a trial is upstream's anti-abuse
  rule and stays on either way. The OAuth callback loads the organization
  with its subscription, so a Stripe trial reads as running however long
  after signup it started. The video list (`VideoManager.getAllVideos`, read
  by the app, `generateVideoOptions` and the Copilot) marks every generator
  usable in the trial while the switch is off.
- **The X pixel** sends the page address, as upstream does: no
  `hide_page_location`. Pages whose address carries a secret still load no
  tag (`useTrackingAllowed`).

## Back to upstream's behaviour: providers (parity batch B, 2026-12-09)

The owner went through the audit of where ours differs from upstream and
chose upstream's behaviour for these. Take upstream's side on a later sync;
what stays ours is named.

- **Page picker:** several pages in one save only on the providers upstream
  marks `multiAdd` (Facebook, Instagram, LinkedIn Page, Google Business
  Profile). YouTube and Tumblr pick one: the picker is a radio group there
  (`multiple` in the continue config) and `saveProviderPage` refuses more
  than one page. Ours keeps the all-or-nothing save, the plan count before
  any write and the error state of the picker.
- **Instagram composer:** Post / Reel and Story, with audio and Trial Reel
  under Post, and no switch to Reel on its own. A post saved as `reel`
  opens as `post`; the DTO and the provider still take `reel`, which
  publishes as `post` does. Ours clears a Trial Reel tick and an attached
  track when the type moves to Story, since the server would refuse the
  story over options it no longer shows.
- **Instagram stories** carry `is_ai_generated` on each story container,
  with either login, and the composer shows Made with AI on a story.
- **Facebook** sends the embedded `link` with photo posts too (the background
  preset stays text-only). Its field is labelled Embedded URL
  (`facebook_embedded_url`), where upstream's label still says text posts
  only.
- **Google Business Profile:** an event without dates is dated on the day it
  is published (`formatDate`); only its title is required. Ours ends an
  event that has only a start date on that date, where upstream ends it on
  the publish day, before a later start. And ours refuses before
  scheduling what Google refuses at publish (`scheduleProblem`, events and
  offers): an end date without a start, an end before the start, an end
  already past (a day of slack west of UTC), and on one day an end time
  before the start time. An offer still needs its title and both dates.
- **Mastodon:** posts and replies are `public`.
- **TikTok and TikTok Business `auth_removed`:** a `disconnect`, so the
  channel is flagged for a reconnect (upstream's TikTok Business reads it as
  a refresh-token error; upstream's TikTok does not map it). Still never
  resent: the post activity fails a Disconnect as a bad body.
- **X analytics:** not upstream's (32 timeline pages) but the owner's own,
  fewer than ours was: a Refresh reads at most the newest 100 posts of the 7
  days, one timeline page for the overview (`X_ANALYTICS_MAX_POSTS`) and the
  same newest 100 for the post numbers (`analyticsMaxPosts`), since the
  credits balance pays for every read. Credit prices did not change.

## Back to upstream's behaviour: API, MCP and teams (parity batch A, 2026-12-09)

The owner went through the divergences one by one on 2026-12-09 and moved
these back to upstream's behaviour (Batch A, API, MCP and teams). Our
security fixes stay: the team guards against removing yourself or the last
Super Admin, the organization and channel filters on the webhook payload,
the `@DashboardFunction` allow-list, and the snapshot-only rule for X.

- **Roles.** Only the Super Admin changes a role, and the member is emailed
  (`23f9c85fb`, with `e09a35a7b`'s `emailFailed`). An admin can remove
  another admin, as upstream's `myLevel < userLevel` check allows.
- **API key rotation** answers `{ id }`.
- **Third-party API keys** (HeyGen, Reel.Farm) are added and removed by any
  member.
- **Posts to a channel that cannot publish** (switched off, waiting for a
  reconnect, connected without its page) are saved by the public API, the
  MCP schedule tool and `PUT /posts/:id/status`; the workflow fails them at
  their time with its notice. `IntegrationService.publishRefusal` is gone.
  MCP `integrationList` lists every channel with `disabled`,
  `refreshNeeded` and `inBetweenSteps`.
- **`postAnalyticsTool`** (`12911db24`) is taken: one post's metrics per
  day, the same as `GET /public/v1/analytics/post/:id`
  (`PostMetricsService.postAnalytics`). `analyticsPostTool` stays for the
  stored totals. A provider with `analyticsManualOnly` (X) is never read
  live for one post; its answer is the snapshots its Refresh button stored.
  That rule is ours (2026-10-10).
- **Invalid public API requests** (400, 422) count against `API_LIMIT`
  again. `ThrottlerRefundInterceptor` and the storages' `decrement` are gone.
- **The webhook payload** carries the newest post when a platform id
  matches several (`take: 1`).
- **A failed post** moves to drafts and is queued again through
  `PUT /posts/:id/status`. Ours on top: not while its run is still sending
  it (`post_<id>` running, or `INTERNAL_FAILURE_RETRYING`), and not into a
  queue when it may be live already (its error says so, or it kept its
  link). As a draft it keeps both, as upstream's plain state change does, so
  `createPost` refuses to schedule that draft without `republish: true`, and
  a calendar drag of such a failed post is refused too
  (`PostsService.guardStillSending`, `guardMayBeLive`). Queueing a failed
  post runs the checks a draft gets. The unconfirmed notice writes
  "Could not confirm the post status" over whatever text ended the run, and
  the post list hands a channel that never picked its page to the workflow
  as in between steps, so it fails with the "unfinished" notice.
- **Comment automations** are created, changed, switched and deleted by any
  member. The scope refill of older Meta channels (`3349231e4`, `6b1c05cf6`)
  is taken. Upstream keeps `fillMissingScopes` in `IntegrationService`; here
  it sits in `AutomationService` beside `channelActions` and the
  subscriptions, and writes through `IntegrationService.fillScopes`. Keep it
  there when upstream changes it.

## Back to upstream's behaviour: composer, calendar and media (parity batch C, 2026-12-09)

The owner went through the audit item by item and chose upstream's
behaviour for these. Take upstream's side on a later sync; what stays ours
is named.

- **A published post** opens editable, with the date picker, Update and Post
  now: Update asks Just update or Republish. Ours keeps the republish guard
  (`republish: true` is still required, `951cb5e45` above), never offers
  Save as draft on a published post, and keeps Stop repeating, because a
  repeating post's next run already waits and clearing Repeat would still
  publish it once more.
- **Comments** are entries of the thread in the full editor; the textarea
  comment card is gone.
- **Closing the composer** always asks, an empty one too. The delete checklist
  of a post on several channels starts all ticked. The customer selector is
  hidden on a saved post.
- **Channel picker:** a channel that needs reconnecting is listed and can be
  picked; its post fails at its time with the reconnect notice. Ours adds a
  red badge and a card linking to Channels (owner's design).
- **Create Post's default time** (`GET /posts/find-slot`) is
  `findFreeDateTime`, the next free posting-time slot; `soon-slot.ts` is
  removed.
- **Calendar view** comes from the `calendar-display` cookie (week, month or
  day). Ours never saves the Posts list there, since Posts is its own rail
  entry, and keeps week as the first default on every width: the phone's
  week is already a one-day agenda.
- **Card actions:** Statistics on week cards and month chips too, on every
  post that went out with a release id, even when the window would be
  empty (X only while its analytics are on). Go to post only for a post
  that went out, or failed after going out, and does not repeat.
- **Media:** the picker deletes its selected files on a phone. A video's
  automatic poster (the browser's frame or the normalizer's) stays on the
  library row for display; a fresh upload and a generated video are handed
  to the composer, the Copilot and the picker without a thumbnail, so
  YouTube, Instagram and TikTok Business get none unless the person picks one
  in the media settings. Left as it is: when the server remaps a post's video
  path (`updateMedia`, and createPost's `uploadedPath` lookup for an API, MCP
  or CLI post naming the uploaded file), it still copies the row's
  thumbnail onto the post, since the row cannot tell an automatic poster from
  a picked one without a flag. An image is stored up to 10 MB, and an API,
  MCP, CLI or URL-import caller is told so ("This image is too large. Images
  can be up to 10 MB."); the uploader takes 30 MB of an image it compresses
  first, and 10 MB of any other, so nothing is uploaded only to be refused
  (upstream's browser allows 30 MB of any image).
- **Drafts of published posts:** never. Upstream lets a `draft` save turn a
  published post back into a draft; ours refuses it in createPost ("use type
  'update'"), and neither the composer nor the Copilot card offers it.
- **A new post, or a one-channel draft, whose time has passed** asks before
  it goes out at once, with the dialog a saved post moved into the past
  already showed (ours; upstream publishes it without a word, and an X post
  spends credits), and its toast says Publishing now. Saving media settings
  without choosing a thumbnail sends none, so the library row keeps its
  poster and the post gets no thumbnail.
- **A signed-out visit** lands on `/auth` (sign-up), and `/` shows sign-up.
  Ours keeps the OAuth consent page going to Sign in with its `returnUrl`.

## Fixes from the v3.6.189 release check (2026-12-09)

Ours on top of upstream; keep them in later syncs. No workflow file and no
activity parameter changed.

- **YouTube thumbnail read.** `finalizePost` reads the picked thumbnail with
  `readOrFetch` before `thumbnails.set` and outside `runInConcurrent`, and a
  read that fails ends with `PublishedWithError` (the video is live; the post
  keeps its link and says to set the thumbnail in YouTube Studio). Upstream
  still reads it inside `runInConcurrent`, where the serialized axios error
  carries `rejectUnauthorized`, matches `handleErrors`' "Unauthorized", and
  the workflow refreshes the token again and again until it ends "could not
  confirm".
- **Container nginx proxies to 127.0.0.1**, not `localhost`
  (`var/docker/nginx.conf`, and the deploy repo's `app-nginx.conf`).
  `localhost` resolves to two peers in the container, and nginx takes a peer
  of two out after one failed connect, so boot-time refusals plus the first
  long requests (notification streams, uploads) answered other requests 502
  "no live upstreams". Upstream proxies to `localhost`.
- **A draft save never ends a run still sending a failed post** (`createPost`
  runs `guardStillSending` for `draft` too), as #502 already did for the
  queueing saves and `PUT /posts/:id/status`. The guard asks Temporal for
  the post's running runs with the `postId=` query `terminatePostWorkflows`
  uses, so a repeat's own run counts, and trusts the "we are trying again"
  text only when Temporal cannot be asked.
- **A post marked published loses its stored error** (`updatePost`), so one
  the run published on its own retry no longer shows "we are trying again".
  Upstream keeps the column as it was.
- **No "accepted, still processing" notice before the network has the
  post.** The notice is ours (`publishingNotice('processing')`). A provider
  with `pendingBeforeCreate` gets none: its `postPending` hands over only the
  media or opens an upload session, and `finalizePost` sends the post itself
  (text, settings, the whole video), which the network may still refuse. Set
  on X, LinkedIn (and LinkedIn Page), Bluesky, Mastodon (and custom
  instances), Pinterest and YouTube. TikTok, Instagram, Threads and Facebook
  stories keep the notice: their `postPending` hands over the whole post (a
  container with its text, the upload) for the network to process, so the
  notice is true for them even where `finalizePost` then publishes it.

## Instagram video publish errors (2026-12-10)

Ours on top of upstream, in the Instagram provider; keep it in later syncs.
No workflow file and no activity parameter changed.

- **2207085 is read by the call it answered.** Upstream maps every 2207085
  to "please check the video format, duration and resolution". On
  `media_publish` it comes as "Fatal" with "Generic Internal Error" for a
  container that already FINISHED, so the file is not the reason, and it has
  been seen on reels of accounts whose Facebook Page lost its link to them.
  Ours says Instagram accepted the post and refused to publish it with an
  internal error ("the post": 2207085 is undocumented and `pendingData` does
  not record the media type). On the Facebook-login tile `igMediaPublish`
  first asks the Page once, with the Page token (`igPageLinked`,
  `/me?fields=instagram_business_account`), and when the Page no longer has
  the account the refusal is worded as the (#10) answer: check in Meta
  Business Suite that the account is linked to its Page, then reconnect the
  channel. Both stay a bad body, so nothing is published again. In a
  container's status 2207085 reads "could not process the video", without
  blaming the file. If upstream rewords its 2207085 line, keep ours.
- **2207053** says what Meta documents, an unknown upload error to try
  again, with Instagram's limits only as what to check if it keeps failing.
  Upstream says the video may be over the limits.

## Silent failures from the production audit (2026-12-10)

Ours on top of upstream; keep it in later syncs. No workflow file and no
activity parameter changed.

- **A refused read never flags a Meta channel.** Facebook and Instagram
  answer no token from `refreshToken`, so a refresh after a refused read
  could only flag the channel and email a reconnect request (one insights
  read flagged a publishing Instagram channel on 2026-12-10). Facebook now
  says `cannotRefreshToken` as Instagram does, and channel analytics, post
  statistics, a post's link, missing content and the post-metrics sync skip
  the refresh for such a provider. Upstream refreshes on every refused read.
- **A renewal the network did not answer flags nothing.** Every provider
  that renews tokens sends the renewal through `renewalAnswer` (no answer,
  429, 5xx or a non-JSON page throws `RefreshUnavailable`) and reads the
  profile after it through `readAfterRenewal` (a failed read keeps the new
  tokens). Google: only `invalid_grant` is permanent. TikTok Business: its
  rate-limit and server codes count as not answered; Threads and Instagram
  standalone: Graph's rate-limit codes and `is_transient`. A channel with no
  stored refresh token is refused before anything is sent. Upstream flags on
  all of these; if it rewrites a provider's `refreshToken`, keep the two
  helpers.
- **A tool trigger renews once.** The public API's
  `/integration-trigger/:id`, like the MCP trigger and the app's function
  call, renews at most once and never for a provider that cannot renew.
  Upstream's public trigger renews and asks again without end.
- **Instagram `media_publish` is never resent blind.** 2207001 and 2207082
  are a bad body on `media_publish` (still `retry` elsewhere), and
  `igMediaPublish` reads the container after any refusal: PUBLISHED is
  reported as published, FINISHED after 2207001/2207082 is read again after
  a pause and published once more, anything else fails as before. This
  replaces the 2207051-only recovery.
- **Wording.** Facebook 2069019 with `is_transient: true` is resent and does
  not blame the file; Instagram 2207006 and 2207052 no longer ask for the file
  again. The failure notice adds no second full stop.
- **Ops alert.** `informAboutRefreshError` posts one line to the alerts
  channel (network, channel id, cleaned reason) when `SLACK_ALERT_WEBHOOK_URL`
  is set. Upstream has no alerts channel.

## Where the sync currently stands

Watermark: `630f52f10` (upstream head 2026-12-10, the end of the third
December sync, merged with `-s ours` in #530).

Everything upstream had written by that commit is either in this tree or
listed below with a reason, and `main` has that commit as an ancestor through
a `-s ours` merge (see "Next time"). The previous watermarks were `820a02f08`
(2026-12-09, #520), `2a4f078e5`
(2026-12-08, #457; that range ended at `74534b681`, and the two upstream
commits after it were taken in a follow-up, see December), `44df988cb`
(2026-11-24, #432), `a5affe62c` (2026-10-24),
`91c91f633` (2026-10-09), `374fb202` (2026-09-25),
`60431b08` (the same day, before
three late commits), `5ff9e0b2` (2026-09-22, the first one merged that way),
`8b84b0dc` (the same day, before three README commits), `6f107801`
(2026-09-19) and `c9382d98` (2026-09-03).

Skipped, deliberately:

| Upstream | Why |
|---|---|
| `48bf76af` | Points the security policy at upstream's own advisory intake |
| `3686d8ab` | Reflows two Bluesky expressions onto single lines so a `@ts-ignore` lands on the right one. We had already fixed the same error by narrowing the union once, which needs no suppression at all |
| `0b6dc6c5` | `GET /public/v1/users` returns id, name and email for any user by substring, behind a guard that only asks whether the calling organization has a superadmin *member*. A customer workspace our admin joined could enumerate every email address |
| `d26c68dc` `74b01ada` | An "Add to Claude" button linking to upstream's own Claude directory listing |
| `4f296fc0` `c9382d98` | Rework the onboarding modal this fork's redesign removed (agent setup lives under Connections), on upstream's hosted links and deprecated tokens |
| `bade093d` `40c869b5` `04a157ab` `d2a7b50a` `a1b94565` | Upstream's contributor process: their PR template and their CLAUDE.md QA rules |
| `d45c1c62` `59448d3b` `2db51c7f` `3c4cc6d7` `9c014364` `7e86a129` `b8427ba3` `ec162d2a` | Upstream's staging CI |
| `e2d5b9c5` `914b29f0` `b3cace23` | RunPod media processing. This fork runs its own ffmpeg normalization (see Media below) |
| `07fd99ef` `ee3eaa60` | Upstream's staging CI |
| `6b40c644` `1207941b` | A boot-time Mastra storage init and its revert; net zero |
| `facc77d8` (in part) `9485ca50` `c3e06973` | The `x-postiz-org` override, `x-postiz-include-deleted`, and the search-term rule of the `GET /public/v1/users` search from `0b6dc6c5`. Together they let one organization's API key act as any other; the debug endpoints of the same set were taken for the calling organization |
| `7cef69c1` | Widens the scope of upstream's own security advisory intake |
| `3d3e9eee` `6af357dd` `c0238437` | Upstream's ChatGPT app-directory listing (`chatgpt-app-submission.json`) |
| `8b84b0dc` | Reworks the onboarding modal this fork removed, around upstream's Claude, ChatGPT, Cursor and Grok Bot directory listings |
| `87ac77c6` `c33f2188` `5ff9e0b2` | Upstream's own README and the agent icons it shows. This fork's README is PostQueen's |
| `305f7c0d` `38cb6a41` `b90fc691` | Upstream's own README: their cloud versus open-source section and compliance line |
| `2e1b6ebd6` `ac27b0037` `bf89e2ed8` | Upstream's README sponsors (October) |
| `cc0fdf909` `2407718ec` `256f2b468` | Upstream's CLAUDE.md rules |
| `f66844f7f` `e25dd934d` | Upstream's security contact address |
| `876ab9e6d` `4583ac5d6` | The "self hosting connector": Postiz Cloud's MCP relaying to a self-hosted instance, an "Official connector" tab pointing at upstream's directory listings, and a new table storing third-party API keys in plain text |
| `6b102afb7` (in part) | `chatgpt-app-submission.json`; the `destructiveHint` on the post settings tool was taken |
| `7b29d401d` `5ac6e10f5` | Move Plugs and Integrations into settings tabs and rename Developers to Agents; this fork's navigation keeps Plugs under Channels and Settings as Workspace / More / Developers |
| `4c5d42a92` | Superadmin reset of an organization's AI credits; it only reaches another organization through the `x-postiz-org` override refused above, and it deletes ledger rows our credits system relies on |
| `48aa7e2cc` `e756fa574` | Upstream's mobile composer and mobile calendar filters (visual; ours is responsive through `data-mobile`). Bulk delete in the media library from `48aa7e2cc` could be ported later |
| `9fedac402` | Upstream's responsive pass over components this fork replaced, plus an AGENTS.md |
| `b08bad843` `169c66aae` `fffe4faf6` `adf1a8f50` | Calendar card visuals (green frame, red delete, icon order); the calendar cards here are ours |
| `c9138d355` `f28c25221` | AgentMedia, removed from this fork |
| `0cf459623` `277d3620a` `fa4722990` `3b36d5ed2` | Tags that only steer Sentry's report dialog, which this fork does not show, and a toast key the adapted uploader fix does not use |
| `273c7b504` | Streak checks by last publish date. Posts have no published-at column (`publishDate` is the scheduled time), so a late post could end a live streak; needs that column first. The column came with #448 in December (`Post.publishedAt`, set from then on, never backfilled), so this can be reconsidered |
| `c8bf9d8f4` `e333f75bd` | Curating post errors at read time by parsing stored JSON; this fork stores the extracted text at write time, so parsing would hide every message |
| `e5f6fff33` `3205ce10e` | An MCP video-cover attachment and its revert; net zero. Upstream re-landed it as `b318a6a5a`, taken in October (#397) |
| `791d42c48` | Renames a settings tab to "Agents / Dev"; this fork's nav keeps Developers |
| `f1a24b5fa` `31eda4942` | A notifications restyle on hex colours; its behaviour fix (no `dangerouslySetInnerHTML`) was already here. The list marks items read again since parity batch D (2026-12-09) |
| `4ea5af7d3` | Says autopost creates drafts; ours honours `onSlot` and asks draft or publish |
| `cf9ed5afc` `2ffd05fc4` (in part) | Raised Sentry replay, trace and profiling rates: no replay here, and the rates are a quota call (the noise-span filter of `2ffd05fc4` was taken) |
| `b53f41bdd` | Upstream's ChatGPT app submission file |
| `5e62c6288` | An exact Node engines pin; we run 22.23.4 since #390, and the pin would refuse every other 22.x install |
| `4cab87301` `08c8433e7` `ef0c907d8` (in part) | The opt-in "adjust to platform limits" flag; our ffmpeg path normalizes every upload, and the flag off would stop `.mov` normalizing (`mediaStatusTool` and the status mapping were taken) |
| `5fb2f5368` `280080793` `f65de34e2` | An unused import, a formatting-only redeploy, an empty commit |
| `c145f0c3b` (in part) `70911f869` | The post-checkout "channels re-enabled" notice. Its backend half was already here (`enableAutoDisabledIntegrations` with headroom), and its all-or-nothing copy does not fit our partial re-enable |
| `3f848ccb6` | `db push` without `--accept-data-loss`. Taken in #330 and reverted: our schema since v3.6.89 (the `AGENCY` to `ULTIMATE` enum rename, then the `Credits` idempotency index in v3.6.107) carries changes Prisma flags as data loss even on an empty table, so every self-hosted install on `db push` older than v3.6.107 stopped booting. Those changes cannot actually drop rows (Postgres refuses the cast or the index instead). Self-hosters are pointed at `PRISMA_MIGRATE` with a full baseline in `.env.example` |
| `24fa15026` `e162ffc57` `47f3b3ae8` `ae69cb72a` (November) | RunPod and Transloadit: a local uploader address, a reflow of the RunPod check in the app layout, Image Text Slides rendered on RunPod, and that render's polling. This fork runs its own ffmpeg (see Media below) |
| `acf6c2430` | Patches `getLastPublishDate` from the skipped `273c7b504`; our streak runs on `streakWorkflowV3` |
| `38f0f5a4a` | Upstream's AWS deploy workflow |
| `fe16da81e` `43877cfe5` `9e9f1a0ff` | Empty commits |
| `ecfd943ae` | Cancels the subscription and detaches the card when the trial's $1 card check fails; our `checkValidCard` places no $1 hold |
| `4eafd2102` `3101654fe` | Fixes in upstream's day view slot and launches channel list, which this fork's redesign does not render |
| `920f318f5` `124471829` | Translations of strings this fork does not use: our finish-trial text differs, and the neutral analytics empty-state text of `85e941eba` was not taken |
| `0b6cf42dc` `5bb5d96b5` | Chatbase refunds; Chatbase was removed from this fork |
| `4ff97adfa` (except its guard) | Upstream's channel token encryption: the same `enc:v1:` prefix and `ENCRYPTION_KEY` name as ours in an incompatible format, so every stored token would fail to decrypt (see the November lessons). Only the refusal of a value that already carries the prefix was taken (#419). Its `getIntegrationsList` `omit` is never taken either |
| `60d0cf108` | Step one of keeping tokens out of the Temporal history: activities decrypt a channel's tokens through upstream's encryption service. Inert alone; encrypting Temporal payloads stays a separate, later decision |
| `85a0246b6` | Owner: Slack keeps listing private channels and keeps `groups:read`. The owner posts to a private channel, and others may want to |
| `c07d55958` | Owner: the cancellation feedback step stays, and its reason still reaches the team's "Cancelled" email |
| `951cb5e45` | Owner: the republish guard stays; publishing a published post again still needs `republish: true` |
| `4b7b9901a` `e5ba6362e` | Owner: LeadJourney, not taken |
| `de62bd9d8` | Owner: a staff tool that grants AI image and video credits, not taken |
| `20fa3491b` (December) | Escapes Reddit's preview; Reddit was removed from this fork |
| `fbd3c9ec0` `b2c656118` | Staff tools that grant and reset clipping minutes. They extend upstream's credit grant (`de62bd9d8`, declined by the owner) and superadmin reset (`4c5d42a92`, skipped), neither of which is here |
| `02a41c24a` | A staff AI credit usage table in the impersonation menu, built on the same declined grant modal, with new `Credits.mediaId` and `Credits.source` columns; our credits v2 ledger keeps such details in `meta` |
| `d0da916b3` `d3bbca92d` `06e64d391` | A loading fix and two restyles inside upstream's automations screens; ours are drawn in this fork's design (#451) |
| `343535ace` | A fix to upstream's rail item; this fork's rail is its own |
| `c60708995` | Chooses which page gets the login's own row in upstream's row-copy picker. Ours gives the first page the login's row and checks the page cap first (#445) |
| `7ca86653f` | Reports a multi-page save where every page failed. Ours saves every page or none, and shows the error before the picker |
| `121190358` `9100d79e7` | Empty commits |
| `ac36d5a6a` `f4d8f6aab` `455cfa637` `c7ded1076` `eb14d73b6` | Upstream's CI: a runner setting for private copies, CodeQL in public repositories only, the removal of two workflows we never took, and their release-from-tag flow |
| `d23311257` | Hides the Agents / Dev tab from the User role. Here API Keys and Developers show to every role on purpose: members see the key masked, and Developers does not call the admin endpoint |
| `c94eee8c5` | Moves image generation from `chatgpt-image-latest` to `gpt-image-2.6-sunburst`. This fork left `chatgpt-image-latest` in October for `gpt-image-2.5-flare`, which still works and is the model credit prices are set for |
| `74534b681` | Logs the text of every Telegram `/connect` message a poll did not match. Here that text can be another workspace's pending connect word, which must stay out of logs; connecting Telegram is also deferred here |
| `de3ad6034` (December, second) | Hides channels that need reconnecting from the composer's channel picker. Owner decision (2026-12-09, answer 25): they stay listed and selectable, with a red badge and a card that sends the person to reconnect on the Channels page |

Already here, or empty once picked (second sync):

| Upstream | Here as |
|---|---|
| `3e6206f7` | Our post workflow v1.0.8 (`9226fd61`) |
| `b1930421` | `ca06a35c` already resolves the webhook's post by `releaseId`, and scopes it to the organization and integration, which upstream's version does not |
| `26885010` | Mantine 9 (`f57dfe81`) removed the React 19 warning this worked around |
| `b267fbeb` | `e3b4dc27` already hid the third-party support widget while Create Post was open; the widget has since been removed from this fork |
| `d46c7bb7` | Lockfile specifiers; empty after this sync's lockfile regeneration |
| `12978bef` `0ffdbc97` | `9d7f9e3e` moved Hashnode to gql-beta with the new tag and cover inputs, and also tells a bad token (RefreshToken) from a missing Pro plan and a missing post |
| `678acd4a` | `0901595b` already refuses a video on Slack at validation |
| `9259cf24` (CVE-2026-94455) | `f95bd486` puts the enterprise routes behind their own `ENTERPRISE_SECRET`, so a session token is unusable there, not only rejected |
| `4c835138` (CVE-2026-94456) | `22fae01e` made `makeId` itself a CSPRNG, which covers every caller, the frontend and the workflows included |
| `f9e0d010` (fourth sync) | `4d46754e` already signs Nostr events with the key's bytes |
| `a15f6ea30` (October, second) | #366 already checks TikTok Business photo sizes, stricter |
| `b757cdf00` | #382 `vkCall` already checks both upload responses |
| `2775f59ae` | `b9deca85c` moved the mention dropdown to theme tokens |
| `d95880c8f` (December, second) | `refreshNeeded` is already declared on the composer's `Integrations` type (`calendar.context.tsx`), for the reconnect badge |
| `a36eada0a` | The cancel dialog already says "Keep my plan" |
| `b64b2c004` | #367 already dropped `total_video_impressions` |
| `ea9c82016` | #269 already self-hosts the fonts |
| `42bc85edc` `8d4b871ba` | `f789a93e9`: no replay at all, no prompts or PII |
| `b08559568` `6d4737503` | sharp 0.35.5 and `billing_no_invoices` were already here |
| `c0fee9eaa` `0b22d994b` `b2897ff7d` `23beddcd0` `18a312b6b` `30e1f83ce` | Picked ahead of the sync (LinkedIn mentions, YouTube thumbnail errors, Pinterest retry, YouTube quota) |
| `6682d3200` (November) | The agent graph and autopost already make images through `OpenaiService.generateImage` |
| `0c9d39400` | `runInConcurrent` already rethrows `ApplicationFailure` |
| `61cf1ddad` | `refreshTokens` already goes on past a channel whose refresh fails |
| `1b4e7e501` | `EmailExtras.headers` already carries List-Unsubscribe to Resend and Nodemailer; its SES mapping came with `4d13c6a2a` (#427) |
| `3506e9194` `d36b23c95` | Handled in the redesigned day view |
| `a44769621` | `sendCancellationConfirmation` already emails the customer |
| `004925743` | The `endsNow` branch already words a cancellation that takes effect at once |
| `2de8d408e` | Our set-to-cancel email already has the exact end date, and ours is broader |
| `8f4726d54` | `cancel_at` is already compared by time |
| `6c283195d` | Instagram carousels already take up to 20 items |
| `38cbaeb44` | Instagram already retries `media_publish` while the media is not ready |
| `a8b03f2df` | `finish.trial.tsx` already says the button charges now |
| `aa3954ee8` | `f92427a14` already refuses only post ids of another organization (`countPostsOfOtherOrganizations`), so the editor's new ids go through |
| `a4b92f2a0` | `5b2136dfe` already stores generator images before they enter the graph state |
| `1bf6d7665` | Puts back the TikTok Business scope list `2a86ee059` deleted. That deletion was left out when `2a86ee059` was taken (#437), so the list never left |
| `82121e28c` | Deleted channels already return nothing on every analytics path before a refresh, and Facebook already skips the stored-expiry refresh (`tokenNeverExpires`, since v3.6.121). Instagram kept its expiry at the time, because its user token, which expires after 60 days, was what audio search and the blocked-publish check used. Since #482 its reads try the Page token first and it has `tokenNeverExpires` too; only audio search still needs the user token (see "Ours after the December sync") |
| `f01b86359` (December, GHSA-wwhf-37f4-qvmv) | Tag edits have been scoped to the organization since `9c5ea9aee` |
| `816216a9f` `21fb75d34` (GHSA-p4x5-q7x2-fwgv) | Login and register errors already go out as plain text (`0045c940c`), and both sign-in DTOs already check the provider against the enum |
| `088145811` (GHSA-p9hv-vqgm-29jj) | Credits v2 checks the balance and writes the charge under one advisory lock |
| `1b73cfad3` | Stripe's API version has been pinned to `2026-02-25.clover` since `02ceff2f7` |
| `241cecdad` | The billing history icon is already shown only on the paywall, for admins with a billing customer |
| `8f1fcfb66` | Our rail item already truncates a long label |
| `e28bac568` | `saveProviderPage` already refuses another provider's page with a 400, before any write (#419) |
| `3b5c87b54` | `Window.fbq` is declared globally here instead of ignored |
| `885053277` | Both LinkedIn providers already send `LinkedIn-Version: 202610` on every `/rest` call (`91bd55315`); upstream moved from 202601 to 202611. A bump can wait until LinkedIn retires 202610 |
| `23f9c85fb` | Role changes already exist (`PATCH /settings/team/:id`, `changeTeamRole`, ownership transfer); its rules and the email to the member were taken with "Back to upstream's behaviour: API, MCP and teams" |
| `e00e53770` | Every post create path already resolves its channels with `getIntegrationByIdNotDeleted` |
| `80d527b48` | AM/PM in the post date picker's time input: `c2821f13d` (#339) already sets that input to 12 or 24 hours from the date metric, on our date-format hook (`use12Hour`) |

Also left out of commits that were otherwise taken: `chatgpt-app-submission.json`
(`61cc2d47`, `50b171e6`, `88332766`), upstream's ChatGPT app-directory listing
for their hosted service.

In November, the same: `optionalOnSelfHosted` and the
`chatgpt-app-submission.json` hunks of `df1eac308`, `4823080b4` and
`12911db24` (its `postAnalyticsTool` came later, see "Back to upstream's
behaviour: API, MCP and teams"); the `main.ts` keep-alive and `headersTimeout`
hunk of `08ab8196c` (upstream's AWS load balancer); the drop of
`Post_releaseURL_idx` in `9b3f11b05` (`getPublishedByReleaseUrl` reads it);
the neutral analytics empty-state text of `85e941eba`; the discount-modal
strings of `337cff8b2`; the onboarding modal and launches menu hunks of
`fe82ea298`; and, of `bc0bd2df2`, the removal of `@tailwindcss/postcss` (the
frontend's PostCSS config uses it), of the `fast-xml-parser` override and of
`@typescript-eslint/parser`.

In the third December sync, the same: of `fa8c47c88`, its loop that
creates a container again and its `igPublishedFailedMediaCreate` probe,
both already here (`retry` on creation, the read in `igMediaPublish`); of
`388ba9031`, the whole error object, the handle and the logged-in account's
id in the reconnect line.

In the second December sync, the same: the `photo_stories` half of
`e97d5c2e6` (held above); the LinkedIn half of `b84d72c3a`, comments and
the Page auto-plug comment sent as plain text, which our
`linkedinCommentMessage` already did; and the Instagram 190/460 wording of
`bfad81eb8`, because ours already names the password change or security
check and asks for a reconnect.

In December: Reddit's parts of `a82b172da` and its `analyticsDays()`; of `7c96f7813`,
`GET /analytics/:integration/posts`, `getChannelPostsAnalytics` and the UI
files (redrawn in our design), and the
UI hunks of `4d513f10f`; of `b643351d7`, its UI files and rail item, and the
Sentry change of `67a464935`; of `aaf9f4f44`, everything but the Slider (#448)
and the DTO's `activated` (#451); of `c86a5ecd5`, the `multiAdd` flag, the
row copies and the per-page partial failure (ours saves every page or none),
with the same parts of `1da137687` and `1d2c42e77`; of `6e0a37db9`, `canSeeApiKey` (our debug
API answers only for the calling organization), the agent-chat escape and
the PoliciesGuard prefix (neither problem exists here), the
`/third-party/function` tightening, the `sessionsValidAfter` column and the
docs-site frame exception; of `0600c4385`, publishing only from public
repositories and their image name; of `52ccf484e`, its date-picker icon,
customer selector arrow and `SearchIcon`; of `8cd3af502`, the
`LINKEDIN_API_VERSION` constant (ours stays 202610); of `88de107f3`, the
postiz.com review page, the `STRIPE_PUBLISHABLE_KEY` switch, the HTML appended
to the digest, its `digest.email.workflow.v2.ts` and its `isGeneralServerSide()`
page title; of `cb3a48478` and `8cd3af502`, their postiz.com and postiz.co
comments; and the deletion of `public/f.js` in `d4e8e4d6f`, done here in July
(`b94c08160`).

**Media is a permanent divergence (2026-09-18).** This fork has no Transloadit:
no `transloadit` / `@uppy/transloadit` package, no `TRANSLOADIT_*` env, no
`transloadit` strategy in `uppy.upload.ts`, no `POST /media/save-media`, and
the Image Text Slides generator assembles its video with the ffmpeg on the
image (`libraries/nestjs-libraries/src/media/ffmpeg.service.ts`). Upstream kept
Transloadit and on 2026-09-16 (`e2d5b9c5`, `914b29f0`, `b3cace23`, `118d89c0`)
added a paid RunPod service that normalizes uploaded video. We take the shape
of that work (`processMediaWorkflow({ mediaId })`, `media_<id>` workflow ids,
`Media.status` / `processingError`, `GET /media/:id/status`, the Uppy
`WaitForMediaProcessing` plugin, the repository method names) but run ffmpeg in
our own container on a `media` task queue. So: skip any upstream commit that
touches the Transloadit assembly in `images.slides.ts`, `media.processor.interface.ts`,
`runpod*`, `createProcessor`, `RUNPOD_*` env or the uploader image; map a change
to their `checkProcessing` onto `normalizeMedia`; and take their `Media` status
and route changes only where the names already match ours. In November 2026
upstream also moved the Image Text Slides render onto RunPod and dropped
Transloadit (`47f3b3ae8`); ours stays on ffmpeg.

**The container's PID 1 is ours (2026-12-09).** `Dockerfile.dev` runs
`var/docker/entrypoint.sh`, not upstream's `sh -c "nginx && pnpm run pm2"`,
which ignores SIGTERM; each app's `pm2` script carries `--kill-timeout 30000`;
and the orchestrator's `main.ts` drains its Temporal workers itself instead of
calling `enableShutdownHooks()`. Map an upstream change to the start command,
the root `pm2-run` script or those `pm2` scripts onto the entrypoint rather
than taking it as it is. It pairs with postqueen-deploy's
`stop_grace_period: 60s`.

**Medium is gone from this fork (2026-09-19).** Medium's API is archived and it
issues no new integration tokens, so the channel was removed whole:
`medium.provider.ts`, `medium.settings.dto.ts`, the composer's `medium/` folder,
its guide, icons and i18n keys. Upstream still has it, so a commit of theirs
that touches any of those files is a modify/delete conflict: drop it, do not
restore the provider.

**Reddit is gone from this fork (2026-10-27).** Reddit takes no new API access
requests after 2026-10-31 and closes its public API in March 2027, and the
hosted service never had its keys, so the channel was removed whole:
`reddit.provider.ts`, `reddit.dto.ts`, the composer's `reddit/` folder, its
guide, icon and i18n keys, and the `REDDIT_*` variables. Upstream still has it,
so a commit of theirs that touches those files is a modify/delete conflict:
drop it, do not restore the provider. Their edits to the shared files
(`integration.manager.ts`, `all.providers.settings.ts`, `show.all.providers.tsx`,
`sort.integrations.ts`, `channel-picture.ts`, `notification.look.ts`, the locale
files, `.env.example`, `docker-compose.yaml`) are taken without its lines. Its
identifier stays in `RETIRED_PROVIDERS` (`integration.manager.ts`), so channels
a self-hosted database still has are removed at boot with their posts. Lemmy and Farcaster
keep the `subreddit` settings field and the `subreddits` tool: those names are
stored post settings and public API, not the channel.

**Clipping is taken without its processor (2026-09-19; `fc14ff16` and
`dac36eda` on 2026-09-22).** `9aad99cd`, `f5d83b19` and `c7405ff9` (YouTube video to captioned vertical
clips in the media library and as draft posts) were skipped by the second
sync and then taken on the owner's word, each with its upstream hash and an
"Adapted for this fork" paragraph. Upstream runs the jobs on RunPod
(`postiz-uploader`: Oxylabs fetches from YouTube, a GPU renders) and polls
them from the workflow. The owner has not yet chosen between that and yt-dlp +
ffmpeg in our own container, so what landed is everything that does not
depend on the choice:

- `Clipping` / `ClippingClip` (migration `20260919120000_clipping`, two new
  tables, nothing altered), the `clipping_minutes` credit type metered by
  `creditWindow`, `chargeCredits` / `refundCredits`, `/clipping` and
  `/clipping-widget/status`, `POST` / `GET /public/v1/clipping`, the three
  MCP tools under upstream's names, the
  `ui://postqueen/clipping` widget, and the plan-card line.
- The processor sits behind `IClippingProcessor` (`upload/clipping.processor.interface.ts`):
  `ingest` and `clip` each run one job of upstream's schema/v1 contract to
  its end, reporting progress for the heartbeat. `UploadFactory.createClippingProcessor()`
  picks it by `CLIPPING_PROCESSOR`; the only implementation today,
  `UnconfiguredClippingProcessor`, fails with "Clipping is not configured".
  `isClippingEnabled()` (`helpers/utils/clipping.enabled.ts`) is false until
  its `clippingProcessors` list names an implemented processor, and also
  needs cloudflare storage, `OPENAI_API_KEY` and `DEEPGRAM_API_KEY`. While
  it is false the tools and the widget are not registered, `POST /clipping`
  answers 503 and the plan cards leave the minutes out.
- `clipping.workflow.ts` is ours, not upstream's. It calls `analyseClipping`,
  `fetchClip` and `renderClip` on a new `clipping` task queue
  (`CLIPPING_CONCURRENCY`, default 1), each handing one job to the processor
  and heartbeating until it ends, the way `normalizeMedia` runs on `media`.
  Whichever processor is chosen, the workflow does not change. Running a
  job inside one activity means an analysis can be retried after it
  charged, so each attempt gives its own charge back first (a fix of ours
  after the picks); upstream's poll never ran past its charge.
- Plan minutes are `CLIPPING_MINUTES_PROPOSAL` in `pricing.ts`, upstream's
  60 / 120 / 300 / 600 put on Creator / Growth / Pro / Ultimate. They are a
  proposal until the owner sets them.

Left for the processor: one class implementing `IClippingProcessor`, its
case in `createClippingProcessor`, its name in `clippingProcessors`, its
env in `.env.example`, and for the self-hosted option yt-dlp on the image.
Upstream's worker cannot simply be reused: `gitroomhq/postiz-uploader` is
public but carries no licence.

Two things to settle before a processor switches it on, both found by the
review of the port and harmless while it is off:

- `STALE_HOURS` in `clipping.service.ts` is 4, while one clipping can run
  three activities of up to 3 h each on a queue of concurrency 1. A reaped
  clipping is refunded and dropped from the running count but its workflow
  is not cancelled, so it can still complete for free and let `MAX_RUNNING`
  be exceeded. Make the window longer than the worst case, or cancel the
  workflow when the reaper fires.
- The in-app agent would get `clippingStatusTool`, which polls for up to
  25 s; the MCP hosts are what it was written for.

For later syncs: upstream changes to their clipping workflow, to
`submit*` / `check*` in `clipping.service.ts`, to `runpod.media.processor.ts`
or to `RUNPOD_*` env are mapped, not picked. `submitClippingAnalyse` and
`checkClippingAnalyse` are our `analyse`, `submitClipFetch` / `checkClipFetch`
our `fetchClip`, `submitClipRender` / `checkClipRender` our `renderClip`.
Changes to the repository, the tools, the widget and the rest of the service
apply as they are, with `@prisma/client` rewritten and `postiz` in the widget
URI kept as `postqueen`.

Move the watermark every time a sync PR merges. It is the only cheap way to
answer "are we current?" — see the trap below.

## Next time

**`main` records upstream as merged.** Until 2026-09-22 nothing in `main`'s
history said upstream's commits had been dealt with, so GitHub counted every
one of them as "behind" forever, and `main..upstream/main` listed commits
taken months ago under their cherry-picked hashes. After the third sync,
upstream's `5ff9e0b2` was merged into `main` with `git merge -s ours`: a merge
commit whose tree is `main`'s own, unchanged, whose second parent says "all of
this is handled". From that point on `main..upstream/main` is the true list of
what upstream wrote since, and GitHub's count agrees with it.

So a sync is now:

```bash
git fetch upstream
git log --reverse --no-merges --format='%ad %h %s' --date=short main..upstream/main
```

1. Take, adapt or skip each commit as the rules above say, on branches off
   `main`, in date order, and record the decisions below.
2. When those have merged, write down the last upstream commit they cover
   (a hash, never `upstream/main`, which may have moved while you worked),
   and merge exactly that into a branch off `main` with
   `git merge -s ours <hash>`, in its own PR. Check that the merge changes no
   file (`git diff main HEAD` is empty).
3. Merge that PR with a **merge commit**. A squash or a rebase merge drops the
   second parent, and with it the whole point.

The `-s ours` merge only states that the commits were handled; the table of
skipped commits is still where the reasons live. A commit skipped for a
reason (a security hole, their hosted service, their branding) stays skipped
even though git now calls it merged.

Confirm a specific commit by its hash in our messages, since cherry-picks
carry it:

```bash
git log origin/main ^upstream/main --format='%B' | grep <upstream-hash>
```

Leave out `^upstream/main` and every upstream commit up to the watermark
matches: since the `-s ours` merges, upstream's own commits are in `main`'s
history, and `%H` prints their hashes. Counted that way, the November check
read 140 of 140 present; limited to our own commits it read the true 99.

`git cherry` and subject matching still do not work for that, because this
fork renames and adapts what it takes. Six of the eight commits that "did not
match" on 2026-08-09 were present, one under a different filename and the
rest reworded.

Do this monthly. Forty-two commits took a day; four hundred would not be four
hundred times easier.

## Dependency versions

No longer in step with upstream, on purpose. At the August 2026 sync our
`package.json` differed from theirs on 7 of 268 shared packages, all of them
the ESLint 9 upgrade, and this section argued for keeping it that way. #59
(September 2026) moved every dependency that could go to latest instead,
Prisma 7 included. Against `upstream/main` at `36d5fc7b` (2026-09-03) we differ
on **185 of 232 shared packages**; `@prisma/client` is 7.9.1 here and 6.5.0
there.

The cost is paid at cherry-pick time:

- Upstream commits import `@prisma/client`; rewrite each one to the generated
  client, as the checklist above says. CI catches a missed one; local `tsc`
  may not.
- A picked commit that touches `package.json` or the lockfile conflicts more
  often. Keep our version unless theirs is newer, then regenerate the lockfile
  with `pnpm install`.
- `nestjs-temporal-core` comes from `vendor/`, not npm. Upstream uses the
  same package from the registry (`^3.2.0` at `44df988cb`, 2026-11-24, older
  than our 3.4.0). Never take their `package.json` line for it. When a bump
  is wanted, put that version's registry tarball in `vendor/`, check its
  sha512 against the registry's `dist.integrity`, read what changed, and
  point our `file:` spec at it, as `vendor/README.md` says.

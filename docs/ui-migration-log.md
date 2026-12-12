# UI redesign notes

PostQueen’s frontend visual redesign uses a local handoff under
`design/handoff/` (gitignored — unreleased design material). If that folder is
missing from your checkout, ask the maintainers rather than guessing.

**How it looks** comes from the design. **How it works** (routing, APIs,
validation, feature gates, i18n) comes from this repository.

## Prove a restyle broke nothing

```bash
scripts/ui-migration-check.sh
```

Six checks, all against `docs/ui-migration-baseline/`:

| check | what it holds |
|---|---|
| `types` | both apps compile |
| `api` | the set of backend endpoints the frontend calls |
| `i18n` | the translation key set — none dropped, none invented |
| `routes` | the page list |
| `gates` | feature-gate call sites, counted (a gate falling from two to one is the half-removal this catches) |
| `loops` | indefinite animations with no way to switch off for `prefers-reduced-motion` — **empty by design**, any entry is a regression |

It runs in CI on every push (`.github/workflows/build.yml`), before the build. If a
change is *meant* to move a list, run `--update`, **commit the baseline**, and say
why here and in the PR. A baseline file that is absent rather than different fails
the check: an uncommitted one would reseed itself on every CI run and guard nothing.

**Plan cards match the pricing page.** Social accounts come first, then Unlimited posts with the quieter line “X posts use credits”, team (or an X for none), clipping minutes with Soon, webhooks, MCP, AI Copilot in the app, and the design editor. The old card lines are no longer called. i18n +12 −7 (`plan_ai_copilot_in_app`, `plan_design_editor`, `plan_mcp_agent`, `plan_n_clipping_short`, `plan_n_social_accounts`, `plan_n_webhooks`, `plan_no_team_members`, `plan_one_social_account`, `plan_unlimited_posts_line`, `plan_unlimited_social_accounts`, `plan_unlimited_webhooks`, `soon`; unused `billing_unlimited`, `plan_ai_autocomplete`, `plan_ai_copilots`, `plan_n_clipping_minutes`, `plan_one_channel`, `plan_picture_editor`, `plan_unlimited_posts`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Auth login/register fields.** Email and password sit closer together. Placeholders are examples (`name@example.com`, `••••••••`) rather than repeating the label (`email_address` dropped). Password fields have a show/hide toggle. Forgot password sits on the Password label row (not under Sign in). Same email example on forgot / activate / OTP. The Sign In / Create account tabs under the title are gone; login puts Create a new account next to the logo, register puts Sign In, and both sit in the same 452px column as the form and © footer. Desktop auth is a 50/50 split. Headings are Welcome back / Create your account at 28px/600 with a 16px muted subtitle 4px under the title. The register submit is Sign up (`sign_up_1`; unused `create_account`). Sign in / Sign up stay muted until the required fields are filled. Auth showcase dropped the body line under the title (`auth_showcase_body`) and shows a square still of the calendar (`/auth/calendar.svg` remains to restore). Hosted PostQueen (billing on) falls back to `https://postqueen.ai` for Terms / Privacy so signup still shows the agreement line when `LEGAL_URL` is unset. i18n +5 −4 (`email_placeholder`, `password_placeholder`, `create_a_new_account`, `welcome_back`, `create_your_account`, `sign_up_1`; unused `auth_mode`, `create_account_tab`, `create_account`, `auth_showcase_body`, plus the earlier `email_address`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Organization name in Global Settings.** The field is labeled Organization name (not Workspace name) and matches Account: display text plus a pencil, Save only after edit. i18n +3 −3 (`organization_name`, `organization_name_description`, `organization_name_length`; unused `workspace_name`, `workspace_name_description`, `workspace_name_length`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Create Post Copilot-first rail.** Dropped the editor “Draft with your AI” banner
(Claude / ChatGPT / OpenClaw / Hermes chips). Create Post opens the right rail on
AI Copilot (Connections already lives there). The first time the post has text or
media — typed, attached, or filled by Copilot — it reveals Post Preview once; after
that the user can switch freely. Each new Create Post starts on Copilot again.
i18n −6 (`let_ai_write_this_post`, `let_ai_write_this_post_sub`, `claude`,
`chatgpt`, `openclaw`, `hermes`). `scripts/ui-migration-check.sh --update` wrote
`i18n.txt`.

**Account settings layout.** Name is display text plus a pencil (Save only after edit). Email and password stay collapsed behind Change. Delete Account is a danger card with a button first; email/password and an irreversible warning appear after click, then the existing confirm dialog. i18n +1 (`delete_account_warning`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Header founding chip.** Founding member stayed on the rail (heart row) and
dropped from the header so it is not printed twice. Gates `billingEnabled`
57 → 55, `user.isLifetime` 25 → 24. `scripts/ui-migration-check.sh --update`
wrote `gates.txt`.

**Create Post AI Copilot trial lock.** Agents already covers Copilot with `TrialLockCard variant="overlay"` until the trial ends (or founding fee is paid). The Create Post AI Copilot rail now uses the same overlay, copy, perks, and glowing End-trial button (`isTrailing` / `lifetimePaymentPending`). Overlay scrolls if the composer rail is shorter than the Agents column. Gates `isTrailing` 19 → 21, `trialLocked` 6 → 8. `scripts/ui-migration-check.sh --update` wrote `gates.txt`.

**Generate AI Image prompt helper.** Dropped the unused “What should appear in the image?” line under Prompt; the Prompt label and textarea placeholder stay. i18n −1 (`ai_image_prompt_help`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**AI Copilot draft card.** `/agents` still has no Create Post Preview rail. When Copilot is ready to post, `manualPosting` now paints a chat card (text, thumbs, channel, date) with Schedule / Open composer instead of auto-opening the composer. Same commit: Create Post field chrome (Re-posters, cover thumbs, First Comment, tags, Copilot Send). i18n +5 −1 (`open_composer`, `opening_composer`, `copilot_will_schedule`, `quick_edits`, `send`; unused `editor` dropped). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Composer settings fields.** Empty settings inputs used `--tableHeader` on `--inner` (a smudge, no placeholder). Fields now have a 20% text ring and `--muted` placeholders; short labels fill in when no example is passed. Community is a short label plus a URL placeholder. Thread finisher is a real textarea (not a faded post editor) and only shows when the toggle is on. i18n +4 (`write_your_post`, `add_a_thread_finisher`, `thread_finisher_placeholder`, `label_community`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Composer lock overlay, empty comments, and settings marks.** Clicking a channel to customize no longer auto-forks — the lock overlay + Edit content is back. Empty follow-up comments are dropped from preview and publish; the 0/N counter stays idle (not green). AI Image sits next to AI Video (`tier.ai`); hosted skips the self-host setup hint (`billingEnabled` 55 → 57). Tags / Repeat / Notify live in the footer; Next available sits left of Save as draft. Made with AI is ✨, Paid partnership is 🤝. Light Post Preview no longer wraps the platform card in a second white glass. `scripts/ui-migration-check.sh --update` wrote `gates.txt`.

**Create Post chrome: tabbed rail, AI Copilot mark.** Empty footer puts Add New Tag left and Next available / Save as draft / Select channels (disabled until a channel) on the right. After a channel: Repeat Post Every in the footer (full label); Tags / Notify in the header. Desktop default is write + one right rail with Post Preview | AI Copilot tabs (only one shows). Full screen is write | Post Preview | AI Copilot. The rail, nav, and empty chat use the same stroked sparkle as the AI Copilot page — not “AI assistant” and not a filled stand-in star. Maximize keeps the `p-[32px]` inset. First Comment stays behind a pink Add comment; extra comments reuse the posts array. Settings use FormSection + FormIcon and paint the real send defaults on first paint. Header bell path was a broken cubic (clapper-only); it is a Lucide bell again. Posts list All is mixed (including Posted) and newest-first; only Scheduled stays upcoming-only. i18n −1 (`your_assistant` unused; product name is existing `ai_copilot`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Composer first comment: optional copy and TikTok.** Empty comments no longer reuse the post-body error (“Your post should have at least one character or one image”). The counter still uses `InformationComponent` (0/2000 + per-channel popover) with `requireContent={false}` and comment copy (`your_comment_should_have_at_least_one_character_or_one_image`). Add comment follows `postComment !== POST` (comment-capable networks), not `comments: false`, so customizing TikTok still shows the trigger; extra thread slots stay gated on `comments`. i18n +1. `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Connect marketplace: Gemini CLI is an agent, Any MCP is Featured.** Gemini CLI is a terminal coding agent, not an editor — it sits with Claude Code / Codex under Agents. Any MCP client is the generic catch-all, so it is a Featured card (not a leftover under Editors). Editors is VS Code, Windsurf and Zed. i18n 0.

**Connect marketplace original marks.** Grok Bot no longer shares an invented 5-point star with Grok. Grok / Grok Build use the official Grok flame, Grok Bot uses xAI's head-and-eyes logomark, Muse uses the official stroked M on Muse blue (`#0033FF`), Codex uses the official white tile with blue–lavender glyph (`#B1A7FF` / `#7A9DFF` / `#3941FF`). i18n 0.

**Analytics reconnect copy.** A disconnected channel on Analytics used to toast “Please refresh the integration from the calendar”. Channels moved off the calendar; the toast now says reconnect from Channels and opens `/channels?focus=`. i18n +1 (`please_reconnect_from_channels`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Calendar thumbs stay at rest size.** Hover no longer scales the week/month/day media thumb (~2×). Duplicate / Preview / Delete on the card is enough. i18n 0.

**Composer AI chips.** The AI assistant rail has Rephrase / Shorten / Expand / More Casual / More Formal. Each chip sends a Copilot command; the model updates the post with `setPosts`. i18n +5 (`rephrase`, `shorten`, `expand`, `more_casual`, `more_formal`).

**Composer settings are labeled Settings.** The stacked channel cards under the editor had no visible heading (only an aria-label), so they read as another channel list. They now sit under the same uppercase `Settings` label as First Comment. i18n 0.

**Posting days shows the count.** Weekday bars now print the post count above each column and use the same hover tooltip as the analytics sparks (`Mon` / `4 Posts`). i18n 0.

**Post statistics Replies spark.** Threads/X Replies used the live lifetime point (one dot) because snapshot overlay only knew `Comments`. Replies now reads the comments snapshots. Statistics sparks are daily growth in the 7d/30d/90d window (same bump-then-zero shape as channel Daily Views); the card number is the period sum, not a lifetime plateau. i18n 0.

**Composer AI assistant is a chatbox.** Unconfigured Create Post AI no longer centers an empty Connections page. Same Copilot chrome as Agents: empty hero, Rephrase chips, input bar. CopilotKit still does not mount without OpenAI. i18n 0.

**Composer empty footer stays readable.** Empty Create Post hid Tags and Repeat (and the Post Now chevron) so Next available / Save as draft / Select channels fit. Desktop empty shell is 960px, not 720px. Tags / Repeat / Post Now return after a channel is picked. i18n 0.

**Composer Preview | AI assistant rail.** Create Post opens as a compact channel picker (`Select a channel to create a post.`). After a channel is picked the right rail is Post Preview. Desktop docks AI assistant under the editor (Tags / Repeat / Notify sit in the Create Post header). Phone/tablet keep Post Preview | AI assistant tabs in that rail. CopilotChat rewrites via `setPosts` and generate/attach via `/media/generate-image-with-prompt`. Phone Write still has the AI chip — it switches to the Preview pane on the assistant tab. Desktop empty card is 960px (shell `data-pq-composer-empty`) and keeps a Close on the left. i18n +1 (`select_a_channel_to_create_a_post`).

**Composer preview names the platform and keeps TikTok/Facebook in scale.** The right rail is 440px (was 580). Each preview card has a TikTok / Facebook / Instagram label plus the account. TikTok’s 9:16 phone is taller; Facebook text-on-color presets are capped so they don’t dwarf the phone mock. i18n 0.

**Composer first comment is a labeled field with a real toolbar.** First Comment is a textarea (not a one-line input). Media, Signature, Bold, Emoji and Delay stay visible as named chips — Delay reads “Delay comment · 5m”, not a lone clock. Bold uses the existing unicode map (comments are still not a second TipTap box). i18n 0.

**Composer customize shows the post text first.** Clicking a channel to customize opens that channel's editor (forks from global if needed) and portals settings into `#composer-quick-settings` *below* the write box. Global stacks every channel as one hairline group (`gap-[1px]` over `bg-pqLine`) under the editor, not 16px-spaced islands. One `useForm` per channel — the portal target changes, the form does not, so values stay in sync when you go back to Global. Instagram `post_type` gained `reel` (DTO + validity: a reel is one video; publishing still uses the existing REELS media type). i18n 0.

**Composer settings: segmented Post Type, larger channel header.** Short 2–3 option settings (Post / Story, Post / Reel, Post / Article, YouTube Public/Private, etc.) are `FormChoice` radio tracks instead of native `<select>`. Long catalogs (Facebook backgrounds, TikTok upload vs direct-post copy) stay dropdowns. Settings cards got a 36px ChannelAvatar header so the platform badge no longer sits on top of a 22px face. i18n −1 (`select_post_type` — the empty “Select Post Type…” placeholder goes away when the control always has a value). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Composer Repeat menu: Every + Clear.** Interval rows now read Every Day / Every Two Days / … so they match the trigger (“Repeat Post Every…”). Cancel is gone — it sat in the same list as the intervals and looked like another schedule. Clear is a separated, muted last row and only appears after a repeat is already set. Selected trigger is the interval itself (Every Day), not “Repeat Post Every Every Day”. i18n +1 (`every`); dropped `repeat_post_every_label` (unused once the trigger is the interval) and `add_to_calendar` (Schedule rename). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Composer settings, overlay chips, Add comment, footer, Instagram empty.** Leftover #147 chrome on the live Create Post: per-network settings sit under the compose box (accordion gone, editor stays visible); 120px thumbs get ALT/edit/remove overlays (tokens, no Instagram-specific hint in generic media); Add comment sits in the editor toolbar and stays visible with First Comment (`bg-pqInner`); When shows the slot time and the duplicate Post Now chevron is gone; Instagram empty preview is a 4:5 frame, not `/no-video-youtube.png`. Gates `tier.ai` 7 → 8 (pencil on a photo uses the same Design Media gate). `scripts/ui-migration-check.sh --update` wrote `gates.txt`.

**Composer When / Notify / First comment / Threads preview.** Port of the leftover #147 studio pieces onto the live Create Post (#156) without replacing that composer. Footer DatePicker becomes Next available / Post Now / Set date; Quiet skips the success notice (`pq_notify` on settings JSON; activity skip, workflows untouched); first comment is a field on the first editor for comment-capable networks; Threads preview uses ChannelAvatar. `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.



**Analytics All channels layout, tooltip, and post actions.** Live All channels was cramped by the 38/62 Mix+Top 5 split (fifth card wrapped) and a numeric All-row badge. Top 5 is now a full-width row of equal cards with horizontal snap-scroll below ~1100px. By channel, Posting days, and Engagement mix sit in an equal trio (xl 3 / md 2+1 / phone stack). ChannelMix caps at top 6 + Other (`plus_n_channels`) and hides 0 impressions. Engagement mix shows when any reactions or comments are known (Facebook unknown comments no longer hide the widget). All channels rail and phone sheet use a 4-icon mosaic + `n_channels`. Chart tooltips sit above the hovered point; spark labels stay one day. Table, Top 5, and phone rows reuse calendar Preview / Duplicate / Delete plus enlarge and go to post. i18n +4 (`post_actions`, `enlarge_image`, `go_to_post`, `plus_n_channels`); `all_channels_hint` unused. `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**Paid founding Billing is one surface.** `/billing` and `/billing/lifetime` were leftover pages (Plans + FAQ vs a deal hero with no FAQ). Paid founding members now share `FoundingPaidSurface` (heading, member-since, Stripe portal, FAQ). `/billing/lifetime` stays as the unpaid purchase page. Gates `isTrailing` 18 → 19, `user.isLifetime` 24 → 25 (one extra read on the shared paid stack). `scripts/ui-migration-check.sh --update` rewrote `gates.txt`.

**Account / Teams visual pass.** Settings pane titles used Tailwind `mobile:hidden` (1025px) while the back-arrow chrome keys off `useViewport().mobile` (760px), so 761–1025px Settings (Account, Teams, Global Settings) had no heading. Title now hides only with the JS phone chrome. Delete Account password placeholder no longer truncates at 420px (short field + helper). Teams Role/Actions columns are narrower so the header stays on-screen at 420. i18n swapped `current_password_or_oauth` for `delete_account_password_hint`. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

**Account load-failed copy.** Account settings now has an explicit retry state when `/user/identities` fails (`account_load_failed`). Intentional i18n +1. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

**Account settings, identities, and team roles.** Account is the first Account-group row (`?tab=account`): name, email change, password, connected OAuth, Delete Account (moved off Global Settings). Workspace name is SUPERADMIN-only on Global Settings. Teams gained a Role column, USER/ADMIN change, ownership transfer, and leave. Intentional inventory change: Account nav unhidden; new fetches (`/user/password`, `/user/email/*`, `/user/identities`, `/settings/organization`, `/settings/team/transfer`, `/settings/team/leave`, PATCH `/settings/team/:id`); i18n keys for those screens; dropped the unused `delete_your_account` / `request_account_deletion` / `detect_timezone` copy from the old hidden pane. `scripts/ui-migration-check.sh --update` rewrote `api.txt` and `i18n.txt`.

**Founding Billing still opens the Stripe portal.** PR 150 removed the code-claim cards, not the `/billing` portal row — but `/billing/lifetime` had no payment-method surface, founding copy only said “download the receipt”, and Settings → Plan & invoices hid the portal for lifetime. Founding members now get the same “Payment method & invoices” row (card, tax IDs, receipts) plus an empty recurring-invoice line. i18n −1 (`portal_row_sub_lifetime`). Gates `user.isLifetime` 22 → 24. `scripts/ui-migration-check.sh --update` rewrote `i18n.txt` and `gates.txt`.

**Lifetime code claim is gone.** Nobody will have codes; Ultimate is gifted by email or from the system. `/billing/lifetime` and Billing still sell founding ($99 once) and show founding-member status. Removed the EXTRA vs Pro comparison, code input, Claim, `POST /billing/lifetime`, and `LifetimeDto`. i18n −5 from `t()` (`claim`, `current_package`, `enter_your_code`, `lifetime_grants`, and `label_code` on that form — `label_code` stays in locales for the OTP email step). Gates `tier.current` 17 → 16, `user.isLifetime` 23 → 22 (the claim cards were the extra reads). `scripts/ui-migration-check.sh --update` rewrote `api.txt`, `i18n.txt`, and `gates.txt`. Route `/billing/lifetime` stays.

**MCP analytics + phone dashboard.** Agent/MCP gained `analyticsSummaryTool`, `analyticsPostsTool` and `analyticsPostTool` (16 registry tools + `ask_postqueen` = 17). `/analytics` on phone shows All channels immediately behind a channel sheet instead of a closed drawer. Performance per post stacks on phone and scrolls sideways on tablet. i18n +2 (`choose_channel`, `refreshing_analytics`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

**All-channels post analytics.** `/analytics` defaults to All channels when more than one reporting network is connected. Summary KPIs, Top 5 posts (thumbnail left) and a Performance per post table read `GET /analytics/summary` and `GET /analytics/posts`. Lifetime totals, honest dashes for Facebook comments / Pinterest reactions. i18n keys added for the new copy. `scripts/ui-migration-check.sh --update` wrote `api.txt` and `i18n.txt`.

**Getting started lives in the sidebar footer, not a Settings overlay.** A compact progress row above the org switcher opens a popover on desktop and a `MobileSheet` on touch: connect a channel, create a post, publish a post. Instant publish (calendar, MCP, n8n) also ticks the schedule step so nobody is asked to fake a queued post. The widget waits until the probes land so an account that already finished does not flash 0/3, then an all-set card can be dismissed per org. Help → Take a tour hides once the checklist is complete, not merely after a published post. i18n +10 (`getting_started`, `youre_all_set`, `getting_started_channel`, `getting_started_schedule`, `getting_started_publish`, `getting_started_channel_hint`, `getting_started_schedule_hint`, `getting_started_publish_hint`, `getting_started_done`, `got_it`). Reused `add_channel`, `create_new_post`, `take_a_tour`.

**Notification panel: contrast, Reconnect, and typed CTAs.** Dark-theme Mark all read used `--brand` (#7c3aed) on `--inner` (~3.3:1). It now uses `--focused`. Refresh-token errors stored `$FRONTEND_URL/launches` and the row said "Open link" as if the channel were a published post. New copy is reconnect-toned, the CTA is Reconnect, and it lands on `/channels?channel=&focus=` so that channel is selected. Existing rows with the old blob are rewritten in the panel. Error/warning rows get a left-side icon distinct from the publish-success check. i18n +3 (`open_channel`, `open_calendar`, `no_notifications_hint`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

**Calendar Posts rail opens on a tab that actually has rows.** The welcome probe read `total` on a minified `/posts/list` body (`t`), so every tab looked empty and the rail stayed on Scheduled. It now expands that payload and picks scheduled → drafts → posted → scheduled, and holds the list fetch until that pick lands so the rail does not flash empty. i18n 0.

**Deleting a post left the row on screen until a full reload.** Toast said it was gone because DELETE succeeded, but the list/calendar SWR hooks only bound-mutated the fetch that is currently keyed — the other view is `null` and `keepPreviousData` kept the row. Delete now drops the group from every `/posts-` cache immediately, then revalidates. i18n 0.

**Composer Copilot is the footer AI control on every viewport.** Merging `main` into the phone/tablet native PR replaced the desktop-only floating Copilot chip with `ComposeAiAssistant` in the composer footer. Phone and tablet keep Edit/Preview tabs and the stacked footer. i18n 0.

**Touch viewport no longer re-renders the app on every resize pixel.** `useViewport()` is on calendar cards, chrome, composer, Settings. Listening to `resize` rebuilt that tree while a window was dragged. It now uses `matchMedia` and only updates when phone/tablet/desktop actually changes. Post HTML5 drag keys off `touch` (not a stale `innerWidth`). The composer’s Copilot chip loads only on desktop. i18n 0.

**Clipped Settings/Connect cards and composer footer on phone and tablet.** The overlay sat at z-90 under the header/rail and used 20px padding below 1180px, so search and nav were cut off and Create Post painted on the card. Phone composer’s “Check the circles above…” CTA wrapped over Repeat/Date. Overlay is now z-220 and edge-to-edge on `touch`; tablet cards fill the scrim; the footer stacks date above the actions and reuses `select_channels`. i18n 0.

**Phone native UX (viewport, sheets, Settings stack, calendar agenda, composer tabs).** The redesign already had a 760px drawer, but Settings capped nav at 132px, week/month stayed 7-column grids, and the composer stacked a 340px preview on the editor. Phone now uses `viewport-fit: cover` + safe-area utilities, a shared `MobileSheet`, edge-to-edge modals, an iOS-style Settings/Connect push stack, week-as-day-chips + agenda, month as a compact date picker, Edit/Preview composer tabs, and 44px taps. i18n 0 — reused existing keys (`back`, `close`, `edit`, `preview`, `move`, `posts`, `date`).

**Stripe finalize pass: what turning tax on broke, and what the webhook hardening
got wrong.** A review of the pass below found real defects *in that pass*. They are
listed here because the mistakes are more instructive than the fixes.

*Tax had to be shown.* Prices are `tax_behavior: 'exclusive'`, so with a registration
in place an EU customer's total went up while the order summary still listed only the
plan price — a `$49.00` line above a `$60.76` total with nothing in between. The code's
own comment beside the trial-credit line already argues the point: *"one number that
contradicts the price above it reads as a mistake."* `PriceBreakdown` now renders
`checkout.total.taxExclusive` **always, including at zero**, because `Tax $0.00` tells
an American customer the tax was considered and does not apply, whereas an absent line
next to a higher total reads as arithmetic gone wrong. Verified in a browser against a
live Custom Checkout session, reading the exact field the component renders: EE consumer
`Tax $11.76 / Due $60.76`, EU business with a VAT number `Tax $0.00 / Due $49.00`
(reverse charge), US `Tax $0.00 / Due $49.00`. Tax is zero until Checkout knows the
billing address — it cannot be computed without one — so the line comes alive as the
address element is filled.

*The founding charge collected no tax at all, on the path everyone takes.*
`captureFoundingLifetimeIfDue` and `applyLifetimeRetentionOffer` charged through a bare
`paymentIntents.create`, and **a PaymentIntent has no `automatic_tax`** — the parameter
does not exist on it. While the account held no registration this was invisible, since
everything computed to zero. With one, the same $49 product was taxed through Checkout
and untaxed here, decided only by `deferCharge = isTrailing || allowTrial` — and every
organization is created with both true, so essentially *every* founding purchase took
the untaxed path. Both now bill through an Invoice, which also gives the customer the
document that path never produced. Tested end to end: EE consumer pays $60.76 with an
invoice PDF, a retry on the same idempotency key produces no second invoice, an
unrelated pending invoice item is **not** swept in (`pending_invoice_items_behavior:
'exclude'`), and a VAT-registered business is zero-rated at $49.00.

That test caught a bug no type-check could: `invoices.create` without an explicit
`currency` inherits the **account** default, which is EUR here, and Stripe then rejects
a USD line item with *"You cannot combine currencies on a single invoice."* The old
PaymentIntent set currency per charge, so nothing had ever surfaced the mismatch.

*The webhook dedupe added below was wrong in three ways.*
- `claimStripeEvent` caught **every** error and returned "already processed", which the
  controller answered with 200. A momentary database problem therefore told Stripe the
  event was delivered and it was never retried — the precise failure the dedupe was
  written to prevent, now happening on the *first* delivery. Only `P2002` is caught now.
- Two handlers `return`ed a promise without `await`ing it, so their rejections landed
  outside the `try` and the claim was never released. Harmless before; with the dedupe
  it stranded the event permanently. The switch now sits in an awaited inner function.
- A claim that found an in-flight row answered 200, letting Stripe mark an event
  delivered while the first attempt could still fail. It now 409s, and the row carries
  `completedAt` so a claim can tell finished from in-progress and take over a crashed
  attempt once it goes stale. Seven behaviours verified against real Postgres, including
  that a non-`P2002` error propagates instead of masquerading as a duplicate.

*Revoking was keyed by customer, and excluded the wrong thing.* `hasEntitlingSubscription`
skipped the subscription that raised the event, which blinds it to that subscription's
**live** status — the one status worth reading. Stripe promises no ordering, so a
subscription that went `paused` then `active` can deliver `paused` last, and the
exclusion would revoke a customer who is active right now. The exclusion is gone; both
cases are answered by reading every subscription's current state. The terminal check
also moved above the metadata and card guards: it used to fire a $1 off-session
authorization against the card of the very customer being cut off, and a subscription
with unusable metadata could never be revoked at all.

*Two more revoke bugs.* `charge.dispute.created` also fires for retrieval requests and
fraud warnings, where no money has moved — those suspended a paying customer and told
them their bank had disputed a payment that was never disputed; `warning_*` statuses are
now ignored. And the full-refund test compared `amount_refunded` to `amount`, which is
wrong for a partially-captured charge; `charge.refunded` is Stripe's own flag. A refund
that does revoke now says so, instead of silently taking the plan away.

*100%-off codes granted nothing.* A fully discounted session completes as
`no_payment_required`, which the new `payment_status === 'paid'` guard silently dropped —
so a deliberate giveaway would have taken the customer to a success page and given them
nothing. It is grantable now and logged, because a promotion code only exists if someone
created it. Note Stripe scopes promotion codes to products, not to a session: a code
meant for subscriptions can still be typed into the founding checkout.

*Cancel-flow coupon bugs, found while auditing coupons end to end.*
`POST /billing/apply-discount` 500'd whenever `STRIPE_DISCOUNT_ID` named a coupon that
did not exist — and coupon ids are per-mode, so the id that works in test is absent in
live, making this a guaranteed break on the first real cancel. `checkDiscount` now
retrieves the coupon instead of merely checking the env var is non-empty. The endpoint
also discarded its own result, answering 200 with an empty body when it had applied
nothing; the dialog then told the customer *"50% discount applied successfully"* and
closed as `applied`, so they got neither the discount nor the cancellation. It returns
`{ ok }` now, like `apply-lifetime-retention` beside it. Both it and `check-discount`
gained the `!customer` guard `getActiveDiscount` always had — without it an org that
never reached checkout 500'd on the Billing screen. Separately,
`findAutoApplyPromotionCode` never expanded `promotion.coupon`, so the coupon-level
`autoapply` metadata and the `redeem_by` check were dead code. And the admin coupon
stamped `metadata.service: 'gitroom'` — the last such literal in the repo, breaking the
invariant documented on `SUBSCRIPTION_SERVICE_TAG` and hiding admin coupons from any
report filtered on it.

*The setup script certified the misconfiguration it exists to fix.* Its "already
registered" check compared only `country_options[cc].type`, so an EE registration on the
`standard` place-of-supply scheme — domestic sales only, the thing being corrected —
reported `SKIP — already active`. It compares the scheme now. Its webhook update also
sent `enabled_events` wholesale, silently unsubscribing anything else on that endpoint
while reporting it had "added" events; it unions instead.

*Still open, deliberately:* subscriptions created before the tax registration inherit
`automatic_tax` from their birth and will keep proration-invoicing untaxed, with no
repair path in code — those need fixing in Stripe one at a time. `getActiveDiscount`
reports only `percent_off`, so admin `amount_off` coupons never show on the Billing
banner. `prorate` and `getCouponInfo` now return tax-inclusive totals next to ex-VAT
prices from `pricing.ts`, so two different bases sit on the same screen. And
`charge.dispute.closed` is unhandled: winning a chargeback does not restore access.

**Stripe: made the account and the webhook actually safe to sell through.** Billing
correctness, no UI. `i18n`, `api`, `routes`, `gates` and `loops` are all unchanged —
no new endpoint, page, key or gate. One additive Prisma migration:
`20260809210000_stripe_event_dedupe`.

*Tax was calculating nothing.* `automatic_tax` has been on all along, but the account
held **zero tax registrations**, and Stripe will not charge tax where you are not
registered — so every invoice, everywhere, carried $0.00 tax. The seller's own VAT
number was also absent, which makes an EU B2B invoice invalid. Both are now set, and
the registration uses the `small_seller` place-of-supply scheme, not `standard`:
`standard` taxes only domestic sales, while under the EU's EUR 10 000/year threshold
the seller's own rate applies **across the EU**. Verified with the Tax Calculations
API on a $49 line: EE consumer 24%, DE consumer 24% (Estonian rate, the threshold
regime), DE business with a VAT number `reverse_charge` 0%, US `not_collecting` 0%.
**EU consumers now pay more than the listed price** — correct, and a visible change.

*Entitlement could outlive payment, three ways.*
- `updateSubscription` stopped re-granting on terminal statuses but never revoked, so
  with Stripe's dunning set to "mark unpaid" — which sends no
  `customer.subscription.deleted` — a customer kept a paid tier for free, permanently.
  It now revokes on `unpaid` / `paused` / `incomplete_expired`.
- `charge.dispute.created` and `charge.refunded` were not handled at all: a chargeback
  cost the payment, the bank's fee, and the plan stayed on.
- The lifetime grant fired on `checkout.session.completed` without checking
  `payment_status`. The session sets `allow_promotion_codes`, so a 100%-off code
  bought lifetime PRO for nothing.

Every one of those revokes is keyed by **customer**, which is the trap: a terminal
event for one subscription, or a refund of one old charge, would take the whole
account down. The concrete case is ordinary — a card fails at signup, the customer
retries on a working one, and ~23 hours later the abandoned attempt turns
`incomplete_expired`. `hasEntitlingSubscription` gates all three, so nothing is
revoked while Stripe still shows an active, trialing or past_due subscription. A
founding member has no Stripe subscription, so it correctly reports false for them.

*Webhooks were not idempotent.* Stripe redelivers on any non-2xx and may deliver twice
regardless; a redelivered `invoice.payment_succeeded` fired the purchase conversion
again (duplicated revenue in analytics and affiliate payouts) and a redelivered
`invoice.payment_failed` re-notified the customer. `StripeEvent` keys on Stripe's own
event id, so the insert **is** the check — proven under concurrency: of five
simultaneous claims exactly one wins. The row is released again if the handler throws,
so a genuine failure still gets Stripe's retry. The catch also logs now: it was
throwing `new HttpException(e, 500)`, which serialises an Error to `{}` and which Nest
does not log, so every webhook failure was a blank 500 with no record of the cause.

*Smaller, same pass.* The off-session founding charge keyed idempotency on the org
alone, so Stripe replayed a cached decline for 24 hours — a customer who fixed their
card got the old refusal back all day; the key now includes the payment method. Its
catch discarded the entire error, making a 3DS challenge indistinguishable from a dead
card; it now logs the code and returns the PaymentIntent client secret, which is the
only thing that can re-present an `authentication_required` charge on-session. The
`apiVersion` is pinned (to the version the account and SDK already agree on, so nothing
moves today) because this file reads shapes like
`invoice.parent.subscription_details.subscription` that an SDK bump can change without
a type error. `BillingSubscribeDto` no longer accepts the three retired tiers — a
hand-made POST could buy one at its legacy price and mint that product in Stripe. The
founding-member line item gained `tax_code` and `tax_behavior`; it was taxed as generic
services, not SaaS.

*One thing the code cannot enforce.* **Billing → Revenue recovery → Retries must be set
to "Cancel the subscription"** after the final attempt. The retry window IS the grace
period: `past_due` is deliberately entitled, and the app learns it is over from
`customer.subscription.deleted`. The revoke above is a second line of defence, not a
replacement. `scripts/stripe-setup.mjs` prints this, along with the customer-email and
public-details settings Stripe keeps out of the API.

*Checked and found fine, contrary to the audit that flagged it:* `allowTrial` is only
ever written `false` (on subscription create) and `true` at org creation — nothing
resets it, so trials are not repeatable. No change made.

*Still open, deliberately:* the deferred founding charge records a `processing`
PaymentIntent as settled to avoid double-charging, and `payment_intent.payment_failed`
is not handled, so an async failure after that would leave lifetime granted. Rare for
cards, and logged. Also unhandled: `trial_will_end`, `invoice.payment_action_required`,
and any periodic reconciliation — a dropped webhook is still permanent divergence.

**Optional company details in checkout.** Billing work, not a restyle, but it moved
`i18n.txt` by exactly one key: `billing_company_details`, the heading over a new
optional business name + tax ID row in the checkout form. Nothing was dropped and
`api` / `routes` / `gates` / `loops` are all unchanged — no new endpoint, no new
page, no new feature gate, no animation.

Why it was missing: checkout collected a card and a billing address and nothing
else. The name on a Stripe invoice was whatever the buyer typed into the
**Organization** field at signup, copied to `customers.create({ name })` once and
never refreshed. There was no legal entity name and no VAT number anywhere in the
product — `tax_id_collection`, `custom_fields` and `invoice_creation` appeared zero
times in the repo.

It is Stripe's own **Tax ID Element**, not a field of ours, so no new component, no
new token and no hex literal: the element inherits the `.Label` / `.Input` rules
already set on `CheckoutProvider`'s `appearance`. The design does not show this row,
which is fine here — Stripe draws it inside its own iframe, so there is no divergence
from the design system to reconcile. Both fields are optional
(`validation.*.required: 'never'`) and `visibility: 'auto'` hides the row entirely
where the billing country has no supported tax ID type.

Our `<h4>` sits outside Stripe's iframe, so when the element hides itself the
heading would be left over nothing. It follows the element's own `visible` flag
from `onChange` instead. The row is hidden **by class, never unmounted** —
unmounting would stop the change events, and the row could then never come back
when the customer picks a different country.

The subscription checkout runs `ui_mode: 'custom'`, meaning we draw the form. So
`tax_id_collection: { enabled: true }` on the session only *permits* collection;
`TaxIdElement` in `embedded.billing.tsx` is what makes it visible. The hosted paths
(`createCheckoutSession`, the lifetime `mode: 'payment'` session) draw it themselves
and needed the server flag alone. `customer_update` gained `name: 'auto'` on all
three — without it the entity name is collected and then dropped, and the invoice
keeps showing the signup org name.

Two consequences worth knowing before this ships:

- **Reverse charge.** `automatic_tax` is on. A business customer entering a valid
  EU/UK VAT is now zero-rated by Stripe Tax, so they pay *less*. Correct tax
  behaviour, real revenue effect.
- **`customer.name` is overwritten** with the typed entity name, so the customer
  name in the Stripe dashboard stops being the signup organization name.

Also fixed alongside: the founding-member `mode: 'payment'` session had no
`invoice_creation`, so it produced a charge and no invoice object at all. A founding
member who needed a company invoice had nothing to hand to their accountant. The
**deferred** (`mode: 'setup'`) founding path is still open — `captureFoundingLifetimeIfDue`
and `applyLifetimeRetentionOffer` create bare PaymentIntents and no invoice. Turning
those into invoices is a larger, riskier change and was deliberately left out.

Note for anyone testing: Stripe does not show this row to a customer that already
has a tax ID saved. An invisible field is expected there, not a bug. And Stripe's
invoice PDF is not a Turkish e-Arşiv/e-Fatura — this puts the entity name on the
invoice, it does not discharge that obligation.

**Autopost / Webhooks hardening pass.** Correctness work on the two features, not a
restyle — but it moved `i18n.txt`, so the reason belongs here.

`i18n.txt` gained **three** keys, all real new `t()` call sites: `n_shown` (the channel
picker's counter now says how many rows a search left, because "Select all" acts on
those and not on the full list), and `settings_update_failed` / `time_slots_required`
(the posting-times table checks the response instead of always toasting success, and
will not submit an empty slot list).

Five further keys were **already being called and existed in no locale at all**:
`no_channels_available_to_pick`, `no_pickable_channels`, `autopost_needs_channel`,
`webhook_needs_channel`, `something_went_wrong`. They are now written in all sixteen.
This is a blind spot worth knowing: `collect_i18n` scans `t()` call sites, not the
locale JSONs, so a key can sit in the baseline, pass the check, and still show English
to every non-English user. The check cannot see it; only a locale-side count can.

Note that the locale files are **not** in key parity with each other and never have
been (en 1067, tr 756, most 748, ka_ge 555) — en is the superset and the rest fall
back to it. That is a separate, pre-existing job.

Two Prisma migrations arrived with this pass: `20260808120000_autopost_auto_publish`
(per-rule choice between parking feed items in Drafts and publishing them) and
`20260808200000_post_release_id_index` (`Post.releaseId` had no index, and every
webhook delivery matches on it).

**Deploy order matters for this one.** `processCron` now starts `autoPostWorkflowV2`
with `TERMINATE_EXISTING`. Ship the orchestrator **before** the backend: the reverse
order terminates each rule's running v1 execution and replaces it with one whose type
the worker does not yet know, which then sits stuck.

**Loading-state pass.** Consolidated four "bone" greys onto one `--skeleton` token
behind `@gitroom/react/ui/skeleton`, and four spinner implementations onto
`@gitroom/react/ui/spinner`; reshaped page ghosts to mirror the markup they replace;
stopped a dozen surfaces from rendering their empty state — or, on Channels →
Automations, a live plug as "Off" — before their data arrived; and added the `loops`
check plus the CI step. Conventions are in `CLAUDE.md` under *Loading and empty
states*.

`loops.txt` is new, and empty. Two existing baselines shrank, both because the dead
`analytics/` subtree was deleted (`analytics.component`, `stars.and.forks`, `chart`,
`stars.table.component` — zero importers; the analytics route renders
`platform-analytics/` instead):

- `api.txt` lost `/analytics`, `/analytics/stars`, `/analytics/trending`.
- `i18n.txt` lost that subtree's eleven keys (`stars`, `forks`, `total_stars`,
  `stars_per_day`, `repository`, `processing_stars`, and so on). They are still
  present in the fifteen locale JSONs; only the call sites are gone.

`gates.txt` moved on five lines, and a gate count falling is exactly what that check
exists to question, so every reason is here:

- **`tier.public_api` 4 → 0.** The `/connections` route no longer gates on
  `public_api && isGeneral && org admin`. That condition was inherited from the page
  this one replaced, and two thirds of it were wrong in the new place: `public_api`
  is false on FREE — every unsubscribed account — and `isGeneral` is the hosted-SaaS
  flag, false on every self-host, which is the audience most likely to want MCP.
  Between them they hid the catalog from the people the product tour walks straight
  to it. **No capability was un-gated**: what is genuinely paid and admin-only is the
  credential, and the server still enforces that on its own — `/user/self` returns an
  empty `publicApi` to members and `POST /api-key/rotate` stays policy-guarded. What
  members gained is the catalog, the install steps, and a line saying where the key
  comes from. Rationale is repeated above `ConnectPage` in
  `public-api/connect-panel.tsx`.
- **`tier.webhooks` 4 → 5.** Additive: `webhooks/webhooks.tsx` reads the tier's
  webhook allowance a second time to enforce the limit before the create call rather
  than only when painting the quota line.

The last three moved with the deferred-items pass below, all in the same direction —
a pricing flag that nothing read becoming the thing that decides:

- **`tier.autoPost` 1 → 2, `tier.current` 18 → 16.** The one occurrence in the
  baseline was never a gate: it was the word `tier.autoPost` inside the comment above
  `settings.component.tsx`'s Auto Post row, which `collect_gates` counts because it
  reads comments on purpose. The two real call sites replace
  `tier.current !== 'FREE'` on the nav row and the tab body. That comment has been
  rewritten to stop naming the flag beside the code that uses it, which is the rule
  the collector asks for in its own header.
- **`tier.ai` 7 → 8.** One site, `useAiAvailable` in `layout/user.context.tsx`. Every
  `<CopilotKit>` mount and every Copilot consumer now reads that one answer instead of
  the bare `aiEnabled` env flag, so the provider and the components underneath it
  cannot disagree about whether Copilot is available.
- **`billingEnabled` 30 → 37.** Not seven new gates: it is the same rule written once,
  and the identifier appears seven times across `aiAvailable`'s signature and body,
  `useAiAvailable`, and the two provider call sites that pass it in.

## Deferred-items pass

The four items the launch-closing pass listed as *bilerek yapılmayacaklar*. Three are
here; **ESLint 8→9 is not** — it was landed separately because it moves `pnpm-lock.yaml`.

**The throttler answered 500 to anyone who asked.** `ThrottlerBehindProxyGuard` chose
routes with `url.includes(...)`, and Express `req.url` carries the query string, so
`POST /auth/login?x=/public/v1/posts` entered the throttler. That route has no
`AuthMiddleware`, `getTracker` read `.id` off an undefined `req.org`, and the answer was
a 500 — unauthenticated, repeatable, on any POST route. Matching moved to `req.path`
with `startsWith`, and the tracker falls back to the socket address when there is no
org. `permissions.guard.ts` had the identical `indexOf` bug and was fixed in the pass
above; this is the same fix in the other guard.

Second one on the same path: `ThrottlerStorageRedisService` calls `redis.call('eval')`,
and without `REDIS_URL` `ioRedis` is the `MockRedis` in `redis.service.ts`, which
implements `get`/`set`/`del` and nothing else. Every upload and every public-API post
threw on an install that had not set one. The storage is now only passed when there is
a real Redis; `@nestjs/throttler` falls back to its own per-process store, the same
trade `AbuseGuardService` already makes. **The set of throttled routes did not change**,
so nobody who works today starts seeing 429.

**Auto Post was gated by the webhook quota.** `POST /autopost` carried
`Sections.WEBHOOKS`, inherited from upstream, which counts webhook rows. It was wrong in
both directions: an org that had used its webhook allowance could not create an autopost
for an unrelated reason, and the `autoPost` pricing flag was read nowhere, so a tier
marked `false` had the feature anyway. There is now a real `Sections.AUTOPOST` on create
and update. Creator was given `autoPost: true` (owner, 2026-08-08) so the new gate takes
nothing from anyone paying today; retired STANDARD matches. `POST /:id/active` is
deliberately still open — switching a rule *off* must not require a subscription.

**`/copilot/chat` was the one AI route with no policy**, so a FREE org got a working
OpenAI runtime on our bill while `/copilot/agent`, `/copilot/list` and
`/copilot/:thread/list` all answered 402. Adding the policy alone was what the earlier
pass deferred, and rightly: CopilotKit speaks GraphQL through its own urql client, which
never reaches the `customFetch` wrapper that turns a 402 into the Payment Required
dialog, so the 402 surfaces as an unhandled `CombinedError`. The policy therefore lands
together with a tier condition on all three `<CopilotKit>` mounts and all six consumers,
through the single `useAiAvailable`. This also closes a live bug: `/copilot/agent`
always carried the policy, so on a billing-enabled install a FREE user opening `/agents`
already hit that error. `subscription.exception.ts` gained `AUTOPOST` and `AI` cases —
its `switch` has no `default`, so a section without one renders a blank dialog, which is
the bug the `ADMIN` case was added for.

## Known follow-ups

Real, unforced, and deliberately left out of the pass above:

- ~~**A downgrade to FREE leaves autopost rows saying `active: true`.**~~ Fixed in
  `2667a7e2`: `changeActiveCron` writes the column now (`integration.service.ts:72`).
  `AutopostService.stopAll` still has no caller.
- ~~**`POST /autopost/:id/active` carries no policy.**~~ Fixed: the tier check now
  sits in `AutopostService.changeActive`, on the `active: true` branch only, so
  switching a rule off still needs nothing. The old reasoning — that a lapsed org
  "cannot reach Settings" — did not hold: the route answers a session, and enabling
  a rule starts an hourly Temporal workflow.
- **`Sections.VIDEOS_PER_MONTH` has no branch in `permissions.service.ts`.** `check()`
  is deny-by-default, so any route that names that section is refused outright. No
  route names it today.
- **Cold load of the calendar is two waves, not one.** `/integrations/list` and the
  `/posts` wave now overlap; `/user/self` still gates everything
  (`new-layout/layout.component.tsx`, `if (!user) return <LayoutSkeleton />`).
- **Four empty-state vocabularies**: the shared `ui/empty-state.tsx` on legacy
  tokens, the `ui/no-channels-art.tsx` trio on the new ones, and locally-defined
  `EmptyState` components in `platform-analytics/render.analytics.tsx` and
  `agents/agent.chat.tsx`.
- ~~**`launches/helpers/use.sets.tsx`** has the non-ok hole~~ — already closed, in
  both fetchers (`use.sets.tsx:22`, `calendar.context.tsx:532`).
- ~~**`auth/testimonial.component.tsx`** has zero importers.~~ Deleted.
- ~~**`pqRing`** has zero consumers.~~ Keyframe and utility both removed.
- The `loops` collector has three documented blind spots — two looping utilities on
  one element, `className` expressions containing `>`, and brace nesting deeper than
  two levels. All latent; see the comment above `collect_loops`.

## Config-off paths told the truth pass

A launch-readiness audit of the running v3.3.0 install. The theme is one bug
written six times: **a feature that is switched off at the installation level
was reported to the user as a plan problem, a loading state, or a success.**

`gates.txt` moves two lines and `i18n.txt` gains three keys:

- **`billingEnabled` 36 → 39.** Three new reads, all guards being added rather
  than removed: `billing.component.tsx`, `first.billing.component.tsx` and the
  corrected condition in `new.post.tsx`.
- **`tier.ai` 8 → 7.** `createAiPost` no longer decides on `user.tier.ai`
  directly; it asks `useAiAvailable()`, which is the single rule. The padlock
  (`aiLocked`) still reads the tier, because a padlock *is* a tier statement.
- **i18n** gains `ai_not_configured_body` (the key already existed in five
  locales and had never been called) plus `billing_not_configured_title` and
  `billing_not_configured`, written into `en`. The other locales fall back, as
  they do for the 300-odd keys already in that position — including
  `billing_admin_only`, the sibling string on the same screen, which lives only
  as an inline fallback.

**"AI post" told everyone to upgrade.** `new.post.tsx` gated on
`!billingEnabled || !user?.tier?.ai`. On an install with no Stripe keys the
first clause is always true, so every user got "You need to upgrade" and a push
to `/billing` — a page the nav hides and whose checkout cannot take money. The
same file had the correct form two hundred lines below in `aiLocked`. Now: no
OpenAI key gets a plain toast and no billing trip, and the upgrade dialog is
reserved for the one case where upgrading is genuinely the answer.

**Video generation demanded the end of a trial that did not exist.**
`media.service.ts` checked `!video.trial && org.isTrailing` with no
`isBillingEnabled()`. Every new organization is written `isTrailing: true` for
seven days regardless of billing, so the first week of every account on a
billing-off install was told to finish its trial and charge a card. The
correctly-guarded twin was already in `integration.service.ts`.

**Every non-US user hydrated a mismatch.** `date.format.tsx` refreshed its
snapshot at module load, which runs before React replays the server markup. The
server renders MDY + 12-hour (it cannot know the visitor's locale) and the
browser immediately answered DMY + 24-hour, so React discarded the server HTML
and repainted — a visible flash of wrong dates and times on anything with a
timestamp. The `useSyncExternalStore` plumbing was already correct; the pattern
builders were bypassing it. They read the snapshot now, and the module-load
refresh is gone. Safe because all seven files that call them also subscribe via
`useDateFormat()`.

**A failed `/sets` fetch read as "no sets".** Neither fetcher checked
`response.ok`, and `customFetch` resolves 4xx/5xx — so a server error parsed as
data, `setsError` never populated, and `resolveSets` (which was written
correctly) took the happy path. The composer skipped its Select-a-Set step
silently for people who have sets. Both fetchers were fixed together because
they share the `'sets'` SWR key and which one runs depends on mount order.

**`/billing` was a storefront that could not take money.** No `billingEnabled`
check on the page or on `POST /billing/subscribe`; the route is navigable even
though the nav hides it, and pressing Purchase reached Stripe with the
`sk_nothing` placeholder and returned 500. Both ends now say so plainly.

**A downgrade left autopost rules reading "On".** `changeActiveCron` terminated
the workflow and never wrote the row, so Settings drew a rule as active with
nothing behind it, and a later re-upgrade restarted nothing. It writes the row
now, and a Temporal failure is logged rather than swallowed by an empty `catch`.

**Three sections could still render a blank Payment Required dialog.**
`getErrorMessage` has a `default` arm at last. This bug has been found three
times — `ADMIN`, then `AI` and `AUTOPOST` — each fixed by adding one more case,
which left the next one waiting. `COMMUNITY_FEATURES`, `FEATURED` and
`IMPORT_FROM_CHANNELS` were the uncovered ones.

Two self-host traps closed while in the area. `hasProvider()` now also requires
`EMAIL_FROM_ADDRESS`/`EMAIL_FROM_NAME`, without which `sendEmail` returns early
while every caller believes mail works — with `REQUIRE_EMAIL_ACTIVATION=true`
that is a permanent lockout with no error anywhere. And `UploadFactory` refuses
`STORAGE_PROVIDER="local"` with no `UPLOAD_DIRECTORY` instead of writing to a
literal `./undefined/` directory that reads back as a 500; the frontend now
defaults to `local` the same way the backend always did.

`version.txt` is deleted. It said `v3.0.2`, nothing read it, and it sat beside
the `package.json` version that `d5550b7e` had just corrected to 3.3.0.

### Looked at and deliberately left alone

`autopost.service.ts`'s start-failure path also leaves a row `active: true`, and
the comment there argues — reasonably — that switching a rule off behind the
user's back on a transient Temporal blip is worse. That reasoning stands. The
real gap is that `processCron`'s return value is discarded by both callers, so
the API answers "saved" either way; surfacing it needs a response-shape change
and a frontend to match, which is its own change rather than a line in this one.

## Payment path pass

Billing went live with real Stripe keys, so the subscription lifecycle was
audited from the position of the first real paying customer. What follows is
what that found. `i18n.txt` gains two keys for the new "still processing" state.

**`checkValidCard` cancelled the subscription the customer had just paid for.**
It ran a $1 off-session, manual-capture authorization against the card, and on
anything other than `requires_capture` — or on any thrown error — it detached
the card and called `subscriptions.cancel` on that subscription. Every new
organization carries `allowTrial: true` until this very webhook clears it, so
that branch sat on the path of the *first* subscription of every account.

Three ways it fired on a good card: `off_session: true` throws
`authentication_required` for any card wanting 3DS, which in an EU account is
most of them; `currency: 'usd'` is hardcoded; and the detach used
`paymentMethods.data[0].id` while the probe used `latestMethod.id`, so it could
unlink a different card than the one that failed. Checkout has already validated
and 3DS-verified the card before this event exists, so the probe is now
advisory: logged, never acted on, and the $1 hold is released either way.

**Failing to grant answered Stripe 2xx, so it never tried again.** Two paths did
this — `{ ok: false }` out of `createSubscription`/`updateSubscription`, and two
`return {}` swallows in `createOrUpdateSubscription` that hid both "no
organization matches this Stripe customer" and *any* thrown error. Stripe treats
2xx as delivered. The result was a customer charged, no `Subscription` row, no
retry, and nothing in the logs. Now the only 2xx-without-a-row is `incomplete`
(Stripe has not taken the money and will send another event) and an unknown
tier; everything else throws so the webhook 500s and Stripe retries for three
days.

**The customer was trapped behind an un-dismissable loader.** `check.payment.tsx`
polled `/billing/check` once a second forever while the page sat blurred and
`pointer-events-none`. `/billing/check` answers `0` for "still processing" and
for "no row was written and never will be" alike, so either failure above pinned
the customer there with no exit but editing the URL. There is a 60-attempt cap
now, a failed poll counts as an attempt instead of breaking the recursion with
an unhandled rejection, and the timeout hands the screen back with an honest
message. Same shape as the cap `finish.trial.tsx` already had.

**`customer.subscription.updated` wrote the paid tier for almost any status.**
The gate was `status !== 'incomplete'`, which let `canceled`, `unpaid`,
`incomplete_expired` and `paused` through with `deletedAt: null`. If the Stripe
dunning setting is "mark unpaid" rather than "cancel", no `deleted` event is ever
sent and the customer keeps the tier forever; and since Stripe does not promise
event ordering, a `deleted` processed before a trailing `updated` had its row
deleted and then recreated. Only `active`, `trialing` and `past_due` grant now.

**`products.list` returned ten rows and the catalog is built to overflow that.**
Three call sites, none passing `limit`, none paginating — while the lifetime
checkout mints a brand-new Product on *every* purchase through inline
`product_data`. A handful of founding-member sales pushes the four tier products
off page one, the name lookup misses, and each subscribe creates a duplicate
tier product and price. No overcharge, but the catalog and every report built on
it stop meaning anything. `limit: 100` on all three, matching the other list
calls in the file.

**A plan change lost its identifier and claimed success anyway.** The update
wrote `id` and `ud` into metadata but not `uniqueId`, which is the key both
webhook handlers read — so the row kept its old identifier and
`/billing/check/<new id>` could never resolve. Meanwhile the frontend wrote the
new tier into the SWR cache with `revalidate: false`, so nothing ever corrected
it, while `proration_behavior: 'always_invoice'` had already charged the
customer. Metadata carries `uniqueId` now and the optimistic write revalidates.

**A malformed event could 500 in a loop for three days.** `pricing[billing]` was
dereferenced unguarded on metadata that a Dashboard-created subscription may not
carry. Worse, the controller's `try/catch` could not catch it: `stripe()` was not
`async` and the handlers were returned unawaited, so the rejection escaped Nest
entirely. The handler is `async`, the returns are awaited, and an unknown tier is
acknowledged and dropped rather than retried — a retry cannot conjure missing
metadata.

Finally, an unsigned request to `/stripe` returned 500 with a full stack trace,
so every scanner hitting that URL looked like a crash and a real signing-key
mismatch was indistinguishable from the noise. It is a 400 now.
`STRIPE_SIGNING_KEY_CONNECT` is removed from `.env.example` — it was documented
and read nowhere — and the remaining three keys gained notes about mode
selection, since the key prefix is what picks test versus live.

### Found and deliberately left

- **Cancellation disables everything and nothing re-enables it.**
  `pricing.FREE.channel` is 0, so a `customer.subscription.deleted` disables
  every channel and terminates every autopost workflow. Nothing is deleted, but
  there is no inverse: a returning customer re-enables each channel by hand, and
  scheduled posts sit in `QUEUE` with a past date and never fire.
- **`invoice.payment_failed` is classified as a success notification**, so a
  customer who turned off success emails hears nothing about a failed renewal —
  and it re-sends on every dunning attempt.
- **`getUserById(undefined)` returns the first user in the table**, and invoice
  events are exempt from the service-tag filter, so another integration's
  invoice on the same Stripe account could attribute a purchase to the wrong
  person. Harmless at one user.

### One claim checked and rejected

The audit flagged `expand: ['data.prices']` as an invalid expansion that would
400 every subscribe against live keys. Tested against the live account before
acting on it: **HTTP 200**. Checkout was never broken by it.

## Pre-launch sweep

Two areas that had never been audited in this run: the publish path — the one
thing the product exists to do — and tenant isolation. Both were worth opening.
`i18n.txt` gains one key.

### A session cookie could mint a free unlimited organization

`POST /enterprise/create-user` is unauthenticated by design, and its only check
was `AuthService.verifyJWT` — which verifies nothing but "signed with
`JWT_SECRET`". The session cookie is exactly that: the whole User row signed
with that key, with no expiry, audience or purpose claim. It carries `id`,
`name` and `email`; the endpoint destructures `{id, name, saasName, email}` and
answers with an organization on a **lifetime AGENCY subscription with a million
channels, API key included**.

So anyone who could register a free account could post their own cookie back at
this endpoint and receive an unlimited paid one. Nothing in the repository calls
these routes and production had never received a request for one — the four log
lines mentioning `/enterprise` are Nest registering the paths at boot.

All four reseller routes (`/enterprise/*` plus `/public/modify-subscription`,
which disables an organization's channels, locks out its members and kills its
autopost workflows) now verify against `ENTERPRISE_SECRET`, a key distinct from
`JWT_SECRET`. A session token is not merely rejected there, it is structurally
unusable. Unset — every install that does not run a reseller integration — the
routes refuse outright.

Three more from the same root cause, that "signed" was being read as
"authorized":

- **`forgotReturn` accepted any signed token with an `id`.** It checked
  `dayjs(user.expires).isBefore(now)` without checking that `expires` was
  *present*, and `dayjs(undefined)` is now, so `now.isBefore(now)` is false and a
  token with no expiry sailed through. Combined with a session cookie that has
  an `id` and never expires, any place one leaked was a permanent
  account-takeover primitive. `getOrgFromCookie` had the identical hole on
  `timeLimit`.
- **`inviteTeamMember` spread the request body into a signed JWT.** The global
  `ValidationPipe` runs with `transform: true` and no `whitelist`, so undeclared
  keys survive into the DTO, and the endpoint returns the signed URL even when
  `sendEmail` is false — a way for an org admin to obtain a `JWT_SECRET`-signed
  token with claims of their choosing. It now names the three fields the invite
  consumer actually reads.
- **`POST /oauth/authorize` carried no policy.** `public.auth.middleware.ts`
  resolves a `pos_` token and synthesises `role: 'SUPERADMIN'` for it, so a
  plain member could approve a third-party app and walk out with full
  organization rights across the public API and MCP — routing around the gate
  that already withholds the raw API key from non-admins. Admin-only now.

### The public share page returned drafts and provider settings

`GET /public/posts/:id` spread every scalar column on Post, including `settings`
(the per-provider JSON: community, board, "post as" identity), `error`,
`releaseId` and `organizationId` — and did not filter by state, so unpublished
drafts were as public as published posts. The integration object beside it had
been picked field by field for exactly this reason; the post had not. It is an
allowlist now, filtered to `PUBLISHED`. There is no share toggle in the product,
so a customer cannot turn this off and is not told it exists; post ids are cuid
v1, which is not the unguessable token that design leans on.

### The publish path could post the same thing up to fifteen times

`post.workflow.v1.0.5.ts` retried on failure by falling out of its catch and
letting the loop run `postSocial` again — five passes, each activity already
retrying three times. There is no idempotency anywhere on that path: nothing
reads `releaseId` before calling the provider and no idempotency key is passed.
The errors that took that branch were provider 5xx, connection resets and read
timeouts — precisely the cases where the post most likely *did* land. `updatePost`
sat inside the same try, so a database blip while marking a successful post
PUBLISHED also took it: the row went to ERROR and the post went out again.

Workflows on `main` cannot be edited — running executions replay against the
code they started with — so this is **`post.workflow.v1.0.6.ts`**, with v1.0.5
still exported for anything mid-flight, and `posts.service.ts` starting the new
one. Same shape as the `autoPostWorkflowV2` migration.

Two more duplicate-publish paths closed in the activity, which is editable:
`streakWorkflow.start` ran *after* the post was live with no guard, so any
Temporal hiccup there failed the activity and Temporal retried it — publishing
again. It is wrapped now, with a note that nothing past the provider call may
fail the activity.

### A failed schedule was unreportable by construction

`startWorkflow` ended in `catch (err) {}`. `createPost` attaches a `.catch` that
reports to Sentry and logs — and that handler could never run, because the
promise could never reject. An unreachable Temporal therefore looked exactly
like a successful schedule: HTTP 200, a row in QUEUE, and nothing anywhere
saying the post would never publish. It rethrows now, and the two reschedule
callers report instead of swallowing.

### `changeDate` would republish a published post

`changePostStatus` refuses to touch a PUBLISHED or ERROR post. `changeDate`,
directly below it, cleared `releaseId`/`releaseURL`, put the row back in QUEUE
and started the workflow — with no state check at all. The only thing in the way
was a confirmation modal in the calendar, so a stale tab, a double drop or any
direct API call published the same content to the audience a second time; if the
new date was in the past the workflow slept zero and posted immediately.

### Scheduled times were correct only because of one line in main.ts

The frontend sends a naive wall-clock string in UTC and `posts.repository.ts`
parsed it with bare `dayjs`, which is local-time parsing. It came out right only
because `apps/backend/src/main.ts` pins `process.env.TZ = 'UTC'` — one line, in
one of the two services that write posts. The orchestrator does not set it,
which is why `autopost.service.ts` has to append a literal `'Z'`. Both parse
sites use `dayjs.utc` now, so the result no longer depends on the host clock.

### Found, verified, and left for a follow-up

- **A cancelled or unsubscribed org loses its queued posts.** With billing on,
  `getPostsList` returns `[]` for an org with no subscription, the workflow marks
  the post `ERROR` with reason `No Post`, and that reason is on the
  notification-suppression list — so the content is destroyed silently and the
  hourly sweep will not retry it, because it only looks at `QUEUE`.
- **`missingPostWorkflow` has no try/catch and no `continueAsNew`.** One failed
  activity ends the only safety net in the product until someone restarts the
  backend, and history growth terminates it after roughly eight months. Nothing
  alerts either way.
- **Search attributes are not registered when `TEMPORAL_TLS=true`**
  (`temporal.register.ts:9-12`), and every start and every terminate-sweep uses
  them. On a TLS install nothing schedules and nothing cancels, silently.
- **The sweep's two-day window**, its blindness to channels that were
  disabled/refreshNeeded during it, and the dead `poke` signal handler.
- Partial threads mark the root ERROR while it is live; multi-channel creation is
  not atomic; `updateMedia` labels every item `type: 'image'`, including videos.
- Isolation medium-severity: OAuth app `pictureId` is an unchecked cross-org
  foreign key; the R2 multipart handlers trust a client-supplied key; local
  storage filenames come from `Math.random()`; `third-party` dispatches on an
  unvalidated method name.

The repository sweep for missing org scoping came back **clean** on everything
reachable over HTTP. What is unscoped is worker-only and reached through
already-scoped callers.

## Before the next release

Everything above this line is merged to `main` but **not released** — production is on
`v3.2.0`, which predates all of it. These are the things that have to be handled by
whoever cuts the next version. None of them is a code change; they are all rollout
order and environment.

**1. `Post_releaseId_idx` takes a write lock on the busiest table.**
`migrations/20260808200000_post_release_id_index/migration.sql` runs a plain
`CREATE INDEX` on `Post`. The comment in the file explains correctly why
`CONCURRENTLY` was not used — Prisma wraps a migration in a transaction and
`CONCURRENTLY` cannot run inside one — but that does not make the lock cheap: every
INSERT/UPDATE/DELETE on `Post` blocks for the length of the build. Run it by hand in a
quiet window first:

```sql
CREATE INDEX CONCURRENTLY IF NOT EXISTS "Post_releaseId_idx" ON "Post"("releaseId");
```

Then the deploy-time creation is a no-op. This applies on **both** schema paths — on the
default `db push` path Prisma emits the same non-concurrent statement from
`schema.prisma:449`.

**2. Confirm which schema path production actually uses.** `prisma-apply` runs
`db push --accept-data-loss` unless `PRISMA_MIGRATE` is truthy, in which case it runs
`migrate deploy`. If the answer is `migrate deploy`, check first:

```sql
SELECT migration_name, finished_at FROM _prisma_migrations ORDER BY finished_at;
```

There is no `migration_lock.toml` under `migrations/`, and until this pass `0_init` was
the only migration in the tree — both of which point at a database that was built with
`db push`. If `_prisma_migrations` does not contain `0_init`, `migrate deploy` will try
to replay 1,344 lines of `CREATE TABLE` against a populated database and fail on the
first `already exists`. `prisma migrate resolve --applied 0_init` is the fix, and it is
not something to discover mid-deploy.

**3. Deploy order — orchestrator first, then backend and frontend together.**

- *Orchestrator before backend.* `autopost.service.ts` now starts `autoPostWorkflowV2`
  with `TERMINATE_EXISTING`. If the backend goes first, the next time anyone saves or
  toggles a rule, that rule's running v1 execution is terminated and replaced with a
  workflow type the old worker has never heard of; the workflow task then fails and
  retries forever. It recovers on its own once the orchestrator ships, and only rules a
  user actually touches are affected — but the terminated v1 history does not come back.
  `autoPostWorkflow` (v1) is still exported from `workflows/index.ts` purely so existing
  executions can replay; do not remove it.
- *Backend and frontend together, in both directions.* Backend-first gives every FREE
  org an unhandled CopilotKit error, because `/copilot/chat` starts answering 402 and
  CopilotKit's urql client never reaches the wrapper that turns a 402 into the Payment
  Required dialog. Frontend-first is fine for Copilot but breaks the posting-times
  table, whose empty-list rejection (`@ArrayNotEmpty`) needs the new frontend to avoid
  reporting a false success. Simultaneous is the only clean answer.
- If production runs the single `Dockerfile.dev` image, `pnpm run --parallel pm2` starts
  backend and orchestrator from one artifact and the ordering question does not arise.
  It only matters if they are separate deployables.

**4. Environment, checked before the deploy rather than after.**

- **`REDIS_URL`** must be set. The throttler now only uses Redis storage when it is,
  and falls back to a per-process counter otherwise — with N backend instances the
  effective limit becomes N × `API_LIMIT`.
- **`SUPPORT_EMAIL`** defaults to `support@postqueen.ai`. Help → Contact support and
  Help → Report a bug always render, so if this is unset your users' bug reports come
  to us.
- **`TRANSLOADIT_TEMPLATE`** is read by all three frontend layouts and appears nowhere
  in `.env.example`. If Transloadit uploads are meant to work, it has to be set, and
  the example file should gain it.
- The video providers evaluate their keys **at import time** (`veo3.ts`,
  `images.slides.ts`), so adding `KIEAI_API_KEY` or the Image-Text-Slides set needs a
  backend restart, not a config reload. Image Text Slides is all-or-nothing across
  `ELEVENSLABS_API_KEY` + `TRANSLOADIT_AUTH` + `TRANSLOADIT_SECRET` + `OPENAI_API_KEY` +
  `FAL_KEY`.

**5. Tell webhook customers their payload changed.** `getPostByForWebhookId` now matches
on organization + integration + `releaseId`, so deliveries that used to arrive with an
empty array now carry real post data. Receivers written against the empty array may
choke on it.

**6. ~~CI still does not run.~~** Resolved 2026-08-08 — the owner pressed the button on
the Actions tab and `push` / `pull_request` runs fire normally now. Worth keeping the
history: everything merged before that date went in unguarded, so a clean commit log
from before it is not evidence anything was checked.

## Backlog-clearing pass

The follow-ups recorded above, worked through rather than carried into launch. Two
releases: v3.3.2 (customer-facing) and v3.3.3 (isolation and cleanup).

Every item was re-checked against the code before being worked on, and **three of the
recorded ones had already been fixed** — `changeActiveCron` writes the autopost column
(`2667a7e2`), the `use.sets` non-ok hole is closed in both fetchers, and the
`Post_releaseId_idx` lock concern is moot (the index exists in production and `Post`
holds no rows). Those entries are struck through above. A follow-up list that is not
re-verified sends the next pass chasing work that is already done.

**A lapsed subscription destroyed queued posts in silence.** `getPost` answers falsy for
an org with no subscription exactly as it does for a deleted post, the frozen workflow
turns either into `ERROR / 'No Post'`, and that string is on the silence list in
`changeState`. The hourly sweep could not recover it either — it collects `QUEUE` only.
`changeState` now asks the subscription on that path and writes `'Subscription
required'`, which notifies. The post stays ERROR on purpose rather than returning to
QUEUE: a post scheduled three weeks ago should not fire the moment someone resubscribes.

**Channels came back on an upgrade.** `disableIntegrations` had no counterpart, so a
returning customer found their channels dark. Needed `Integration.autoDisabledAt` to
tell "the system took this away" from "I turned this off deliberately"; nulls on
existing rows read as the user's own choice, which can only withhold an automatic
re-enable and never cause one. Both directions run through one `syncChannelsToPlan`,
which also covers the redeemed-code path that skips `modifySubscription` entirely.
Autopost rules are deliberately **not** resumed: enabling a channel publishes nothing,
an autopost rule does.

**The recovery sweep died on the first failure it met.** `missingPostWorkflow` had no
try/catch and no `continueAsNew`. `missing.post.workflow.v2.ts` follows
`autoPostWorkflowV2`'s shape. The workflow id changes with it, because v1 never closes
on its own — **the v1 singleton has to be terminated by hand after deploying**.

`TEMPORAL_TLS=true` skipped registering the two custom search attributes, and both the
start path and the terminate sweep address workflows through them, so a TLS install
would silently schedule nothing. The early return is now a try/catch: an install that
cannot register them logs and continues, one that can does.

**Four places trusted the caller about ownership**: `third-party`'s `functionName`
dispatch (now an allowlist resolved from the provider's own prototype), OAuth app
`pictureId` (now `findOwnedMediaIds`, as post media already does), the five R2
multipart endpoints (upload key bound to the org in Redis for a day), and local storage
filenames off `Math.random` (now `makeId`). None was exploitable; all three of the first
group matter from the second organization onwards.

**`POST /autopost/:id/active`** now carries a tier check on the `active: true` branch
only. The old note said a lapsed org "cannot reach Settings", but the route answers a
session, and enabling a rule starts an hourly Temporal workflow.

**`updateMedia` labelled every attachment `type: 'image'`**, videos included, and that
value is what the publish payload carries: `gmb.provider` sends `mediaFormat: PHOTO` for
anything not `'video'`, `telegram.provider` picks sendPhoto over sendVideo. Derived from
the path now, because the `Media.type` column has never been written to and every row
carries the default.

Deliberately left: the four empty-state vocabularies (pure refactor, no user-visible
effect, and the baselines are contended across parallel sessions), the calendar's
two-wave cold load (wants measurement first), and the `loops` collector's three
documented blind spots.

## i18n baseline after the agent-logo pass

`i18n.txt` lost 22 keys — the `conn_*` strings for Warp, Windsurf and Cline. The
branding pass (#50) deleted 165 lines of `connections.catalog.ts` along with
those entries, so the `t()` call sites went with them; the baseline just was not
updated in the same PR and left `main` red.

Verified before updating rather than assuming: none of the removed keys has a
call site left anywhere in `apps/frontend/src`. The drop is the intended
consequence of deleting the catalog entries, which is exactly the case the check
asks you to `--update` for.

## Dependency vulnerabilities

Nothing had ever scanned this project's dependencies. `pnpm audit` does not run
here — it exhausts memory and is killed even with an 8 GB heap in a 10 GB
container, so the failure was never a Node version problem, the graph is simply
too large for it. Dependabot was off. The state was unknown, not clean.

`osv-scanner` reads the lockfile directly and answers in seconds: **264 findings
across 75 packages**, 17 of them direct. One was verified before acting on the
number — GHSA-35jp-ww65-95wh, full MitM via prototype pollution in axios,
affecting 1.0.0 to 1.16.0, and we were on 1.14.0.

**The lockfile refresh was reverted.** It closed 170 findings and broke the
backend: `@mastra/core` moved 1.21 to 1.57 inside its own caret range, and with
`zod-to-json-schema` at 3.25.2 the schema adapter calls a default export that is
no longer there. The backend crashed at boot, in production, and was rolled back
inside three minutes. Nobody was affected — there are no users yet — but the
mistake was mine and it was avoidable: all three apps were built and
typechecked, and none of them was *run*. A dependency change has to be booted,
not compiled.

What that attempt would have closed, for the record: **170**, moving no specifier in `package.json`
— `pnpm update` wanted to rewrite 304 lines of them, which was reverted, because
staying in step with upstream is what keeps cherry-picking cheap and the
lockfile is the pin that matters.

Three things broke, found by building rather than typechecking: the Neynar SDK
tightened an embed type the Farcaster API does not actually require that way,
and polotno 3.7 ships a re-export TypeScript cannot resolve through — pinned
back to 3.0, since it carries no advisory and the bump was pure churn.

**The scan is in CI now** (`dependency-scan.yml`), which is the part that lasts.
It gates on findings that are *new* against `.github/osv-known.txt`: the 96 that
remain each need a semver range moved and reviewed on its own, and several have
no released fix at all. A check that failed on those would be permanently red,
which is the same as no check. The script also reports accepted entries that
have stopped appearing, so the list shrinks rather than becoming a place to
sweep things.

## Upstream sync

`gitroomhq/postiz-app`'s 42 post-fork commits, brought in over seven PRs (#38–#44).
**41 taken, 1 skipped.** The per-batch reasoning is in the PRs and the process is
written down in [`upstream-sync.md`](upstream-sync.md) so the next one is cheaper.
Three things belong here.

**`i18n.txt` gained four keys** — `post_already_published_republish_warning`,
`republish_at`, `republish_recurring_note`, `republish_the_post`. They are real
new `t()` call sites in the calendar's drag handler: the confirmation now names
the channel and the original publish date, and says so when the post recurs.
Baseline updated deliberately.

**`api.txt` gained three endpoints and `i18n.txt` thirty-nine keys**, all
additions, none removed. The endpoints are the admin coupon tools
(`/billing/coupon-info`, `/billing/apply-coupon`, `/billing/cancel-coupon`),
superadmin-gated as upstream wrote them. The keys are that modal plus X's
article format. Both baselines updated deliberately.

**Batch by date, not by theme.** The first attempt cut batches thematically and
collided three times, because these 42 commits form a dependency chain — the
pending-post contract is commit 12 and later commits patch the methods it
introduces, so a themed batch kept pulling commits past their own foundations.
Chronological order fixed it: the run after the switch landed ten of eleven
commits with no conflict at all.

**September 2026, second batch: `api.txt` gained two endpoints and `i18n.txt`
twenty keys**, all additions. The endpoints are `/auth/oauth/APPLE` (Sign in
with Apple, whose button only renders when `APPLE_CLIENT_ID` is set) and
`/user/delete-account`. The keys are the delete-account card and its scrim,
TikTok Business's music and location pickers, and the Apple button. Both
baselines updated deliberately. The `loops` check earned its keep here:
upstream's delete-account scrim spun a hand-rolled ring with no `pq-loop`, so
it would have kept spinning for readers who asked for less motion. It uses the
shared `Spinner` now, and that baseline stayed empty.

**September 2026, third batch: `i18n.txt` gained two keys and `gates.txt` one
`tier.current` call site.** The keys are the FAQ's new "How can I delete my
account?" entry, and the gate is the condition that shows it: FREE-tier users
only, as upstream wrote it. Both baselines updated deliberately.

**September 2026, fifth batch: `i18n.txt` gained two keys**,
`subscription_managed_by` and `subscription_manage_on_platform`. They are
the Billing page's state for an organization whose subscription was bought
through the mobile app's store (RevenueCat): nothing on the page can change
it, so the page says where to manage it instead. Baseline updated
deliberately.

## Self-audit of the backlog-clearing pass

The pass above was re-read against the code afterwards, on the principle that the
round which fixes ten things is the round most likely to break an eleventh. Three
things came out of it, one of them a loss the fix itself would have caused.

**The redeemed-code path could take channels away.** `syncChannelsToPlan` was
wired into `createOrUpdateSubscription`'s code branch to *restore* channels after
a lapse, but it is two-way. `grantLifetimeFromPayment` always grants PRO (thirty
channels) and a trialing organization reads as AGENCY (a million), so a customer
converting to a founding purchase with more than thirty live channels would have
had the excess switched off — at the moment they paid, on a path where nothing
happened before. The give-back half is now `restoreChannelsUpTo`, and that branch
calls only it.

**A refused multipart upload was post-processed anyway.** `media.controller`
reads `.Location` off whatever `handleR2Upload` returns for
`complete-multipart-upload`, and several branches inside answer the request
themselves and return the Response — an unsupported extension, a body that does
not match its type, and now a key the organization never created. That threw a
TypeError on top of an already-sent 400 or 403. The two 400s predate this work;
the 403 made it easier to reach. Guarded with `res.headersSent`.

**Reconnecting a channel left the `autoDisabledAt` stamp on it**, so a live row
could claim the system had switched it off. Harmless today because the enable
query requires `disabled: true`, but it is exactly the kind of half-true
invariant that misleads the next reader.

What was checked and found correct is worth recording too, so the next pass does
not re-derive it: the third-party allowlist resolves the real provider's methods
(tested against the compiled `ReelFarmProvider` — `listMedia` in, `constructor`
out); the request organization does carry `subscription`, and subscription
deletion is a hard delete, so the autopost tier check reads FREE after a
cancellation as intended; the orchestrator only calls `startAutopost`, so the
`changeActive` signature change reaches nobody else; pm2 runs one process per app
in fork mode, so the Redis upload-ownership map works even on an install without
Redis; and `autoDisabledAt` never leaves the backend, because `/integrations/list`
builds an explicit shape.

One trade made knowingly: wrapping `TemporalRegister` in try/catch means a
non-TLS install that cannot register its search attributes now logs instead of
failing to boot. Quieter, but taking the whole application down was not the right
answer to it.

## Self-hosting

Self-hosters cloning a fresh empty database do not need any tier-migration
step — new installs only use CREATOR / GROWTH / PRO / AGENCY.

**Gates `billingEnabled` 39 → 42 (AI video modal).** With billing off,
`checkCredits` now answers "unlimited" instead of 0 (it counted a self-hosted
organization, which has no Subscription row, as FREE, so every video
generation was refused with a 402). The video modal in `ai.video.tsx` follows
the image generator's existing rule: with billing off it does not fetch the
allowance and does not render "N credits left". The three new call sites are
that read, the skipped fetch and the hidden counter. The modal also gets its
own SWR key (`copilot-credits-ai_videos`); it shared `copilot-credits` with the
image generator, which caches its `ai_images` allowance there.

**Gates `billingEnabled` 42 → 55, `tier.webhooks` 5 → 3 (no trial, founding or
quota UI with billing off).** The backend already answers billing-off requests
with the top tier, no lifetime flag and no trial; these are the matching guards
on the screens that read them, so a stale value can never bring them back:
the founding chip (`layout.component.tsx`) and the founding rail row
(`rail.tsx`), `/billing/lifetime` (`lifetime.deal.tsx`, now the same
"Billing is not set up" screen as `/billing`, moved to
`billing.not.configured.tsx`), the webhook quota in the pane header and the
"at its webhook limit" line (`webhooks.tsx`, both now read `webhookLimit`,
which is why two `tier.webhooks` reads went), the `?precondition` trial-charge
modal (`pre-condition.component.tsx`), and the global 406 "finish the trial"
and 402 "move to billing" dialogs (`layout.context.tsx`, which answer the way a
dismissed dialog does). No new i18n keys.

**i18n +6 (connection panels point self-hosted tools at their own API).** The
CLI, the skill, the SDK and the n8n node all default to the hosted API
(`POSTQUEEN_API_URL` / the n8n credential's Host), and the panels only said to
export the key, so a self-hoster following them sent it to the hosted service.
When the instance is not on postqueen.ai (`needsApiUrl`), the skill and CLI
callouts and the skill, CLI, SDK and n8n catalog steps now add the address:
`conn_step_api_url(_detail)`, `conn_sdk_step_url(_detail)`,
`conn_n8n_step_host(_detail)`. On the hosted service nothing new renders. The
MCP and REST URLs are also made absolute (`absoluteApiUrl`), since behind the
relative `/api` dev proxy they came out as paths nothing else could use.

**Gates `billingEnabled` 55 → 60, i18n +3 (design editor and image generation
follow the configured keys).** Design Media and the Editor button opened
Polotno whatever `NEXT_PUBLIC_POLOTNO` said, and Generate image rendered with
no `OPENAI_API_KEY`, so both were on screen and broken wherever the key was
missing (the hosted service included). With billing on they now render only
when the key is there. With billing off (self-hosted) they stay, and without
the key a click opens `FeatureSetupHint` instead: admins get the variable to
set and a docs link, members are told to ask an admin
(`feature_setup_admin`, `feature_setup_docs`, `feature_setup_member`). The five
new call sites are the two `useVariables()` reads in `media.component.tsx`,
the two `showDesign` rules and `showAiImage`. AI video keeps `tier.ai`: its
provider list is already filtered by key.

## Dependency upgrade pass

Every package that could go to latest did, ahead of launch, on the argument that
upgrading gets riskier once there are users on it. 190 outdated became 17;
vulnerabilities 242 became 43, none of them new. Sixteen packages are deliberately
short of latest and each one's commit says why — Stripe stays on 20 during launch
week, `@atproto/api` stops at 0.19.19 because 0.20 cannot be `require`d from CJS,
`google-auth-library` matches what googleapis pins, ESLint stays on 9 because
`eslint-plugin-react` has no release that survives 10.

Two traps are worth carrying forward.

**Prisma 7 needs its own deploy.** The generator is `prisma-client` now, emitting
TypeScript rather than a prebuilt client, and the service passes a `PrismaPg`
driver adapter. Run `migrate deploy` against staging before production.

**`prisma db push --accept-data-loss` will drop Mastra's tables** unless the
schema knows about them. Mastra 1.57 added eight the schema had never seen, and
push would have deleted every one. `prisma db pull` first. Do this after *any*
Mastra upgrade, not just this one.

### Tailwind 4

The migration itself was small — three of v4's four silent default changes have
no surface in this repo, and `space-y`'s new selector reaches eight files, none of
which turned out to care. `@config` keeps the JavaScript config, including its
plugins, so `tailwind-scrollbar` and the `child` variants are untouched.

Two things had to move out of the config. The six `raw` screens are
`@custom-variant` declarations in `global.css` now, because v4's legacy-config
bridge emits `@media (width >= (max-height: 800px))` for a `raw` value — not CSS.
And `tailwindcss-rtl` came out after being proved redundant: rendering the full
logical-utility set through this project's own config, with and without the
plugin, produced identical output.

The part that was not small is the cascade. **v4 puts every utility in
`@layer utilities`, and unlayered CSS beats all layered CSS whatever the source
order.** Under v3 the vendor stylesheets were plain rules above plain utilities
and lost ties; under v4 they win every one. Mantine's `button { font: inherit }`
was quietly overriding `text-[12px]` and `font-[600]` on every button in the app
— visible only because one tab label was one character too wide for its box. The
vendor imports now sit in a `vendor` layer between `base` and `components`.

If you add a third-party stylesheet to `global.css`, import it
`layer(vendor)`. The five imported from components instead were checked and are
all class-scoped, so they stay unlayered and stay code-split.

`sass` is gone. The stylesheets are `.css`, and the reformat commit is in
`.git-blame-ignore-revs` — `git config blame.ignoreRevsFile .git-blame-ignore-revs`.

### Audit pass over the upgrade

A second pass over the whole change set, looking for what the first one missed.
Five things it found.

**The vendored Blueprint stylesheet had been dead since polotno 4.** polotno 3
bundled Blueprint 5, and `polonto.css` was 397 KB of `.bp5-*` rules that styled
its editor. polotno 4 moved to Blueprint 6, renamed the namespace to `bp6` and
ships its own stylesheet, so every selector in that file stopped matching the
moment the upgrade landed. It was still being imported into `global.css`, which
is to say sent to every visitor on every page.

It took three of our own rules down with it, quietly, because they pointed at
the same namespace: the `z-index` that keeps polotno's popovers above the
composer, the focus ring inside the editor, and the `prefers-reduced-motion`
block that switches off Blueprint's three looping animations. That last one is
worth noting — **the `loops` check cannot catch it.** A loop applied by selector
never appears in any className, so there is nothing for the collector to read.
All three are retargeted to `bp6` now.

**Four different Node versions were in play**: `engines` said 22.12.0, CI said
22.12.0, two extension workflows said 20, and the container ships 22.20. Mastra
requires 22.13.0, so the declared floor was below what the tree actually needs.
Everything is 22.20.0 now, with a `.nvmrc`, and `engines` says `>=22.13.0`.

**The workspace packages were never part of the upgrade.** The root
`pnpm outdated` does not descend into them; `pnpm -r outdated` does.
`@postqueen/wallets` had three behind.

**`@atproto/api` 0.20 still cannot land, but for a different reason than
before.** 0.19 was held because `@atproto/lexicon` and `@atproto/syntax` were
circular ESM. That is fixed. What is not fixed is that 0.20 reaches
`multiformats/cid`, and `multiformats` 13 is ESM-only with no `require`
condition in its exports map — so CommonJS cannot resolve the subpath at all,
and only `multiformats` 9 has one. **The isolated `require()` test passed**,
because the main entry does not pull that path; only booting the real
application found it. This is the case `scripts/boot-check.sh` exists for.

**TypeScript 7 is out and is not a dependency upgrade.** It removes
`moduleResolution: node10`, which `tsconfig.base.json` uses and the backend and
orchestrator depend on. Moving off it changes how every import in the monorepo
resolves; the frontend only got to `bundler` as part of the Uppy 5 work. That is
its own piece of work, not a version bump. Same for `@types/node` 26, which
describes a runtime we do not run.

One warning is left in the frontend build and is expected: Uppy's dashboard
stylesheet carries an `@charset` rule, which is invalid anywhere but the first
line of a file and is ignored once inlined. The rules after it were checked in
the built bundle and are all present.

## YouTube / two-step continue picker density

**i18n +8 (channel connect copy, not a restyle of existing keys).** The OAuth
callback picker now changes shape with how many options the provider returned:
one option is a confirmation, a handful is a card grid, nine or more is a
searchable list. New `t()` keys: `confirm_channel`, `connect_this_channel`,
`ready_to_connect`, `only_option_to_connect`, plus four from the Save-path
fix that landed on the same branch (`channel_save_missing_session`,
`channel_save_network_error`, `failed_to_save_channel_configuration`,
`subtitle_connect_channel`). Search reuses `search_channels` /
`no_channels_match` / `n_channels`. The connect POST itself is unchanged.

## Continue picker item chrome

**i18n 0.** Same keys. The one-channel confirm caption no longer ends in
`connect it.` — that last word was wrapping onto its own line at the 380px
cap. Fallback for `only_option_to_connect` is now `This is the only option on
this account. Confirm to connect.` Grid/list headings dropped their leftover
colons (`select_page`, `select_linkedin_page`, `select_instagram_account`,
`select_tumblr_blog`, `select_location`). Facebook, Instagram, LinkedIn, Google
Business, and Tumblr now render the same avatar + name + meta item as YouTube,
so the shared confirm/grid/list CSS can actually size them.

## Connect marketplace IA

**i18n +59 net (Connect hub rebuilt as a job-based marketplace, not a restyle of the same keys).** The catalog and rail dropped MCP / Agent Skills / CLI / API as destinations and added Assistants / Agents / Build, Grok, Muse, Muse Code, kind-aware examples, and a credential strip. Old prompt/try keys (`conn_*_prompt_*`, `conn_*_try`, `connect_hub_mcp`, `connect_nav_cli`, …) were replaced by example and step keys (`conn_ex_*`, `conn_n8n_ex_*`, `conn_grok_*`, `conn_muse_*`, `connect_nav_assistants`, …). No API, route, gate or loop change. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only (1712 → 1771).

## Connect: no Claude Apps hub listing

**i18n −1 (`conn_docs_claude_apps_hub`).** PostQueen is not in Anthropic's Connectors Directory (`claude.com/connectors/postqueen` 404). The Claude card no longer shows a “Claude Apps hub” button. Setup is custom connector only; the note says Browse will not find her.

## Connect: Grok and Grok Bot are different products

**i18n +9 net.** Grok chat uses grok.com/connectors. Grok Bot is the cloud agent: tell it in chat to add the MCP server. grok.com/connectors does not install the Bot. Dropped `conn_grok_step_bot` / `conn_grok_step_bot_detail`. Added `conn_grok_bot_*` plus `conn_docs_grok_bot` / `conn_docs_grok_bot_guide`.

## Connect: readable card copy, no dashes

**i18n 0.** Same keys. Hub card shorts are one line (30 to 40 characters), no em/en dash, no ` - `. OpenClaw is a hosted chat bot (WhatsApp, Telegram, Slack, Discord), not a terminal agent. Cards put the name on one row and the full description underneath so the line is not clipped. Catalog and hub blurbs dropped punctuation dashes.

## Connect: All hub is grouped, not one dump

**i18n 0 net.** Dropped `connect_all_connectors`. Added `connect_view_all`. The All page no longer lists every leftover card in one mixed grid. After Featured it uses the same groups as the left rail (Assistants, Agents, Chat, Automation, Build), compact name+method cards, and a View control into that nav. Featured still shows the four full cards.

## Connect: Claude chat vs Claude Code

**i18n +1 (`conn_cc_note`).** Same pairing as ChatGPT vs Codex. Claude (claude.ai, Desktop, mobile) is the chat product: custom connector. Claude Code is the terminal/IDE agent: `claude mcp add`. Customize → Connectors does not install Claude Code. Desktop is not a third product — it shares the account connector with claude.ai.

## Connect: Grok Build, VS Code, Windsurf, Zed

**i18n +35 net.** Four clients with official installs that are not Cursor `{ mcpServers: { url } }`. Grok Build (Agents): `grok mcp add --transport http`. VS Code: `servers` plus `"type": "http"`. Windsurf Cascade: `serverUrl` in `mcp_config.json`. Zed: `context_servers` plus a Bearer header (missing header starts OAuth). Cline, Continue, Goose, Warp, JetBrains, Raycast and Copilot CLI stay on Any MCP. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Product tour: Connect hub is not one overlay step

**i18n +2 net.** Dropped `tour_clients_title` / `tour_clients_text` (the old whole-panel step that dimmed Featured). Added `tour_featured_title` / `tour_featured_text` and `tour_creds_title` / `tour_creds_text`. The tour now walks calendar → Connect (assistant vs channel) → Featured → API key strip → Channels (publishing, not assistants) → Add Channel. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Auth: Sign in and Create account on the form

**i18n +1 net.** Dropped the header pill keys (`login`, `google`, `apple`, `farcaster`) and the two-step shell keys (`continue_with`, `continue_with_email`). Added form-side mode switch and stacked provider labels (`auth_mode`, `create_account_tab`, `create_one`, `dont_have_an_account`, `already_have_an_account`, `continue_with_farcaster`, `continue_with_wallet`). `continue_with_google` / `continue_with_apple` were already present as aria-labels and are now the visible button text. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only (1817 → 1818).

## Auth: wallet login is not billing, phone email waits behind a button

**i18n +1, gates billingEnabled 60 → 55.** Continue with Wallet followed Stripe, so hosted PostQueen showed it. `WALLET_LOGIN` is now its own opt-in; login and register no longer read `billingEnabled` to mount the Solana button. On viewports below `lg`, email + password (and organization on sign-up) sit behind Continue with email, with Back in the header; desktop still shows the fields on the same screen. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` and `gates.txt`.

## Auth: polish the side screens and phone chrome

**i18n +2.** Added `forgot_password_subtitle` and `choose_a_new_password` so forgot / reset match the Sign in heading style. Phone email step hides the Sign in | Create account tabs (Back and the footer sentence do that job) and the provider screen hides the footer sentence (the tabs do that job). `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

## Auth: one screen on every viewport

**i18n -1 (`continue_with_email`).** Phone no longer hides email behind Continue with email. Sign in and Create account show Google (then Apple when `APPLE_CLIENT_ID` is set), or, then email and password on one screen. OTP still replaces only the email block. `DISABLE_REGISTRATION` hides the Create account tab and footer sentence. `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

## Connect: recategorize by what the thing is

**i18n +4 net.** Dropped Assistants and Build as destinations (`connect_nav_assistants`, `connect_hub_assistants*`, `connect_nav_build`, `connect_hub_build*`, `connect_nav_developers`, `connect_open_developers`, `conn_group_assistants*`, `conn_group_mcp_more*`). Added Bots, Editors, and a Develop rail (`connect_nav_bots`, `connect_nav_editors`, `connect_nav_public_api`, `connect_nav_cli`, `connect_nav_sdk`, `connect_nav_oauth_apps`, `connect_nav_develop`, matching hub/group keys, `connect_open_oauth_apps`).

All leftover order is now Agents, Bots, Chat, Editors, Automation. Coding agents (Claude Code, Codex, Cursor, Grok Build, Muse Code) sit under Agents. Hosted/message bots (OpenClaw, Grok Bot, Hermes, Muse) sit under Bots. VS Code, Windsurf, Zed, Gemini CLI and Any MCP sit under Editors. Public API, CLI, Node SDK and OAuth Apps are left-nav Develop rows, not Build cards. Hub cards dropped the short description; the intro stays on the detail pane. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Connect: usage examples match the surface

**i18n +22 net.** Dropped the shared three-bubble prompts (`conn_ex_list_channels`, `conn_ex_schedule_launch`, `conn_ex_cross_post`, `conn_examples_try`, `conn_bridge_prompt_*`) and the fake Muse/OAuth examples. Each live client now has its own prompt plus a reply or stdout, rendered as chat, a hosted bot thread, an agent panel, or a terminal, matching how you actually use it. Claude Code is `claude` in a session, not `claude mcp list`. The PostQueen CLI shows `integrations:list` JSON and `posts:create`. The Node SDK shows `new PostQueen` plus `integrations()` / `post()`. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Connect: documentation that matches the real setup

**i18n +34 net.** Detail pane intro is full-width under **What this is**, not cramped next to the icon. Chat cards gained per-app pairing keys (WhatsApp QR, BotFather, Slack/Discord plugins) and dropped the generic `conn_chat_step_channel*` pair. Skill bots now install the CLI as its own step. Codex can `codex mcp add`. Gemini verify is `/mcp`. API / CLI / Zapier notes state which surface can generate video, images, or analytics. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Connect: quiet hub cards, Settings exits for Webhooks and RSS

**i18n +1 (`connect_nav_settings`).** Hub cards dropped the MCP / Chat / HTTP / SOON chips that clipped names (ChatGPT in Featured). Method stays on the detail pane next to the title. Zapier and Make keep a muted `Soon` word, not a colored pill. Webhooks and RSS AutoPost left the Automation grid; they are a Settings rail that opens `/settings?tab=webhooks` and `/settings?tab=autopost`. Catalog entries remain for deep links (`?connector=webhooks`). `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Connect: examples are labeled samples, not another How to connect box

**i18n +94 net.** The detail pane treated examples as one more inner well, often a single LinkedIn bubble after eight install steps. Examples now sit above How to connect in a brand-tinted **Examples** frame (not live, N samples). Each card is numbered, titled (`One channel: Instagram`, `One channel: X`, `Several channels`, or `Check the calendar`), tagged with channel chips, and copyable. Chat/bot samples keep You vs product bubbles; WhatsApp uses voice notes, Slack/Discord use @mentions. Dropped `conn_examples_agent_panel` / `conn_examples_bot`. Added per-client `_x` / `_ig` / `_multi` keys plus `conn_examples_*` chrome. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only (1881 → 1975).

## Connect: examples last, after How to connect

**i18n 0.** Same keys. The Examples frame stays visually distinct, but it is the last block on the detail pane: intro, credentials, How to connect, then samples. It no longer sits between the info note and the install steps.

**Method is under the title, not stuck on the logo.** The MCP/Skill/Chat chip on the large icon overlapped the artwork. The icon is clean; method (and Coming soon) sit on a second line under the name.

**Hub credential strip is a card, not one mixed row.** The key sits on its own row with Reveal and Copy key. Copy MCP URL and Copy API header are actions on a second row. The dead `Authorization: KEY` chip is gone; that header is now copyable. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only (`conn_copy_key`, `conn_copy_header`; 1975 → 1977).

## Connect: one Connectors row, automation on the left rail

**i18n -3 (`connect_view_all`, `connect_nav_settings`, `conn_docs_cta`).** The Connectors heading stays. Its one child is labeled Connectors, not All. Agents / Bots / Chat / Editors / Automation left the rail; they remain group headings inside the Connectors panel. n8n, Zapier and Make sit on the rail next to Webhooks and RSS AutoPost. Webhooks and RSS still leave to Settings. `?nav=agents` and friends resolve to Connectors. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Connect: examples are photos, videos and schedules, not changelogs

**i18n 0.** Same keys. Sample prompts dropped GitHub, README, CHANGELOG and PR language. MCP cards ask to make a photo, a short video, or a visual and schedule it. Chat and skill bots attach a photo or video the user already has. n8n / Zapier / Make start from a new photo or video, not a GitHub release.

## Connect: pointer cursor on every control; Copy key left of MCP URL

**i18n +1 (`conn_go_api_keys`).** Tailwind v4 leaves native `cursor: default` on `<button>`, so Copy MCP URL and the other Connect chips did not look clickable. The panel root now sets `[&_button]:cursor-pointer` and `[&_a]:cursor-pointer`, and the shared chip / rail / hub-card classes do the same. Compact hub strip: Reveal stays on the key row; the right chip is **Go to API Keys** and opens Account → API Keys. Copy key moved to the action row, left of Copy MCP URL. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Connect: example replies answer the prompt

**i18n 0.** Same keys. Sample replies were status logs plus product splits (`Claude chat, not Claude Code`, `Enable PostQueen from +`). They now answer the prompt the way the assistant would: terrace photo drafted to Instagram tonight, same visual on three channels Friday, nothing about which Claude product this is. That distinction stays in the intro and How to connect steps.

## Connect: open a card from the top of the pane

**i18n 0.** Hub and detail share one overflow column. Scrolling the marketplace then clicking an agent kept that scrollTop, so Back and the title sat above the fold. `nav` / `picked` now reset the pane with `useLayoutEffect`, same idea as Channels `scrollResetKey`.

## Channels: detail avatar is a circle, like the rail

**i18n 0.** The rail already clipped the Facebook page photo to a circle. The detail header used `rounded-[15px]`, so the same square logo looked like a rounded tile. Channels detail and Analytics detail now use `rounded-full object-cover` and the same round platform badge as the rail.

## Channels: pick several Facebook pages in one Save

**i18n 0.** Configure Your Channel was a radio: one page, then Save, then `inBetweenSteps` was already false so a second page 400ed. Grid and list pickers are checkboxes (Select all / Clear). One POST sends `{ pages: [...] }`; the first page still fills the in-between row, extras get their own channel under the same Facebook (or Instagram / LinkedIn / YouTube / GMB / Tumblr) account. Page photos in that picker are square with a 12px radius, not circles and not stretched rectangles.

## Media library: square tiles, not 4/3 banners

**i18n 0.** The Media page and the composer picker used `aspect-[4/3]`, so a portrait photo sat in a landscape box. Import (third-party) tiles were already square. Both grids now use `aspect-square` and `object-cover`.

## Post preview matches the published crop

**i18n 0.** Instagram preview used a 585px-tall `object-cover` box (Facebook/LinkedIn 280px). A square graphic looked taller and tighter than the live post. Feed previews now measure the file and clamp to 4:5 … 1.91:1 (stories 9:16), the same range Instagram/Facebook actually show.

## Post preview: Instagram is 4:5 recommended, not forced 1:1

**i18n 0.** Square is not Instagram's 2026 default. Meta's feed stills stay native inside **4:5 … 1.91:1** (3:2 stays 3:2; 3:4 crops to 4:5). Unknown/empty cards use **4:5**, not square. A single mp4 publishes as a Reel and the feed card is **4:5** (`object-cover`, same as stills). Carousel slides lock to the first item. Profile-grid 3:4 is a different surface.

## Composer media: corner remove, not three overlay chips

**i18n +1 net.** A 48px attachment cannot hold grab dots, a close chip and an alt/sun control. Hover now leaves the image alone: the whole thumb is the drag handle, and a 16px remove sits on the top-end corner (same hanging-X pattern as the comment composer). Alt text stays in the Media Library ⋯ menu. Dropped `reorder_media` and `media_settings`. Added `copy_debug_json_admin`, `open_link`, `view_post` from the calendar / notification pass that had not updated this baseline. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Analytics empty period is not a reconnect

**i18n +1 (`no_data_in_this_period`).** The channel analytics pane treated a successful empty series the same as a 4xx / revoked token: "This channel needs to be refreshed" plus Refresh Channel. X returns `[]` when there were no tweets in the selected range, so a quiet week looked like a broken OAuth connection. Empty or all-zero series now say there is no data in this period, without the reconnect CTA. Token / 401 / 403 / missing-scope failures still throw so the pane keeps Refresh Channel. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Channels: X options nests Long posts

**i18n +7.** Channels → X treated “X options” and “Verified” as two sibling tiles, so the row did not read as a child of the accordion. They now share one `pqPop` card: collapsed is a single control, expanded shows the child inset (`pqThird`, title-aligned indent, `pqLine` divider). The stored flag is still `title: "Verified"` (composer 280 vs 4000). Visible copy is **Long posts** / **X Premium character limit** — not the blue check, and not “Applies to every post on this channel.” Edit still POSTs the same JSON. Facebook / Instagram / Threads / YouTube keep returning `null` from `PublishingOptions` when `additionalSettings` is empty. Channel list selected name is semibold; empty-list hint matches settings row size. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` only.

## Analytics: workspace charts and post-performance copy

**i18n +17 net.** Added the channel-mix, daily-chart, weekday, engagement-mix, follower, metric-availability, and workspace chart-hint keys used by the new analytics dashboard. Removed the superseded generic `summary`, `no_top_posts_hint`, and `no_post_performance_hint` keys. This is an intentional copy-set change for the analytics workspace and responsive post-performance views. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Analytics: unknown metrics are visually absent

**i18n -1 (`metric_not_available`).** A dot labeled “Not available” still rendered a visible value for an unknown metric. Missing post fields now leave the table cell empty and mobile omits the metric chip, matching the analytics contract: null is unknown, never a dash or a synthetic zero. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Analytics: channel charts keep provider meaning

**i18n -5 (`engagement`, `followers`, `workspace_engagement_hint`, `workspace_followers_hint`, `workspace_impressions_hint`).** Removed the all-channel chart merger because it added unlike provider metrics by English-label regex: YouTube subscriber losses increased “Followers”, and views plus reach could double-count “Impressions”. Channel drill-down still shows each provider’s real day-by-day series and metric label; the all-channel view stays on comparable post snapshots. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Composer: date picker is the when-to-post control

**i18n -6 (`next_available`, `next_available_hint`, `post_now_hint`, `set_date_and_time`, `set_date_and_time_hint`, `when_to_post`).** Create Post footer went back to the date/time picker. Next available / Post now / Set date and time was a mode menu that hid the calendar. Post Now stays on the Schedule split. Header Create Post still opens on `find-slot`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Composer Copilot: warmer placeholder, smaller chips

**i18n +1 −1 (`share_with_the_world` in, unused `write_something` out).** Create Post → AI Copilot input placeholder is “What do you want to share with the world?” instead of “Write something …”. A new key so locale JSON still saying “write something” cannot override it. Quick Edits chips are 28px; the textarea is 72px. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Connect: MCP URL, not a marketplace listing

**i18n 0.** Same keys. Claude, ChatGPT, Grok, Cursor, VS Code and Windsurf How to connect copy now says PostQueen is not in those directories/stores. You paste the MCP URL (or JSON / CLI). Claude is one account add, not a separate Desktop vs claude.ai install. Claude's UI still labels that dialog Add custom connector; that is Anthropic's name for a remote MCP server, not a listing we published.

## Auth Insights showcase, calendar draft drops, Copilot rail v3.6.57

**i18n +2 −1 (`connections_sub`, `write_something` in; unused `share_with_the_world` out).** Auth login/register right panel is a live Insights still (3 top posts, engagement mix on one line) at 55% width with `min-h-dvh` shell. Copilot rail reuses `write_something` placeholder and adds `connections_sub` under the Connections card. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Scrollbars: one visible style everywhere

**No baseline change.** The design's 4px thumb at 14–16% ink was too faint to tell a pane scrolls, and fifteen components still carried `tailwind-scrollbar` classes (`scrollbar scrollbar-thumb-* scrollbar-track-*`). Those set `scrollbar-color`, which in Chromium turns off the global `::-webkit-scrollbar` rules and shows a native bar with a `pqBorder` thumb that is nearly invisible in light. The classes are gone, so every pane uses the one rule in `global.css`: a 6px thumb inset in a 12px transparent track, `--scrollThumb` 28% light / 24% dark, `--scrollThumbHover` 44% / 38%. The calendar cell's 4px lane keeps its width and takes the same ink. The rail's nav lane hides its bar only when collapsed to 60px; expanded, a short window clips the nav above the pinned footer and the bar is the only sign it scrolls.

## A post in flight says Publishing, not Published

**i18n +1 (`publishing`).** `displayPostState` mapped any `QUEUE` slot whose publish time had passed to `PUBLISHED`, so a card claimed the post was live while the row was still `QUEUE` and, for a rejected post, seconds away from `ERROR`. That guess is wrong for every provider that publishes asynchronously: TikTok's `post()` returns `pending` with a publish id and the workflow then polls `checkPostStatus`, so "the clock passed" and "the platform confirmed it" can be minutes apart, or never converge. Past-due `QUEUE` now reads `PUBLISHING` — a display-only state (`DisplayState = State | 'PUBLISHING'`), not a `State` the API, the drag payload or the Prisma enum ever sees. Month, week, day and list cards plus the posts panel name it; the green Published badge, its `usePublishedOnHeader` measurement and `canEdit` still key off the real `PUBLISHED`, and the drag dialog still offers republish for past `QUEUE` because that decision is unchanged. The chip is static: no new indefinite animation, so `loops` stays empty. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## TikTok asks the platform what it may offer

**i18n +5 (`tiktok_privacy_required`, `tiktok_privacy_options_failed`, `tiktok_privacy_none`, `tiktok_privacy_none_with_branded`, `tiktok_disabled_on_account`).** The composer's "Who can see this video?" offered a fixed list of four privacy levels and preselected Public to everyone. It now offers exactly what `/v2/post/publish/creator_info/query` returns for the connected account, with nothing preselected. Measured against a live token, a private account answers `['FOLLOWER_OF_CREATOR','MUTUAL_FOLLOW_FRIENDS','SELF_ONLY']` — so the old list was offering a level the platform refuses, and TikTok's Content Sharing Guidelines require the control to be built from that response and the creator to choose rather than inherit a default. The same response carries `duet_disabled` / `stitch_disabled` / `comment_disabled`, which now disable and clear those checkboxes with a line naming why, instead of sending a value the account has turned off. Branded content removes SELF_ONLY, the pair TikTok answers `privacy_level_option_mismatch` for. A failed lookup shows the failure and a retry rather than guessing a list; the loading state is one `Skeleton` per row of the control it replaces. `UPLOAD` keeps an inert `SELF_ONLY` because TikTok discards privacy there while `TikTokDto` keeps the field required for existing API clients, and only the UPLOAD → DIRECT_POST transition clears it. Server side, `creatorInfo()` replaces the unused `maxVideoLength()` on the same endpoint. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## One source for whether a channel can comment

**i18n +1 (`comments_cannot_be_published_on`).** "Can this channel publish a comment" was answered in two places that had drifted: a `comments` argument hand-written in each provider's composer component, and `!!provider.comment` on the server, which is what the post workflow's `isCommentable` acts on. Measured, not assumed: thirteen providers implement no `comment()`, four of them declare `comments: false` client-side (mewe, pinterest, tumblr, youtube) and seven do not (dev.to, dribbble, gmb, hashnode, listmonk, medium, wordpress) — so for those seven the composer offered extra parts that the workflow then dropped, in the per-channel tab and not only in global mode. `/integrations/list` now carries `canComment: !!findIntegration?.comment` beside `stripLinks`, derived from the provider exactly as the other capability flags are, and the composer treats it as authoritative for the boolean case. `'no-media'` stays with the provider: it restricts media *within* a comment and the server has no equivalent. Global mode still allows the part — the same comment is going to the channels that can take it — and `information.component.tsx` names the ones that cannot, mirroring its own "Links will be removed from" line and painting the pill invalid the same way. It keys off the existing `variant="comment"` prop, so no part counting was needed. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The scrollbar plugin follows its classes out

**No baseline change.** `tailwind-scrollbar` stayed in `plugins` after the fifteen components that used it lost their `scrollbar scrollbar-thumb-* scrollbar-track-*` classes, so it was generating CSS nothing could match. Rendering `global.css` through PostCSS with the plugin and without it — same input, same source scan — differs by 923 bytes and only there: a `.scrollbar` rule; the plugin's `scrollbar-thumb-pqBorder` / `scrollbar-track-pqInner`, which Tailwind 4.3 now ships natively and which the plugin was shadowing, both of them emitted only because `posts-list-see-all.spec.ts` names the old class string in the `doesNotMatch` that guards its return; and `@layer base { * { scrollbar-color: initial; scrollbar-width: initial } }`. That last one never reached anything: the only `scrollbar-color` in the built sheet is our own `@supports not selector(::-webkit-scrollbar)` rule on `body, body *`, unlayered, so it outranks a `*` in `base` and already covers every element that could have inherited. The package and its one transitive dependency (`prism-react-renderer`, imported nowhere) are out of `package.json` and the lockfile; `pnpm install --lockfile-only` keeps that diff to the 27 lines the two packages own, where `pnpm remove` also rewrites the `@postqueen/wallets` peer hash. `scripts/ui-migration-check.sh` clean on all six checks, 556 specs green.

## X asks what this account subscribes to

**i18n +1 (`x_premium_only_settings`).** The composer offered "Subscribers" and "Verified accounts" as reply audiences and Article (long-form) as a post type to every X channel, though all three need an X Premium subscription. The refusal only landed at publish time, which is the same bug shape TikTok's privacy list had. `verified` cannot decide it: it is true for blue, business and government alike, while these are subscription features, so it says yes to accounts X refuses and no to accounts X allows. `subscription_type` does decide it, and X returns the real value only for the authenticated user, which is whose token the lookup uses. Measured against the live production token on 2026-09-18, the connected account answers `verified: true`, `verified_type: 'blue'`, `subscription_type: 'Premium'`; X documents `None` / `Basic` / `Premium` / `PremiumPlus`. `subscriptionInfo()` on the provider rides the existing `/integrations/function` dispatch, so no endpoint was added and the `api` list is unchanged. The gate is deliberately one-directional and the inverse of TikTok's: only a platform answer of exactly `None` removes anything, and loading, a failed lookup, a paid tier or a value this code has not seen all leave the full list standing, because the only thing this answer can do is take options away and hiding a capability from someone who pays for it is the worse failure. When it does apply, a withdrawn choice is cleared rather than left to be submitted, the same way TikTok clears a privacy level it withdrew, and one `FormSection` names why the options are missing. Not screenshotted against the prototype: with the only connected X account on Premium the rendered surface is unchanged, and the trimmed state needs a non-subscribing account to photograph honestly. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The Auto Plug post field stops collapsing

**No baseline change.** The plug dialog's "Message content to plug" field painted at its full 110px and then shrank to one line, leaving too little room to write the post it exists for. The cause is not in this repo's CSS: `CopilotTextarea` renders a Slate `Editable`, and while a placeholder is showing — exactly the state the dialog opens in — `placeHolderResizeHandler` in slate-react measures that placeholder and writes its height back as an **inline** `style.minHeight`. An inline declaration beats any stylesheet rule that is not important, so the plain `min-h-[110px]` won the first paint and lost the second. Measured in Chrome against the real built stylesheet, with the class list `BaseCopilotTextarea` actually composes through `twMerge` and Slate's inline style in place: 41.69px before, 110px after. The fix is the `!` the other two `CopilotTextarea` call sites already carry (`autopost.tsx`, `signatures.component.tsx`), and `plug.spec.ts` now guards the important form rather than the plain one that could never win. `scripts/ui-migration-check.sh` clean on all six checks, 563 specs green.

## AI Copilot threads survive a restart

**api −1 +2 (`/copilot/${idToSet}/list` out; `/copilot/${routeId}/state`, `/copilot/${threadId}/state` in).** A reopened Copilot chat was replayed from the CopilotKit runtime's process memory, so a backend restart or a second instance emptied it, and the frontend's own reload wrote into a messages context CopilotKit 1.66 no longer reads. The runtime now gets a runner that answers `connect` from Mastra memory (text, tool calls and tool results, so the Post Preview cards come back), and the frontend reload is gone with its `/copilot/:thread/list` call (the route itself stays for API clients). The channels selected while chatting are kept beside the thread (`GET`/`POST /copilot/:thread/state`, thread metadata) and restored against the live channel list, so a deleted channel drops out instead of breaking the page. A fresh chat moves from `/agents/new` to `/agents/<id>` after its first reply and the Chats rail refreshes until Mastra has named it; untitled threads (the ones a failed first run leaves behind) no longer paint blank rows. `scripts/ui-migration-check.sh --update` wrote `api.txt`.

## AI Copilot: the Post Preview card acts on its own

**i18n +25 −3 (`open_composer`, `opening_composer`, `copilot_will_schedule` out; `draft_scheduled_for`, `draft_posted_now`, `draft_saved_as_draft`, `draft_saved_from_composer`, `edit_in_composer`, `next_free_slot`, `schedule_next_free_slot`, `schedule_all`, `n_posts_waiting`, `checking_channel_rules`, `draft_needs_a_fix`, `draft_from_earlier_session`, `more_options` and the `copilot_step_*` labels in).** The card the agent shows before scheduling used to hold the run open until a button was pressed, and its buttons went back through the model, which re-emitted the draft to schedule it. Now `manualPosting` is a plain tool: the app validates the draft with `/posts/valid`, hands the model `shown` or the errors to fix, and the run continues. Schedule, Post now, Save as draft and Edit in Create Post act straight on `/posts`, the way the composer does, so what the card shows is what gets saved; typing "post it now" goes through `publishFromCard`, the same path, and only after the person has replied since the card appeared. Outcomes are kept beside the thread and come back on a reload. Every backend tool call is a quiet one-line step. Owner-requested divergence from the prototype: the design lists drafts as compact rows with one "Open the composer" button; the card here draws the channel's real Post Preview (rows sharing a date and text are one group with its channels stacked; the first group opens on its preview, the rest fold to the design's row) because the owner asked for correct previews on the card. `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

## AI Copilot: one prompt, built per request

**No api, i18n, route, gate or loop change.** The agent's instructions are now sectioned (identity, current state, conversation style, copywriting craft, platform playbook, content format, media, the standing rules kept verbatim, and the workflow for the surface in use: the Copilot page, Create Post, or an MCP client). The current state is real: the channels selected in the Channels column, the user's timezone and app language travel as CopilotKit `properties.pq` and are printed into the prompt, so the `[--integrations--]` block that was glued onto every message is gone (old transcripts still hide it at render). The Post Preview outcomes go along as a readable, so a scheduled card is not recreated. The demo working memory (`proverbs`, shared across the organization) is off. The image tool takes an optional style and orientation and expands the brief into a render prompt, the same path as AI Image in the composer.

## Create Post's AI Copilot runs on the same agent, with Apply and Undo

**i18n +3 (`suggestion_applied`, `undo`, `apply_again`); `assistant_initial_message` in `en` re-aligned with the code's own fallback (it still said Copilot cannot generate images).** The rail rode the layout-level `/copilot/chat` provider: bare gpt-4.1, no server prompt (the client `instructions` string stopped being transported in CopilotKit 1.66), no thread, so every post ever opened in a session shared one conversation. Create Post now mounts its own provider on `/copilot/agent` with a thread per composer, `surface: composer` and the selected channels in `properties.pq`; the server prompt has a composer workflow and the tool set shrinks to the platform rules and URL upload. `setPosts`, which overwrote the editor silently, is replaced by `suggestPost`: a quick edit applies at once and its card offers Undo, a free-form request waits for Apply, and any card can be applied again later. The chips send their label in the person's language plus a `[quick-edit:kind]` marker the prompt keys the rewrite rules on (the marker is stripped from the bubble; the emoji follows the kind, so it no longer disappears outside English). The rail's textarea grows like the page's. `scripts/ui-migration-check.sh --update` wrote `i18n.txt`.

## A draft reopens with the Copilot chat it was written with

**No api, i18n, route, gate or loop change.** The composer's Copilot thread id rides on the post's provider `settings` JSON as `pq_ai_thread`, the way `pq_notify` does (no schema change), written only once the chat was used and never for Sets or the standalone JSON mode. Opening the draft or scheduled post again mounts the composer on that thread, so the messages and the suggestion cards come back; the Phase 2 ownership check keeps another organization's id out.

## Copilot cards measured against the live model

**i18n +4 (`draft_could_not_be_fixed`, `draft_redone`, `unknown_channel`, `copilot_step_card`).** The first run against a real key found the model writing the post in chat instead of drawing a Post Preview card, and then, once the prompt led it to the card, looping on the same validation error more than twenty times. Both were ours. The card rule sat at the end of a 9 KB prompt under a style line that said "give one best draft", which reads as chat text; the surface workflow now opens the prompt and says post text is never written in chat. The loop was the tool schema: an open `object` parameter reaches the model as `additionalProperties: false` after the runtime's schema round trip, so `settings` could only ever be `{}` or null and X's required `who_can_reply_post` could never be sent. Settings travel as a JSON string now, `/posts/valid` names the missing key, the X DTO's schema says the field is required with `everyone` as its default, the card stops after three invalid tries and tells the model to ask, and the agent has a step cap. Attempts the model redid fold to one step line instead of stacking full cards. Three more things the pass caught: the shared preview text could not wrap (`whitespace-pre` was emitted after `text-wrap` and Chrome treats the former as a shorthand that sets `text-wrap-mode: nowrap`; `pre-wrap` is the intent), the channel selection could be lost to Mastra's title write (it is now written as soon as the thread has an id and again when the title lands, like the card outcomes), and CopilotKit 1.66's inspector button, on by default on localhost, drew its own product announcement over the header (`enableInspector={false}` on every mount). Cards from an earlier chat name their channel from the full list, not the current selection, and a dateless card opens the composer on the next free slot. Verified in a headless Chrome against the local backend with the production key: draft to card in about five seconds, Save as draft, Schedule, Edit in Create Post with cancel, typed "taslak olarak kaydet", a Turkish request answered in Turkish, the composer's Shorten chip with Undo and a free request with Apply, streaming in 41 chunks, and the page at 420 / 900 / 1440 in both themes and Arabic RTL. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Copilot images: one card on both surfaces, changed in place

**i18n +14 (`orientation`, `orientation_square`, `orientation_portrait`, `orientation_landscape`, `generating_image`, `use_in_this_post`, `add_to_card`, `added_to_card`, `regenerate`, `change_image`, `add_image`, `remove_image`, `copilot_step_card_image`, `ai_generation_cancelled`); gates `billingEnabled` 55 → 59.** Before this, both Copilot surfaces could only make a square image, the composer's rail attached it silently with nothing on screen while it generated, the Copilot page's toolbar image landed in the input's chips as a path the model could not turn into an attachment (it needs the media id), and changing a card's picture meant drawing a whole new card. Now `/media/generate-image-with-prompt` takes a DTO with `orientation`, the AI Image modal offers Square / Portrait / Landscape preselected from the first selected channel's provider meta (`withProvider({ imageOrientation })`, one line per platform, read through `imageOrientationForPlatforms`) and shows the credit counter under billing the way the video modal does, which is where the extra `billingEnabled` reads come from (the toolbar button now opens through the same `useAiImageModal` hook as the card menu, so the gate is read in one place). One `useGenerateImage` hook makes the route call for the modal, the rail's tool and the Copilot page's card, and sorts no credits, a dismissed billing dialog and a failure body into reasons the caller shows as translated copy. One shared `GeneratedMediaCard` shows the brief, the shape and the image at its real aspect, with Use in this post or Add to card, Undo, Apply again and Regenerate: in the composer `generateImageForPost` renders it and takes `apply` (attach at once when the person asked for that; Undo restores the item's media), and on the Copilot page `generateImageTool`'s step is the same card. Changing a card's image is in place: the new `attachToCard` tool (and the card menu's Change image / Remove image, through the same modal) writes the attachments to a separate `media` field of the thread state, never into the outcome slot whose presence marks a group as done, the card overlays them after grouping so its saved outcomes keep their keys, and the registry rewrites the card's groups so a later typed "post it now" publishes what the card shows. `[--Media--]` markers carry `[id:<media id>]`. Measured live: the composer attaches a landscape image for X with Undo, a "show me first" image waits for Use, "change the image" on the Copilot page swaps the picture on the one card (`generateImageTool` then `attachToCard`), the menu removes and regenerates it with Landscape preselected, and a reload keeps the last image. `scripts/ui-migration-check.sh --update` changed `i18n.txt` and `gates.txt`.

## Video generation as a job, posters for every video, uploads you can see land

**api `-/media/generate-video`, `+/media/generate-video/start`, `+/media/generate-video/status/${jobId}`, `+/media/information`; i18n +6 (`generating_video`, `video_ready`, `video_result_expired`, `video_generation_unavailable`, `video_generation_cancelled`, `copilot_step_video_options`).** The toolbar's Generate video held one request open for the minutes a provider takes (proxies cut it, a reload lost it, the credit was spent either way), the Copilot page's `generateVideoTool` started a workflow the model was then told to poll with `videoStatusTool` (twelve steps cannot cover a thirty-minute job), the composer's rail had no video at all, and a finished video was saved with no thumbnail, so its tile, chip and calendar entry sat grey until playback; uploaded videos had the same grey frame, and the media grid showed nothing of a file on its way in. Now the app uses the async path the MCP tools already had: `POST /media/generate-video/start` returns a job id and `GET /media/generate-video/status/:jobId` answers it (both take the organization; the status route checks the job id prefix), `useStartVideo` and `useVideoJob` make the two calls, and `useVideoJobResult` follows a job to its end, polling every five seconds while it is pending and giving the video a poster before it hands it over. One `VideoJobCard` (the `GeneratedMediaCard` with `kind="video"`, counting minutes) is drawn by the composer's new `generateVideoForPost` (Use in this post, or attached on arrival when the person asked for that, with Undo), by the Copilot page for `generateVideoTool`'s step (Add to card through `attachToCard`), and behind the toolbar button, which spins until the video lands and is attached. In the app the model gets no `videoStatusTool` at all (`uiTools`), the composer gets `generateVideoOptions` and `videoFunctionTool`, and the prompt says one job per request, never poll. The tools themselves were straightened out: `generateVideoOptions` names `videoFunctionTool` instead of a tool that does not exist, returns `identifier`, `title`, `description` and `trial`, and no longer logs to stdout; `videoFunctionTool` takes `params`; the Seedance and slides params carry descriptions; the slides form gets the prompt field it registered but never showed. Posters: `captureVideoPoster` (shared helper) draws one frame the way the thumbnail picker does and `useSaveVideoPoster` saves it through `upload-simple` with `preventSave` and `/media/information` (which is where the new api entry comes from; the picker's own call is written through a differently named fetch the scanner does not see); it runs on every uploaded video in `useUppyUploader` before `onUploadSuccess` and on every finished job. `VideoFrame`, `VideoOrImage` and `PreviewMediaFrame` take a `poster`, every provider preview and the media grid and chips pass the thumbnail, the card attachments and `postsPayload` carry it to the post, and `saveFile` writes `type: 'video'` for a video extension. The local uploads route answers byte ranges (206, 416, `Accept-Ranges`) so a seek or a poster capture on a self-hosted clip no longer downloads the whole file. The media grids draw an `UploadingTile` per file on its way in (skeleton frame, percentage, file name) from Uppy's own events, cleared once the list has been refetched, and the empty state waits for uploads too. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Post operations from the Copilot: comment delays, Update post cards, delete from the card only

**api `+/posts/${id}` (GET), `+/posts/${current.group}` (DELETE), `+/posts/group/${current.group}` (the edit path); i18n +17 (`post_deleted`, `draft_changes_saved`, `comment_delay_after`, `delay_undone`, `post_state_scheduled`, `post_state_draft`, `post_state_published`, `post_state_error`, `republish_confirm`, `publish_again`, `already_published`, `copilot_step_post`, `post_no_longer_exists`, `post_delete_failed`, `only_existing_post`, `post_date_passed`, and `update_post`, which existed in the bundle but was never behind a `t()` call; `save_changes` / `delete_post` are reused).** The Copilot could draft, schedule and change settings but not the rest of what a person does with a post: a comment could not wait after the post (both the card's payload and the MCP schedule tool sent `delay: 0`), an existing post could not be changed from chat (the prompt still spoke of a "modal with populated content" that never existed, and `manualPosting` refused existing posts), and deleting had no path at all. Now `manualPosting` rows take `posts[].delay` (minutes, never on the first item) and an optional `existing` root post id; `groupDraftItems` carries the delay and keeps an updating row on its own; `postsPayload` sends `delay` and, for an existing post, the server's row ids by thread index, read at the moment of the action (`readExisting`, `GET /posts/:id`) because the group rotates on every save. The card comes up as Update post with the post's state and date, Save changes (`type: 'update'`, which keeps the post's date: the queue reads the date it was started with, so a moved date is a schedule), Schedule, Post now and Save as draft in the menu, and Delete post at the bottom of the menu, behind the same confirmation the calendar asks (`DELETE /posts/:group` with the group read just before). Publishing a published post again asks first and then sends `republish`; scheduling an existing post at a date that has passed is refused rather than published at once. Edit in Create Post on such a card opens the calendar's edit path (`/posts/group/:group` under `ExistingDataContextProvider`) so saving changes the post rather than making a second one, and a stored media entry keeps its poster and alt text through an update. The group key hashes a delay only when there is one, so every outcome saved on a card drawn before delays existed keeps its key. `publishFromCard` takes `update`; delete is never a typed action, and the new `showPostCard` tool puts an existing post on such a card so the person can act on it. The composer's `setCommentDelay` sets the wait through the store like the clock button does, with an Undo card, and a `delays` readable shows the model the current waits; `suggestPost` no longer ends the run (`followUp: false`), since "add a comment and delay it" is two tools in one turn and the live run showed the second one never came, the prompt keeps the spoken reply to one sentence instead. Backend: `postReadTool` returns one post in full (thread items with ids, media, delays), the MCP schedule tool takes `postsAndComments[].delay` and asks `PostsService.assertPostsQuota` (the same monthly count `POST /posts`' policy makes, which that tool bypassed) before creating rows. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Image Text Slides assembled by ffmpeg, Transloadit gone

**api `-/media/save-media`; no i18n, route, gate or loop change.** Transloadit was left doing one thing: joining the Image Text Slides generator's pictures, narration and captions into a video, and because its keys were never set in production the generator did not even show. Its other role, the browser-side uploader, had been off since uploads started going through `/media/upload-server`. Now the slides are assembled by the ffmpeg on the image (`FfmpegService`, one place for probing, scaling, posters and this assembly): each slide's picture is fitted into the frame, its narration starts half a second in, slides cross-fade, and the captions are burned in centred from a small ASS script, so nothing leaves the container and there is nothing to pay for. A generator can now answer with a rendered file (`VideoOutput`), which `generateVideo` moves into storage the way an uploaded file goes and then deletes with its directory; the narration clips are no longer uploaded to storage on the way (they were only ever put there for Transloadit to fetch, and stayed as orphans). Transloadit is removed whole: the two packages, `TRANSLOADIT_*` in `.env.example`, the `transloadit` strategy in the Uppy helper and its variable on the three layouts, the assembly branch in `useUppyUploader`, and `POST /media/save-media`, which only that branch called; the `subtitle` package went with the SRT it wrote. `Dockerfile.dev` installs `ffmpeg` and `fonts-dejavu-core` (with `--no-install-recommends` libass brings no font of its own). Checked by rendering: a 1080x1920 and a 1920x1080 sample from three pictures and three clips, h264 / yuv420p / aac 48 kHz, fast start, 9 s for 4 + 3 + 3 s slides with two half-second fades, caption centred and wrapped, the cross-fade frame blending both slides. `scripts/ui-migration-check.sh --update` changed `api.txt`.

## Uploaded video normalized in the background, .mov accepted

**i18n +3 (`processing`, `could_not_optimize_file`, `could_not_convert_file`); no api change (the status poll lives in the shared Uppy helper, outside the scanner's tree); no route, gate or loop change.** A video went into the library exactly as it came off the phone: HEVC, 4K, 120 fps, rotated by a metadata tag, HDR, or with the moov atom at the end, and each of those failed on one platform or another at publish time, days after the upload; a `.mov` was refused outright. Now every uploaded video is normalized by the orchestrator with the ffmpeg on the image: probe, then the least that makes it compliant (nothing, a remux that only fixes the container, or a transcode to h264 / yuv420p / aac at 1080p or less, upright, tone-mapped from HDR), then a poster cut on the server. The row carries `status` (`ready`, `processing`, `failed`) and `processingError`; the upload routes answer a video with `processing`, a `processing` row is kept out of the media list, and `GET /media/:id/status` (also on the public API and reported by the MCP upload tool) says when it is done. The Uppy helper's `WaitForMediaProcessing` post-processor holds the upload open until then, writes the final row back onto the file so `complete` sees the new path and poster, and never rejects (a rejected post-processor fires Uppy's `error`, on which the uploader drops the whole batch): an mp4 that could not be converted is used as it came with a notice, a `.mov` that could not be converted is failed with the reason. The media grid's upload tile shows "Processing" once the bytes are in. A re-encoded file gets a new key (the uploads route serves objects as immutable) and the original is removed; a post made while its video was still converting reads the live row at publish time. The work runs on its own `media` task queue, one at a time by default (`MEDIA_PROCESSING_CONCURRENCY`), heartbeating the stage, with one retry from the download on a dead worker and none for a file ffmpeg gave up on. Generated videos (Seedance, slides) go through the same probe and poster before they are saved. Known and accepted: a retry between the upload of the converted file and the row update leaves the first attempt's objects behind, and a row deleted while it is still converting gets its converted file uploaded before the deletion is seen; both are orphan objects, never a wrong row. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Farcaster signs in through Neynar managed signers (upstream sync)

**api +2 (`/auth/farcaster/signer`, `/auth/oauth/FARCASTER`); i18n +6 (`farcaster_approval_timeout`, `farcaster_copy_link`, `farcaster_scan_instructions`, `farcaster_signer_failed`, `farcaster_signer_revoked`, `farcaster_waiting_for_approval`).** Neynar retired Sign In With Neynar, so the hosted popup behind the Farcaster login button and the Farcaster channel connect no longer completed. Upstream's replacement (`2c2f788e`, `03fab81a`, `16517c21`, `8ce68f1a`) is taken in the September upstream sync: the backend creates a Neynar managed signer and renders its approval link as a QR, and the frontend polls `/auth/farcaster/signer` and then fetches the login state nonce from `/auth/oauth/FARCASTER`, which is where the two api entries come from. The login button keeps the redesign's `oauthButtonClass` and "Continue with Farcaster" label; the approval view opens in the shared modal (the auth layout now mounts the `ModalManager` and `Toaster`, which it had neither of), with the shared `Spinner` and a Copy Farcaster link button, and the channel-connect view is `max-w-[500px]` rather than a fixed 500px so it fits the full-screen modal on phones. `@neynar/react` and `nayner.auth.button.tsx` are gone. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Hashnode: the endpoint that moved and the Pro plan it now needs

**i18n +1 (`guide_hashnode_req`); no api, route, gate or loop change.** `gql.hashnode.com` now answers every request with a 301 to Hashnode's announcement page, so connecting a Hashnode channel always ended in "Invalid credentials" whatever the token. The provider calls `https://gql-beta.hashnode.com`, the endpoint Hashnode's own API reference names (github.com/Hashnode/gql-skill), through one constant, and publishes with the input that endpoint takes (`tags: [{ slug, name }]` resolved from the stored tag, `coverImage` instead of `coverImageOptions`, both checked against the live schema). Since 2026-05-13 Hashnode serves API calls only for publications on its Pro plan (hashnode.com/changelog/2026-05-13-graphql-api-paid-access), and it reports that and a rejected token as HTTP 200 with an `errors` array: connect now tells a wrong token, a missing plan and an unreachable API apart, a publish without the plan fails with Hashnode's own upgrade message instead of a TypeError, and one the schema rejects (HTTP 400) names the field instead of "Unknown Error". The connect step says the plan is required before anyone goes to fetch a token. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## TikTok video length checked in the composer

**i18n +1 (`tiktok_video_too_long`); no api, route, gate or loop change.** TikTok's content sharing guidelines make an integrator check the video against the creator's `max_video_post_duration_sec` before posting. The composer already fetched that number from `creator_info` and never used it, so a video longer than the account may post was scheduled and then refused at publish time. The TikTok settings now read the attached video's length from its metadata in the browser (a stored video has no duration on the server) and, for Direct Post, say how long it is and what the account allows when it is over. Upload mode is left alone, since the creator finishes that post in TikTok, where it can be trimmed. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Google Business offers get their dates, Call is sent, Get Offer retired

**i18n +1 (`title`, which was already in every locale's bundle but behind no `t()` call); no api, route, gate or loop change.** Google reads the dates of an offer, like those of an event, from `event` (title and schedule), and offers were sent without one. The Offer section now asks for a title and a start and end date (the same date inputs the Event section uses, and the same `eventTitle` / `eventStartDate` / `eventEndDate` settings), and the server requires them for new offers and events; an offer stored before this publishes as it did. The Call to Action choice and its URL are hidden on an offer, since Google ignores a button there and shows its own. Get Offer, which Google deprecated, is no longer offered; a post stored with it still validates and is sent as Learn more with the same link. A Call button is now actually sent (without a URL, as Google requires); before, the server dropped any button without a URL, so Call never reached Google. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Connect guides and agent setup steps checked against the vendors

**i18n +29 −2; gates `billingEnabled` 59 → 61 (the Telegram fallback below tells the hosted service from a self-hosted one).** Channel guides: `guide_tiktok_business`, `guide_linkedin`, `guide_threads`, `guide_tumblr` (those tiles fell back to the generic text), `guide_mastodon_req`, and `telegram_unavailable` for the hosted service when `TELEGRAM_BOT_NAME` is not set; a self-hosted instance reuses `feature_setup_admin` / `feature_setup_member` there instead of rendering "Please add @" with an empty handle. Agent panel: a Claude Cowork card (`conn_claude_cowork_*`, 15 keys; same custom connector as Claude, Pro, Max, Team and Enterprise), `conn_openclaw_step_mcp(_detail)` and `conn_hermes_step_mcp(_detail)` for their native MCP clients, and Codex now leads with `codex mcp add` (`conn_codex_step_add(_detail)`, `conn_codex_step_cli(_detail)` for the sandbox note) in place of `conn_codex_step_mcp(_detail)`. ChatGPT points at Security and login and chatgpt.com/plugins (the App Directory became the Plugin Directory on 2026-07-09), Windsurf is shown as Devin Desktop with `devin mcp add` and `~/.config/devin/mcp_config.json`, Gemini uses `url` with `type: "http"`, Zed's note says OAuth starts only on a 401, Grok drops the unverified mobile menu paths, and Grok Bot takes the bare URL in chat and the key in its secure prompt. The en bundle held August copies of the edited catalog keys, which win over the `t()` fallback at runtime, so those values were brought in line. `scripts/ui-migration-check.sh --update` wrote `i18n.txt` and `gates.txt`.

## The Medium channel is removed

**i18n −3 (`guide_medium`, `guide_medium_req`, `guide_medium_f_key`); no api, route, gate or loop change.** Medium's API is unsupported and archived, and Medium issues no new integration tokens, so the channel could only ever be connected by someone who already held one. It is removed whole rather than hidden: `MediumProvider` and its entry in `socialIntegrationList` (which also takes away the `medium` Temporal task queue), `MediumSettingsDto` and its line in `AllProvidersSettings` / `allProviders`, the composer's `providers/medium/` folder (settings, publications picker, the unused Charter fonts and the settings spec), its row in `show.all.providers.tsx`, the Add Channel guide and its three keys, the display order, the two name maps, the platform icon and the README logo. YouTube's tag field was `MediumTags` borrowed from that folder; it moves to `youtube/youtube.tags.tsx` as `YoutubeTags` unchanged, with its `.medium-tags` rules in `global.css` renamed to `.youtube-tags`. No migration: there are no users, and an `Integration` row with `providerIdentifier: 'medium'` is not expected to exist. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Video clipping, ported from upstream without a processor

**i18n +1 (`plan_n_clipping_minutes`); no api, route, gate or loop change.** Upstream's YouTube clipping (`9aad99cd`, `f5d83b19`, `c7405ff9`; see "Clipping" in `docs/upstream-sync.md`) arrives with its tables, its `clipping_minutes` credit type, the `/clipping` routes, the MCP tools and the `ui://postqueen/clipping` widget, but no processor to run its jobs, so it is off everywhere. The only frontend surface is the plan cards: Billing (`plan_n_clipping_minutes`) and checkout (`billing_clipping_minutes_per_month`, reached through `t(feature.key)` and so not in the scanned list) add a clipping-minutes line, and only when the new `clippingEnabled` layout variable says clipping can run, so no plan advertises minutes nobody can spend. The widget is a standalone page served to MCP hosts from `libraries/`, which the loops arm reads too: its one pulsing bar carries `pq-loop` and its own reduced-motion rule. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Data deletion status page for platform callbacks

**routes +1 (`/(app)/(preview)/data-deletion/[code]/page.tsx`); i18n +9 (`data_deletion_title`, `data_deletion_not_found`, `data_deletion_code`, `data_deletion_status`, `data_deletion_completed`, `data_deletion_in_progress`, `data_deletion_done`, `data_deletion_none`, `data_deletion_contact`); no api, gate or loop change.** Meta's data deletion callback has to answer with a link where the person who asked can read the status of their request, and that person may have no PostQueen account. The page is public the way `/p/[id]` is: `proxy.ts` lets `/data-deletion/` through, and it is a server component that reads `GET /public/platform-deletion/:code` through `internalFetch`, as `/p/[id]` reads `/public/posts/:id`, so the api list does not see it. It uses the preview page's header and card tokens. It shows the confirmation code, Completed or In progress with the date, and whether channels were removed. The support address appears on the hosted service only, the same rule as the help menu. The page asks not to be indexed. `scripts/ui-migration-check.sh --update` changed `i18n.txt` and `routes.txt`.

## Connections catalog facts brought in line with the MCP server and the agents

**i18n +61 −15; no api, route, gate or loop change.** The Connections catalog said "17 tools" in three places; `/mcp` serves 21 (20 plus `ask_postqueen`), and the sign-in address `/mcp-oauth-dynamic` serves 20. The "Any MCP client" card now shows that address as a sign-in route, marked not tested yet (`conn_step_sign_in`, `conn_other_mcp_step_sign_in_detail`). The example chips named `schedulePostTool`, the in-app agent's internal id; an MCP client sees `integrationSchedulePostTool`. The CLI card said analytics is not on MCP (three analytics tools are), that the CLI has 16 commands (it has 17) and it pointed self-hosters at an `auth:login` device flow (the CLI logs in with the API key only). The catalog and the panel sent people to "Settings → API Keys"; they now say "Connections → API Keys (workspace admins only)", the place the docs, the CLI and the skill name (Settings keeps its own API Keys tab). The Devin Desktop card drops the old name everywhere a user can see it: its id is `devin-desktop` (the old `?connector=` values still open it), its 14 keys are `conn_devin_desktop_*` in place of `conn_windsurf_*`, the old editor's mark is removed so the card shows its glyph, and `conn_docs_windsurf` is gone: the only live docs page for this editor sets up the old agent, so the card links the live MCP page as a secondary link with the existing `conn_path_mcp` label, as the three new cards do. The Muse card no longer promises MCP "coming soon" or carries the Soon badge; it says PostQueen cannot be added to Muse by URL yet, so that route is not tested, and that Muse Code is a separate product. Three agents that had setup facts but no card are added under Bots, each marked as taken from the vendor's docs and not tested by PostQueen yet: Perplexity Computer (`conn_perplexity_*`, 14 keys), NanoClaw (`conn_nanoclaw_*`, 14) and Paperclip (`conn_paperclip_*`, 17). The en bundle held six of the edited keys, which win over the `t()` fallback at runtime, so those values changed with them; no other locale carries these keys. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Delete channel says what happens to the channel's posts

**i18n 0.** Same keys; no api, route, gate or loop change. The delete-channel confirmation only asked whether you were sure. Deleting a channel also deletes all of its posts in PostQueen, whatever their state, and cancels the scheduled ones; reconnecting the channel does not restore them, and nothing already published is taken down from the platform. `are_you_sure_delete_channel` now says that, in `en` and the 14 locales that carry it (`ka_ge` falls back to English), and both call sites' fallbacks match. It says nothing about other channels because a channel's posts are grouped per channel when they are created, so the deletion never reaches another channel's posts. The deletion itself is unchanged.

## App copy that said more than the app does

**i18n −3 (`ai_lock_perk_images`, `ai_lock_perk_videos`, `delete_posts_before_channel`); gates `tier.image_generator` 2 → 4, `tier.generate_videos` +4, `tier.image_generation_count` +2; no api, route or loop change.** The Copilot trial lock card listed 300 AI images and 30 AI videos a month, Pro's numbers, to someone trialing any plan, and said Copilot was "the one thing that waits" although X and AI video wait too. Both lock cards (the Copilot page and the composer's assistant) now list the trial plan's own numbers with the Billing cards' `plan_n_ai_images` and `plan_n_ai_videos`, behind the same `image_generator` and `generate_videos` conditions the cards use, and say Copilot unlocks with the first payment. The channel delete call sites read a 406 as "delete all the posts first", which the server never sends (it deletes the channel's posts itself) and which contradicted the confirmation above them; any answer that is not ok now shows `something_went_wrong`, where before it was treated as a success. Billing FAQ: the trust answer says the code is public under the AGPL-3.0 license, without the puffery, in every locale, keeping its repository link; the channels answer names networks that can be connected today (LinkedIn, Dribbble and Pinterest were in the list). `this_channel_needs_to_be_refreshed` ended in a comma in 14 locales and is now a sentence; `webhook_sent` said "Webhook send" in `en`; `api_keys_description` called the workspace key "personal"; the tour's key step points at Connections, API Keys; and the em dashes in `set_needs_channel`, `webhook_needs_channel`, `autopost_needs_channel` and the trial lock foot are gone. `scripts/ui-migration-check.sh --update` changed `i18n.txt` and `gates.txt`.

## Three guide strings brought up to date

**i18n +1 (`please_add_at_least_one_community`); no api, route, gate or loop change.** Lemmy's composer showed another network's "Please add at least one ..." message when no community was picked, borrowing that network's key; it now has its own key, in all 16 locales. The Listmonk guide sent people to Settings → API users; current Listmonk keeps API users under Admin → Users. The OAuth app card said "Connect → OAuth Apps" and called the API key "personal"; the en bundle held that copy, which wins over the `t()` fallback at runtime, so both now say Connections → Developers and the workspace API key. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Channel, settings and AI video copy that named the wrong thing

**i18n +8 −3 (in: `edit_the_connection_details_for_this_channel`, `ai_image`, `ai_video`, `images_max_3`, `loading_voices`, `select_a_voice`, `heygen_landscape`, `heygen_portrait`; out: `the_link_previews_point_at_for_this_channel`, `additional_settings`, `ai`); no api, route, gate or loop change.** The channel page's Custom URL row said "The link previews point at for this channel", but it opens the connection-details form, so its hint now says "Edit the connection details for this channel" under a key that matches. The channel ⋮ menu said Additional Settings for the dialog the Channels page and the dialog itself call Publishing options; the menu now uses `publishing_options`, and the 13 locales that translated Additional Settings get a translation of it so that row does not fall back to English. The Seedance and image slides forms had Prompt, Images (max 3), Loading voices..., Select a Voice and ▶ Play / ⏹ Stop as bare English, and the toolbar buttons read `t('ai')` followed by an English "Video" or "Image"; they all go through `t()` now, and `ai_image` / `ai_video` are translated in the 14 served locales, as the `ai` prefix was. HeyGen's aspect ratio offered Portrait for the 1280×720 video and Story for the 720×1280 one; they read Landscape (16:9) and Portrait (9:16), with the values sent unchanged, and its Yes / No use the translated `yes` / `no`. The streak switch promised a reminder before a streak ends, which the streak workflow stopped sending; it now describes the Streak Ended email sent 24 hours after the last published post. The Language description said emails are translated; every email is English, and it says so. The en bundle gains entries for these keys and for the channel-page, AI video dialog and HeyGen keys it was missing (`connect_post`, `copy_channel_id`, `delete_channel`, `bot_name_avatar`, `channel_group`, `profile_picture` among them); new keys go to `en` only and other locales fall back to it, as before. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Four behaviour gaps: stop a repeat, draft-mode health, leave a workspace, short links

**api +1 (`/posts/${existingData.group}/repeat`); i18n +6 (`stop_repeating`, `stop_repeating_title`, `stop_repeating_confirm`, `stop_repeating_done`, `stop_repeating_failed`, `leave_workspace`); no route, gate or loop change.** A published repeating post offered only Duplicate, so deleting it was the one way to stop the repeats. Its composer now has Stop repeating next to Delete Post, which confirms and calls the new `DELETE /posts/:group/repeat`: the server clears the group's interval and ends the runs still waiting for the post, as a delete does, because a run reads the interval before it publishes and the one waiting for the next repeat would otherwise publish once more. No workflow file changes. The Auto Post row said Not running for a draft-mode rule whose channels need reconnecting, although the server still makes drafts there; `computeChannelHealth` now applies the auto-publish filter only to auto-publish rules. A member who is not an admin had no way to leave a workspace, because Leave lives in the admin-only Teams tab; the rail's workspace switcher now ends with Leave workspace when there is another workspace to move to, on the same `/settings/team/leave` endpoint with its confirmation, and the server now also refuses to let anyone leave their only workspace, which locked the account out. With no link shortener configured the backend never shortens a link, so the new `shortLinkEnabled` layout variable (`isShortLinkEnabled`, mirroring `getProvider()` in `short.link.service.ts`) hides the Shortlink Settings card and the Short Links Statistics table and skips their request. The new keys exist only as `t()` fallbacks, so the other locales show English until they are translated. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Wallet buttons on the checkout

**i18n +1 (`billing_or_pay_another_way`); no api, route, gate or loop change.** The embedded checkout offered wallets only as tabs inside the Payment Element, and live sessions came back with card and Link alone. Apple Pay, Google Pay and Link now sit above the form as Stripe's Express Checkout Element, confirmed through `checkout.confirm({ expressCheckoutConfirmEvent })`, and the Payment Element no longer repeats them. The row and its "or pay another way" divider are hidden until Stripe reports a wallet it can show, which also depends on the app domain being registered for payment methods and Google Pay being on in the Dashboard. The key is in `en` only; other locales fall back to it. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## A trial whose first charge fails is paused; one free trial per card

**api +1 −1 (`/billing/pending-payment` in; out: the SWR cache key `/billing-${tier}-${period}`, which the scan read as an endpoint and which is now conditional so no checkout loads while an invoice is open; the request itself, `/billing/embedded`, is unchanged); i18n +4 (`billing_pending_payment_body`, `billing_pending_payment_cta`, `billing_trial_card_used`, `billing_trial_card_used_title`); no route, gate or loop change.** When a trial ended and the first charge failed, the subscription went `past_due`, which counted as entitled, so the account kept its plan through two weeks of retries without having paid anything. `past_due` now entitles only a subscription that has paid before (`isEntitled` in `stripe.service.ts`), so a failed first charge locks the account while Stripe keeps retrying, and a successful retry grants it again. While an invoice is open, the paywall shows it with an "Update card and pay" button to Stripe's invoice page instead of a checkout, and `embedded` / `subscribe` refuse to open a second subscription next to it. Separately, a card that already started a free trial on another organization no longer gets a second one: the trialing subscription is cancelled before anything is charged, the organization loses its trial, and the checkout says why (`/billing/check` status 3). Fingerprints are kept as `trial-card:` rows in `UsedCodes`, which account purge keeps. Renewal failures for customers who have paid keep the two-week grace. The new keys exist only as `t()` fallbacks. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## No free trial on a prepaid card

**i18n +1 (`billing_trial_card_prepaid`); no api, route, gate or loop change.** The throwaway virtual cards used to collect free trials are prepaid, and Stripe reports a card's funding type. A trialing subscription paid with a prepaid card is now cancelled before anything is charged, the organization loses its trial, and the checkout says why (`/billing/check` status 4); the next checkout bills from day one. It goes through the same path as the one-trial-per-card rule (`refuseTrialCard` in `stripe.service.ts`), including the deferred founding fee. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Plan changes that wait for renewal, and billing paths that lost money

**i18n +2 (`billing_changes_on`, `billing_plan_change_scheduled`); no api, route, gate or loop change.** A downgrade, or a switch from yearly to monthly, now takes effect when the paid period ends, through a Stripe subscription schedule: nothing is charged now and no credit is left on the account. Applied at once, it had left the unused time as credit, which a refund of the original charge then paid out a second time. The plan cards show "Changes on <date>" instead of a Pay Today amount for those, and choosing one says the plan changes on that date rather than repainting the card. An upgrade is still charged at once, but only applied once paid (`pending_if_incomplete`); a declined upgrade opens the invoice to pay instead of granting the higher tier through the retry window. Server side, and not visible here: plans are granted from the live subscription and its price rather than the webhook's copy; a nightly `billingReconcileWorkflowV1` revokes plans Stripe no longer backs; a chargeback, or a full refund of the current period, ends the subscription it paid for; the support bot no longer issues refunds (owner, 2026-09-25); the retention offer is given once per customer; `/apply-discount`, `/apply-lifetime-retention` and `/finish-trial` are admin-only; the $1 card authorization on trial signups is gone; and an overdue founding fee locks the plan in the API as it already did in the app. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## No refunds through the support bot

**api −2 (`/billing/chatbase-refund`, `/billing/chatbase-refund/preview`); no i18n, route, gate or loop change.** Refunds are not automatic any more (owner, 2026-09-25): someone who wants one writes through the site's contact page or by email and every request is looked at. The Chatbase `stripe_refund` tool, its two endpoints and the provider methods behind them are removed, not just switched off. The Chatbase widget itself stays: it is upstream's, it is unconfigured in production (no `CHATBASE_TOKEN`), and deleting it would turn every upstream sync touching it into a hand merge. `scripts/ui-migration-check.sh --update` changed `api.txt` only.

## Chatbase removed

**api −1 (`/user/chatbase-token`); no i18n, route, gate or loop change.** This supersedes the previous entry's "The Chatbase widget itself stays": the owner decided on 2026-09-25 to remove Chatbase from the app entirely. It was never configured in production. Gone are the widget and its `Support` mount, the `GET /user/chatbase-token` SSO endpoint, the `isChatBase` / `chatbaseBotId` layout variables, the `CHATBASE_*` entries in `.env.example`, the CSS that pinned and hid the bubble, and the intervals in the tour, Getting started, phone sheets and Create Post that hid it. Help → Contact support is the pre-filled mail draft on every install, which is what it already was wherever Chatbase was not set up; with no support address it is hidden, as before. The tour's `data-tourdemo` attribute stays, since the demo cards fade off it; the phone sheet's `data-pq-sheet` count stays too. An upstream sync that touches Chatbase is now a hand merge that keeps it out. `scripts/ui-migration-check.sh --update` changed `api.txt` only.

## Inline comments on the public preview (upstream sync)

**api +3 −2 (in: `/posts/${previewId}/comments`, `/public/posts/${previewId}/comments`, `/posts/comments/${comment.id}/resolve`; out: `/posts/${postId}/comments` and `/public/posts/${postId}/comments`, the same two routes under the old variable name); i18n +20 −2 (in: `add_a_comment`, `add_a_comment_placeholder`, `collapse`, `comment`, `continue`, `preview_click_to_open_comment`, `preview_comment_detach_hint`, `preview_comment_failed`, `preview_comment_guest`, `preview_comment_name_required`, `preview_comment_text_changed`, `preview_comment_your_name`, `preview_no_comments_yet`, `preview_select_text_to_comment`, `reopen`, `reply`, `resolve`, `resolved`, `reviewer`, `write_a_reply`; out: `login_register_to_add_comments`, `login_to_leave_feedback`); no route, gate or loop change.** Upstream's `6fae13c7`, `959feac5` and `32ca6ff5`. On `/p/:id`, selecting text in a post opens a comment anchored to it, highlighted until the text is edited; comments take one level of replies; the team that owns the post can resolve and reopen threads. Someone without an account can now comment under a name they type, marked Guest so nobody passes for a member of the team, and behind the Turnstile check of the passwordless login when `TURNSTILE_SECRET` is set; the "sign in to comment" panel and its two keys are gone. The public page does not say which organization owns the post, so a signed-in viewer reads the comments through the new `GET /posts/:id/comments`, which answers whether their team can resolve; the public read never can. Comments open and close with the page itself: published posts only. The pane sits beside the posts on desktop and below them on a narrow screen, where choosing Comment focuses the box. Each call is still a `fetch()` of a literal path, so the scan keeps seeing them. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Checkout says so when Stripe.js cannot load (upstream sync)

**i18n +1 (`billing_stripe_load_failed`); no api, route, gate or loop change.** Upstream's `cdaf61d6`. `loadStripe()` rejects when js.stripe.com is blocked by an ad blocker, a privacy extension or a proxy; the rejection was unhandled, opened Sentry's report dialog and left the checkout on its spinner. The checkout now shows its existing notice with the new message instead. Translated in every locale by upstream. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Preview before publishing

**No api, i18n, route, gate or loop change.** The owner chose upstream's way on 2026-09-25: `/p/:id` and its comments show a post in every state again, and the calendar's Preview button (cells, day view and list) is back on drafts and scheduled posts, where `7da3f4f3` had hidden it. The page still returns chosen fields only, and a post that is not published yet carries `noindex`.

## Deleting a preview comment

**api +1 (`/posts/comments/${comment.id}`, DELETE); i18n +3 (`preview_comment_delete_confirm`, `preview_comment_delete_reply_confirm`, `preview_comment_delete_failed`); no route, gate or loop change.** Anyone holding a preview link can comment, so the team that owns the post can now take a comment down: Delete sits next to Resolve on a thread and on each reply, behind the usual confirmation, and a thread goes with its replies. It is a soft delete (`deletedAt`), scoped to the post's organization like Resolve. The new keys exist only as `t()` fallbacks. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Connect PostQueen, rebuilt around categories and one-screen agent pages

**i18n +617 −303; no api, route, gate or loop change.** The panel keeps its route (`/connections`, soft and hard), its deep links, the tour's two anchors and every Account view, and draws the rest again. The left menu is categories only (Browse: All, Assistants and bots, Coding agents, Editors and other apps, Automations, Developer tools; Account: API key, OAuth apps, Approved Apps), each a view inside the panel: Webhooks and RSS AutoPost became cards whose page leads to Settings instead of rows that left silently. All opens on a hero and Grok Bot, Muse, OpenClaw and Hermes Agent as the featured four, each with a prompt to try. A card says how you connect in words (One message, Sign in, no key, One command) instead of a method badge. An item page fits the window: Setup is one numbered path with the key, the text to copy and the prompt to try inside the step that needs them, next to a worked example; Tips and fixes and All ways to connect are tabs. The sixteen agent pages carry the landing site's owner-checked content (postqueen.ai/<slug>), so app, site and docs give the same steps; facts only the app had, such as Claude vs Claude Code or the public HTTPS a cloud agent needs, moved into Good to know. RSS AutoPost's card no longer says drafts only. The panel is 1376×836 at most. New: `--connHero*` and `--connCode*` tokens (the hero band and the code boxes stay dark in both themes), Instrument Serif italic for the heading accents (self-hosted, OFL), and four vendor logos (Devin Desktop, Perplexity Computer, NanoClaw, Paperclip) from the site. Added keys are the `connect_nav_*` categories, `conn_*` panel chrome, `conn_way_*`, `conn_chip_*`, `conn_route_*` and each agent's `conn_<stem>_line|step_*|signin_step_*|demo_*|tip_*|fix_*|route_*`; removed are the `connect_hub_*` blurbs, the old `connect_nav_*` rows, `search_connectors`, the example-block chrome (`conn_examples_*`), `conn_how_to_connect`, `conn_what_this_is`, the CLI callout, and the sixteen agents' old `intro`, `info`, example and step keys. None of the new keys is in a locale file yet, so every language shows the English fallback until translated. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## A refused bot rename and a rate-limited Farcaster connect say so

**i18n +1 (`farcaster_rate_limited`); no api, route, gate or loop change.** Part of a round of fixes for networks that are not enabled on the hosted service yet. Bot name & avatar said Updated whatever the server answered, and a Discord bot installed without Change Nickname is refused the rename, so the form now says Could not save (the existing `could_not_save`) and stays open; new Discord installs ask for that permission. Farcaster's connect screen read the 429 of its own route limit (30 signer requests an hour per address) as "Failed to start the Farcaster connection"; it now says there were too many attempts. The new key exists only as a `t()` fallback. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Lemmy and Farcaster delete confirmations name what they remove

**i18n +2 (`are_you_sure_you_want_to_delete_this_community`, `are_you_sure_you_want_to_delete_this_farcaster_channel`); no api, route, gate or loop change.** Removing a Lemmy community or a Farcaster channel from a post's settings asked about another network's item, because both copied that network's dialog and its key. Each now asks about what it removes. The new keys exist only in the English file and as `t()` fallbacks. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Cancelling an upload

**i18n +1 (`cancel_upload`); no api, route, gate or loop change.** A file on its way into the media library could not be stopped: the progress strip hides Uppy's own cancel button, the uploading tile had no control, and nothing but the error path ever cancelled. The tile now carries a × (Cancel upload) while it uploads, in the same place and style as the finished tile's ⋯ button, and it removes the file from Uppy, which aborts its request on both the XHR and the multipart path; the tile goes with it. Once the server has answered for the file (100%, or Processing), the × is gone, because the file is saved and there is no request left to abort; a cancel after the last byte but before that answer aborts the request, though the server may still save the file. When no upload is left running after a removal, the uploader releases the composer lock and ends the caller's uploading state right away, and the empty `complete` that Uppy sends afterwards is ignored, so it cannot clear an upload started in between. The key is in `en` only; other locales fall back to it. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Turn off notification emails from the email

**api +1 (`/public/emails/unsubscribe`); routes +1 (`/(app)/(preview)/unsubscribe/page.tsx`); i18n +10 (`email_off_title_success`, `email_off_title_failure`, `email_off_title_streak`, `email_off_title_publishing`, `email_off_body`, `email_off_invalid_title`, `email_off_invalid`, `email_off_settings`, `email_off_done`, `email_off_button`); no gate or loop change.** Success, failure, streak and hourly-summary emails now say "Turn off … in one click" and carry `List-Unsubscribe` / `List-Unsubscribe-Post`, so mailboxes offer their own unsubscribe and people stop an email instead of reporting it as spam. The footer link opens a public page (`proxy.ts` lets `/unsubscribe` through, like `/data-deletion/`), which reads what the signed token would switch off through `internalFetch`, and changes nothing until its one button posts to `POST /public/emails/unsubscribe`; mail clients post there directly, with `List-Unsubscribe=One-Click` and no cookies. It uses the preview page's header and card, like the data deletion page. The keys are in all fifteen maintained locales. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt` and `routes.txt`.
## AI Copilot: chats you can manage, channels in the message box

**api +2 (`/copilot`, DELETE; `/copilot/${id}`, PUT and DELETE); i18n +54 −11; no route, gate or loop change.** The Chats list moves to the start of the page, beside the menu, and gains a search, day groups by last activity (Today, Yesterday, Previous 7 days, Earlier), and per-chat Rename and Delete on hover (a ⋯ sheet on phones). The chat's own bar shows its name with the same two actions. Clear all sits at the foot of the list for admins only, next to "Visible to your team", because chats belong to the workspace and a delete reaches every member; the confirmations say so. A chat that is still answering is refused with 409 and a message rather than deleted, since the end of its run would bring it back. The channel column is gone: the channels are chosen from the "Posting to" pill inside the message box (a popover on desktop, a sheet on phones) with the same selection, pruning and reconnect path as before; channel settings stay on the Channels page. The empty chat opens on a larger hero with four suggestions that fill the box without sending, and a line to Connections. The header subtitle and the message box placeholder take the design's text. Messages: the user bubble is a soft brand tint with the page's text, every assistant message sits in one column (the PostQueen mark and "Copilot" on the ones that speak, so a card arriving first no longer jumps), numbered lists keep their numbers, code and tables follow the theme, attachments keep their square, and the thumbs, which had no handler, are gone. The Post Preview card is one flat frame: a header with its state (Checking channel rules, Ready to schedule, Earlier preview), groups divided by hairlines, the time with a clock instead of monospace, and "N posts waiting · Schedule all" as its foot; an earlier preview now says it can no longer be scheduled from the chat and to ask Copilot again (it covers old chats and interrupted runs alike). The image card's action reads Add to post. Removed keys are the old hero and MCP card, "Conversations", "No channels selected", the pin/unpin labels, `add_to_card`, `added_to_card` and `draft_from_earlier_session`; the new keys exist only as `t()` fallbacks until translated. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Create Post: one bar for which version you edit, and a quieter AI rail

**i18n +19 −14; no api, route, gate or loop change.** The row under the editor that switched between the global post and a channel's own version becomes a tab bar: All channels first, then one tab per selected channel with its avatar and name, and an "Own version" chip on a channel that has one. A line under it says which one you are editing. The × on each avatar and its confirmation are gone from that row: a channel still leaves the post from the Post to row above it, and leaving resets the tab to All channels, as before. Picking a channel that uses the shared post shows a card instead of the full-bleed lock: the channel, "{{name}} uses the shared post", what a separate version means, and a Write a separate version button that does what Edit content did. While a channel has its own version, a tinted line under the editor says the shared post no longer reaches it, with Use the shared post (the old Back to global). The channel row's label reads Post to. The footer: tags show their names (two and a count) with colour dots instead of the first tag's colour block, the empty tag and repeat triggers read Add tags and Doesn't repeat, and the date carries its GMT offset. The AI rail's empty state is the PostQueen mark with "Ask Copilot about this post" and one line of what it can do (the Connections card is gone from it); the quick edits drop their emoji for stroke icons that do not depend on the locale, read in sentence case, and gain Make an image, which sends a plain request. Send and Stop are round icon buttons with labels for screen readers, the placeholder gives an example, and Start over opens a fresh chat for the post once the current one has messages (the old chat stays in memory). `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Create menu: three ways to start, on phones too

**i18n +4; no api, route, gate or loop change.** The Create Post chevron opens a wider menu where each way to start says what it does: Blank post (Write it yourself), AI post (Describe it and get a first draft, padlocked on a plan without AI as before) and, under a divider, Plan with AI Copilot (Several posts, images and times in one chat), which opens `/agents`. The menu has menu roles and closes on Escape. On phones the header's plus used to open a blank post directly, so AI post had no way in; it now opens a Create sheet with the same three rows at touch size. Blank post and AI post run the same handlers as before, including the zero-channel path to Add Channel. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## AI post: a shorter form, honest copy, and steps you can follow

**i18n +24 −23; no api, route, gate or loop change.** The AI post dialog is titled "Write a post with AI" and says up front that it makes a draft and schedules nothing. The brief is "What is the post about?" with a plain example. The old placeholder promised to research links, which production cannot do without a search key, so it is gone. The two selects become segments: Length (Short, Long) and Shape (One post, Thread), sent as the same `format` value as before, and Voice (Personal, Company) for `tone`. The picture checkbox reads "Make an image for it". The footer adds Cancel and a link to plan several posts in AI Copilot. While it works, the form gives way to the brief and six steps (topic, popular posts, hook, post, image when asked for, time), each marked done, running (the shared Spinner) or waiting. They are driven by the same stream node names that used to swap a single line of text. Cancel aborts the request quietly, without the failure toast. The request body, the stream parsing and the composer it opens are unchanged. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## A published post: Post again, and a delete that says what it does

**i18n +10; no api, route, gate or loop change.** A published post opened from the calendar kept only Duplicate and Delete Post. Delete implied the post would come down, but no network lets PostQueen remove a published post, so it stayed live. For a published post the button now reads "Delete from PostQueen", and its confirmation says the post stays live on the network while PostQueen removes it from the calendar and stops any repeats. A new primary action, Post again, opens a small dialog. It says what really happens: what is out stays live, and in PostQueen the post moves to the picked time and goes out again, so its link and statistics start over. It refuses a past time, as dragging does. It sends the same `PUT /posts/:id/date` with `action: 'schedule'` and `republish: true` that dragging a published post and choosing Reschedule sends. A repeating post does not offer it; that post keeps Stop repeating and Duplicate. Duplicate becomes the secondary button, and "Go to post" opens the live post when it has a link. Unpublished posts are unchanged. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## A failed post says why, before anyone edits it

**i18n +3; no api, route, gate or loop change.** A post that failed to publish opened in the composer like any scheduled post. The reason was only on the calendar badge's tooltip. The composer now opens with an alert at the top: when the post should have gone out, the reason the network gave (the post's stored `error`, already in the group response), and what to do: fix it, then schedule it again or post it now. The actions themselves are the composer's existing Update and Post now. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Product news, and the switch for it

**api +1 (`/user/product-news`, GET and POST); i18n +3 (`signup_product_news_notice`, `product_news`, `product_news_description`); no route, gate or loop change.** Where `RESEND_CONTACTS_API_KEY`, `RESEND_NEWS_SEGMENT_ID` and `RESEND_NEWS_TOPIC_ID` are set (`isProductNewsEnabled`, passed to the page as `productNewsEnabled`), customers get product news through Resend Broadcasts unless they turn it off. The sign-up form says so under the Terms line, the welcome email says it again with where to turn it off, and Settings → Notifications has a Product news switch below the three notification switches. The switch reads and writes the Resend contact rather than the account, so it loads and saves on its own; where the list is not configured it is not fetched and not shown. The keys are in all fifteen maintained locales and `en`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## AI images and videos spend credits

**api +2 −1 (in: `/billing/credits`, `/media/generate-video/quote`; out: `/copilot/credits`); i18n +17 −4 (in: `credits`, `credits_balance_left`, `get_more_credits`, `image_quality`, `image_quality_low`, `image_quality_medium`, `image_quality_high`, `n_credits_amount`, `n_seconds`, `not_enough_credits`, `not_enough_credits_for_image`, `not_enough_credits_for_video`, `plan_n_credits_month`, `seedance_model_fast`, `seedance_model_standard`, `seedance_model_mini`, `seedance_model_hint`; out: `ai_credits_exhausted`, `n_credits_left`, `plan_n_ai_images`, `plan_n_ai_videos`); gates: `tier.monthly_credits` +4 replaces `tier.image_generation_count` −2, `tier.generate_videos` −4 and two of the four `tier.image_generator` reads, and `billingEnabled` 61 → 60 (the balance hook and the title's balance read it once for every screen); no route or loop change.** AI images and videos were counted against separate monthly quotas; they now spend from the organization's one credits balance (#282, filled by #294), by what each costs. The AI Image modal gains a Quality choice (Low, Medium, High) beside Orientation, each with its cost, and the Generate button carries the cost of the image as set. Seedance gains Model (Fast, Standard, Mini), Resolution (1080p on Standard only) and Length (5 to 15 s). The video modal's Generate button carries the cost of the video as set, read from the new quote route by the fields each generator registers as priced (`videoWrapper(..., { priceFields })`), so typing the prompt does not ask again; Image Text Slides shows its one price. Both modals' titles show the balance instead of a quota, rendered in the title itself rather than portalled in (the portal drew nowhere when the balance was already loaded), a short balance is said under the button with a link to Billing, and a refused charge is the 402 the Payment Required dialog already shows. The user menu gains a Credits row with the balance, leading to Billing. Plan cards, the checkout's list and the Copilot lock perks say "N credits a month" instead of an image count and a video count. Amounts are a small coin and a number, so no language reads "1 credits". The `/copilot/credits` route stays on the backend for bundles loaded before this. New keys are in `en` only; other locales fall back to them. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt` and `gates.txt`.

## Credits packs, and consent before a yearly plan

**api +1 (`/billing/credits/checkout`); i18n +19 (`billing_yearly_credits_note`, `credits_buy`, `credits_buy_more`, `credits_card_sub`, `credits_card_sub_plain`, `credits_card_sub_yearly`, `credits_checkout_failed`, `credits_expiring`, `credits_left_short`, `credits_pack_validity`, `credits_per_credit`, `credits_purchased`, `credits_save_percent`, `plan_n_credits_year`, `withdrawal_waiver_checkout_required`, `withdrawal_waiver_credits`, `withdrawal_waiver_required`, `withdrawal_waiver_yearly`, `withdrawal_waiver_yearly_required`); no route, gate or loop change.** Billing gains a Credits card under the plan cards, for an organization with a plan: the balance, when the soonest of it runs out, and three packs (100, 500 and 1,000 credits for $10, $45 and $80, each with its price a credit and what the larger ones save). Buying one opens Stripe's hosted checkout and comes back to Billing, which reads the balance again as the payment lands; a refusal shows the server's reason, and while the balance loads the card is a ghost of its own shape. A paid founding member gets the same card inside the founding-member surface, above the payment row. Bought credits last twelve months; a full refund or a dispute takes back what is left of that pack and leaves the plan alone. The EU asks for the customer's consent when something paid for starts at once, so a pack is bought, and a yearly plan subscribed to, only with a box ticked that asks for the credits right away and acknowledges the 14-day right to withdraw ends once they are used. On Billing the box sits above the plan cards while Yearly is shown; in the first checkout it stands where the payment form goes, the form is not created until it is ticked, and the pay bar says to tick it rather than to finish the card details. The server refuses either without it. With Yearly shown, plan cards and the checkout's list say "N credits a year, up front", since a paid year's credits arrive at once. The card follows the plan cards' shape and tokens; there is no credits card in the prototype. New keys are in `en` only; other locales fall back to them. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Copilot shows the credits balance

**i18n +1 (in: `copilot_out_of_credits`); no api, route, gate or loop change.** The Copilot page's chat bar and the Create Post AI rail's header show the organization's credits balance as a chip: the coin and the number, never a price per message, since a turn costs what its tokens cost. It is hidden with billing off or when the balance is unlimited, and leads to Billing only for whoever the rail shows Billing to. Both surfaces read the balance again after every finished Copilot run; images and videos made from chat already did through `useGenerateImage` and `useVideoJobResult`. When the balance is empty, or a run comes back as a 402 with `code: "insufficient_credits"`, the message box says the person is out of credits, with Get more credits for whoever may open Billing. The 402 is caught through CopilotKit's internal error handlers, because `onError` on the v1 `<CopilotKit>` only fires with a Copilot Cloud key; `/copilot/agent` does not answer it yet, so until it does only the empty balance shows the notice. Sending, and the rail's quick edits, stay off only while the balance reads empty. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## X posts show and set aside what they cost

**api +1 (`/posts/credits`); i18n +6 (`publish_credits_hint`, `publish_credits_short`, `publish_credits_to_publish`, `plug_credits_act`, `plug_credits_check_and_act`, `plug_credits_check_and_act_link`); gates: `billingEnabled` 60 → 64 (the composer's price and the plugs' note read it, twice each); no route or loop change.** X bills every post, and a post with a link at more than ten times the price, so an X post now sets its cost aside from the credits balance when it is scheduled, and scheduling stops with the Payment Required dialog when the balance is short. The composer shows that cost as it is written, priced by the server from the text (`POST /posts/credits`, debounced): a small coin and the amount next to Save as draft on desktop, turning to the warning colours when the balance cannot cover it, with what it means in its tooltip; a row with the date and the other options where the footer is stacked, and on the phone's Schedule pane with the explanation under it. It shows nothing for channels whose network does not bill, and nothing with billing off. Auto-Plugs cards, their setup form and the re-poster plug in the post's settings say what a plug takes: each look at the post, what it costs to act, and more when what it posts has a link. There is nothing for this in the prototype; it follows the composer footer's controls and the plug cards' muted text. New keys are in `en` only; other locales fall back to them. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt` and `gates.txt`.

## X posts ask before they spend credits

**i18n +5 −2 (in: `publish_credits_confirm_title`, `publish_credits_balance_after`, `publish_credits_short_body`, `publish_credits_why`, `publish_credits_why_link`; out: `publish_credits_hint`, `publish_credits_to_publish`); gates: `billingEnabled` 64 → 65 (the confirmation reads it three times where the composer's price read it twice); no api, route or loop change.** The price no longer sits in the composer: the coin and amount next to Save as draft, the row in the stacked footer and the one on the phone's Schedule pane are gone. Instead, Schedule, Post now and Update price the post as it is about to be saved (`POST /posts/credits`, as before) and, when the balance has to cover something, ask before the save in a compact dialog: the credits it takes, the balance after, and one line saying why, which names the network and, when the post has a link, both prices. Its button is the action that opened it. With too few credits it says so with the balance, and offers Get more credits (Billing in a new tab, for whoever may open Billing) and Back instead. Nothing is asked for a draft, for Sets, with billing off, when nothing more is set aside (an edit that keeps its price), or when the price cannot be read; the server still refuses a short balance with the Payment Required dialog. The quote gains per channel its network (`identifier`), `links` and `rates` (a plain post and one with a link), priced by the provider's `creditCost` as before. There is nothing for this in the prototype; it follows the compact modal, the Are you sure? dialog's buttons and the credits card's tokens. New keys are in `en` only; other locales fall back to them. `scripts/ui-migration-check.sh --update` changed `i18n.txt` and `gates.txt`.

## Upstream sync, October 2026 (1 of 7): tag editing and the Facebook video title

**i18n +2 (`edit_tag`, `facebook_video_title`); no api, route, gate or loop change.** Taken from upstream with the October sync. Each row of the tags dropdown in the composer gets an edit button beside delete, styled like it (`text-pqMuted`, `hover:bg-pqHover`), which opens the existing tag modal in edit mode. The composer's Facebook settings show a video title field for posts, not stories, under the embedded URL field. Both keys are in every locale. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Pictures inside the content, for channels that publish them there

**i18n +1 (`only_images_can_be_added_to_the_content`); no api, route, gate or loop change.** Taken from upstream (`2aae02fe0`, October 2026 sync). For a channel that publishes the post body as a page, WordPress, ListMonk and an X article, the first editor holds pictures inline: Insert media, an upload, a drop or a paste puts the picture at the cursor instead of into the attachments, and the picture can be dragged within the text. Anything that is not an image is refused there with this warning. The pictures are styled from the token layer (`--brand` outline and drop cursor, `--r-sm` corners). `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Rename a channel and a channel group

**api +2 (`/integrations/${integration.id}/custom-name`, `/integrations/customers/${group.id}`); i18n +14 (`bot_name_renamed_hint`, `rename_channel`, `channel_name`, `channel_renamed`, `channel_name_reset`, `reset_channel_name`, `rename_channel_hint`, `renamed_from_original`, `rename`, `edit_group_name`, `group_name`, `group_updated`, `could_not_save_group`, `rename_group_hint`); no route, gate or loop change.** Upstream 80dacd71, c43916dd, 5a1e92b4 and bb2e0176 (October sync). The Channels page's Channel group gains a Rename channel row: a compact modal that sets a name used inside PostQueen only (`Integration.customName`), with Reset to original name beside Save once the channel is renamed; the row's hint then shows the original name. The provider's own name stays in `name`, which reconnects and refreshes keep writing, so a rename survives both; the bot name form starts from that original name and, for a renamed channel, says which name PostQueen shows. When the channel is in a group, an Edit group name row renames the group for every channel in it, refusing a name another group already has. Upstream put these in the calendar sidebar's channel menu and group header, which this app does not have; the rows follow the Channel group's existing rows and the modals the bot name form. There is nothing for either in the prototype. All keys are translated in every locale. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Billing history

**api +1 (`/billing/invoices`); i18n +12 (`billing_history`, `billing_status_paid`, `billing_status_open`, `billing_status_failed`, `billing_status_void`, `billing_download_invoice`, `billing_view_invoice`, `billing_invoice`, `billing_invoices_failed`, `billing_no_invoices`, `billing_invoice_credits`, `billing_show_older`); no route, gate or loop change.** Taken from upstream (`3bd88cee9`, `8f3c38ab1`) as the list only, not their rewrite of the Billing page. Billing gains a Billing history card under the payment-method row, for an organization with a plan, and inside the founding-member surface: each invoice's plan and period (read from the price it billed, so a changed plan shows as the plan paid for), a credits pack's size or Founding member, the date and invoice number, the amount, a status chip (Paid, Pending, Failed, Void) and links to Stripe's hosted invoice and its PDF, six at a time. Drafts and $0 invoices (a trial's start) are left out. While it loads it is a ghost of its rows; a failed read says so instead of showing an empty history. The route is ADMIN-only like `/billing/portal` and reads only the organization's own Stripe customer. There is no invoice list in the prototype; it follows the credits card's shape and tokens. Keys are in all sixteen locales, upstream's wording where they had it. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Go to post asks for the current link

**api +1 (`/posts/${postId}/release-url`); no i18n, route, gate or loop change.** The open-post icon on day, week and list cards and in the posts panel opens its tab in the click and then asks the backend for the post's current link, instead of opening the one loaded with the calendar. Some platforms only expose the real post a while after it publishes (TikTok keeps the profile until moderation is done); the endpoint resolves it through the provider, stores it, and the tab lands on the post. A post that went to several targets opens the first one. (The next entry changes what happens when there is no link to open.) Taken from upstream (October 2026 sync) without its restyle. `scripts/ui-migration-check.sh --update` changed `api.txt`.

## Go to post says when there is no link to open

**i18n +2 (`post_link_not_ready`, `post_has_no_public_link`); no api, route, gate or loop change.** The open-post icon no longer lands on a profile or a page the platform refuses when the post's own link is not usable. It closes the tab it opened and shows a warning toast instead: the link is not out yet (or the request failed, answered an error or took more than five seconds), or the post was not published for public viewing and will never have one. A link still not out a day after publishing opens the stored one instead. A channel that is disconnected or waiting for the user is not contacted: its stored link opens, with no toast, since the channel's state shows elsewhere. Only web links are opened, and no referrer is sent. TikTok photo posts open under /photo/. Translated into English and the 14 locales lingo covers. Taken from upstream (October 2026 sync). `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Schedule each channel of a post at its own time

**api +1 (`/posts/${group}`, the existing `DELETE /posts/:group` spelled with a loop variable); i18n +12 (`channel_time_for`, `delete_all_channels_cancels_scheduled`, `delete_post_from_all_channels_question`, `delete_from_all_channels`, `delete_only_from_channel`, `draft_post_in_all_channels_question`, `draft_all_channels`, `post_now_in_all_channels_question`, `post_now_all_channels`, `schedule_post_in_all_channels_question`, `schedule_all_channels`, `only_channel_name`); no route, gate or loop change.** Upstream a194e3f4 and 003a77eb (October sync). The channels saved together share a batch id, so opening one of them in the composer brings the others, each on its own version and at its own time. The composer's date picker moves the time of the channel in view, and says whose time it is ("Time for {{name}}") when the post has other channels; the prototype has no per-channel time, so this is the smallest addition to the existing picker, a muted label in `text-pqMuted`. With other channels, the All channels tab is hidden (each channel has its own version), Delete offers the channel in view first and all channels second, saying when all channels would also cancel posts still scheduled on the others. Save as Draft, Post Now and Schedule ask whether the change is for all channels or only the one in view when it would change the state of the others; "only" saves that channel alone. A sibling that already went out is only ever updated, never republished. The dialogs follow the composer's existing republish dialog. A post saved before this, or on one channel, opens and saves as it did. All keys are translated in every locale. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Say what credits pay for

**No api, i18n, route, gate or loop change.** The Billing Credits card said "AI images and videos spend credits", but Copilot, the post generator, RSS auto-post, separate posts and everything that calls X (posts, plugs, mention and subscription reads) spend them too (`LLM_CREDIT_RATES`, `AI_FIXED_CREDIT_COSTS_PROPOSAL`, `X_CREDIT_COSTS`). `credits_card_sub`, `credits_card_sub_yearly` and `credits_card_sub_plain` now say "AI features (Copilot, writing, images and videos) and activity on X spend credits." rather than a list that would go stale, in `en` and, for the first time, in every other locale. `plan_n_ai_images` and `plan_n_ai_videos`, which no component has read since "AI images and videos spend credits" replaced them with `plan_n_credits_month`, are removed from `en`, the only catalog that had them; a grep across `apps/` and `libraries/`, including template-literal and concatenated keys, finds no reader. `billing_ai_images_per_month` and `billing_ai_videos_per_month` are just as unread but stay, because upstream still carries them and deleting them would conflict on every sync (the same reasoning as `billing_ai_autocomplete` in `first.billing.component.tsx`). `scripts/ui-migration-check.sh --update` changed nothing, since the scanned list holds only keys the code names.

## Delete several files from the media library

**api +1 (`/media/${id}`, the existing `DELETE /media/:id` spelled with a loop variable); i18n +5 (`are_you_sure_you_want_to_delete_n_media`, `delete_selected`, `media_delete_partial`, `media_n_deleted`, `media_n_selected`); no route, gate or loop change.** Upstream 48aa7e2cc (October sync) added Delete Selected to its media picker. Here it lives on /media, beside the view toggle, in the filter row's chip style: Select turns the grid and the list into a selection (a tick on each tile, a tinted row in the list; the More menu steps aside), and Delete selected asks with the count, then sends the same `DELETE /media/:id` the single delete sends, three at a time. Like the single delete it is a soft delete, so posts that already carry a file keep its path, and it says nothing more than the single delete does. Files that fail stay selected and a warning says how many went; emptying the last page steps back a page. Changing the tab or the page clears the selection, so it never holds a file that is not on screen; a failed file that someone else deleted meanwhile drops out of it too. While the delete runs the grid, tabs, pager (kept in place, disabled) and every way to upload wait. In selection mode each tile and row is a checkbox that Space or Enter toggles, the count is announced politely, and Escape leaves selection mode. The trailing controls wrap as one group, so the row breaks cleanly on a phone. The composer's picker keeps its selection for adding to the post only. The prototype has no bulk delete, so the controls reuse the filter chips' tokens. Also: the post date picker's time field is Mantine's `TimePicker` with the Date Metrics clock (upstream 80d527b48), where the native `TimeInput` followed the browser's clock; Mantine keeps its fields left to right in Hebrew and Arabic. The uploader removes a finished batch's files in a `finally`, so a poster or hand-off that throws no longer leaves them in the store to refuse the same file as a duplicate. All keys are translated in every locale. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Refresh X post numbers by hand

**api +1 (`/analytics/refresh`, GET for the status and POST to refresh); i18n +9 (`analytics_manual_refresh_empty`, `analytics_never_refreshed`, `analytics_refresh`, `analytics_refresh_cooldown`, `analytics_refresh_done`, `analytics_refresh_failed`, `analytics_refresh_hint`, `analytics_refresh_nothing`, `analytics_refreshed_at`); no route, gate or loop change.** X bills every read. The hourly snapshot sync re-read every X post of the last 90 days each day, and opening an X channel read its whole timeline. A provider can now declare `analyticsLookbackDays` and `analyticsManualOnly`. X sets 7 days and manual only, and offers only 7d. The hourly sync and the stale sync that opening analytics starts leave X out. A page view or the public API gets the channel overview its last Refresh stored instead of asking X. When nothing is stored, the overview pane says to choose Refresh below; that message replaces "No data in this period" for these channels and appears after the cards' ghost, as before. When the channels in view include a manual-only one, the "Performance per post" header shows when its numbers were last read and a Refresh button, in the filter row's outline-chip style. Refresh syncs posts and the overview from the backend directly. It skips any channel read or tried in the last 15 minutes: the snapshot time covers reads that wrote rows, and a Redis key the press claims before reading covers the rest. The prototype has no such control. All keys are translated in every locale. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## TikTok settings follow TikTok's Content Sharing Guidelines

**i18n +5 (`tiktok_branded_cannot_be_private`, `tiktok_cannot_post_now`, `tiktok_disclose_choose_brand`, `tiktok_posting_to`, `your_video_will_be_labeled_paid_partnership`); no api, route, gate or loop change.** TikTok reviews a posting app against its Content Sharing Guidelines before it may post publicly, and the TikTok settings broke several of their "must" rules. Who can see the video is now a dropdown with no default, built from creator_info as before; the pill track it replaces is gone from this one control. With Branded content on, Self only stays in the list but cannot be picked, and a line says branded content cannot be private; with Self only chosen, Branded content is greyed out with the same line. When creator_info says the creator cannot post right now (TikTok answers HTTP 200 with the reason), the settings say so and offer Try again instead of reporting no privacy levels. When TikTok's nickname differs from the channel's name in PostQueen, a muted line names it. Allow Comments starts off, like Duet and Stitch; Checkbox now honours `disabled`, so the interactions a creator's account turned off are greyed out and cannot be ticked back on. Duet, Stitch and Video made with AI are hidden on photo posts. The disclosure label says "Paid partnership" when Branded content is chosen and "Promotional Content" for Your brand alone; with neither, it asks the creator to choose, and the server refuses the post until one is chosen. Turning Disclose off clears both brand boxes. "By posting, you agree to TikTok's Music Usage Confirmation" now shows before every direct post, with the Branded Content Policy added in TikTok's order when branded content is chosen. The English disclosure hint lost its "You video" typo. All keys are translated in every locale. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## The TikTok channel posts directly; Upload to the inbox stays on TikTok Business

**i18n +1 (`tiktok_upload_inbox_notice`); no api, route, gate or loop change.** TikTok's app review asks for every requested scope to be shown working, and a post sent to the TikTok inbox can only be finished in TikTok's phone app. The TikTok channel therefore stops asking for `video.upload`, its settings no longer show the posting-method choice, and the server refuses `content_posting_method: "UPLOAD"` on it with a message that says to post directly. A post stored in Upload mode opens as a direct post, with its placeholder Self only cleared so the creator chooses who can see it. `TikTokDto` still accepts UPLOAD, which TikTok Business keeps with its choice and notices; the inbox notice there is now translated and no longer says "you fill find". Old inbox posts still resolve to their video. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## Upload to the TikTok inbox is back on the TikTok channel

**No api, route, gate, loop or i18n change.** The previous entry took Upload off the TikTok channel because TikTok's app review asks for every requested scope to be shown working, and an inbox draft can only be finished in TikTok's phone app. The owner can show that part on a phone, and upstream Postiz offers Upload on this channel too, so it returns as it was before: the channel asks for `video.upload` again, its settings show the posting-method choice, and the server no longer refuses `content_posting_method: "UPLOAD"`. The inbox notice keeps its translation and spelling fix, and every Content Sharing Guidelines change from the earlier entry stays. No channel was connected without `video.upload` while v3.6.129 was live: a read-only check of production found no active TikTok channel.

## The TikTok connect guide drops a requirement that is not one

**i18n −1 (`guide_tiktok_req`); no api, route, gate or loop change.** Add Channel showed, before the TikTok button, "TikTok reviews new posting apps per account; the first post may need to be made public from the app before scheduling works." Neither half holds. TikTok reviews an app once, not per account, and nothing has to be done in the TikTok app before scheduling works. An app that has not passed TikTok's audit can post only as Self only, and the publish error already says so. The line also sat in TikTok's own review video for this app, where it reads as an unfinished integration. The guide keeps its summary, like TikTok Business. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## TikTok's Auto add music shows on photo posts only

**No api, route, gate, loop or i18n change.** Auto add music is a photo-post setting, and its own hint says so, yet a video post showed it with a Yes/No choice that does nothing. On a video the choice is now hidden, not unmounted, so the `autoAddMusic` value TikTokDto requires stays registered. On the TikTok tile the section holds nothing else, so the whole section is hidden. On TikTok Business the music and location pickers stay, because they apply to videos too.

## TikTok Business videos can be saved again

**i18n +1 (`tiktok_business_video_public`); no api, route, gate or loop change.** The TikTok Business tile shares the TikTok settings, which build "Who can see this video?" from `creatorInfo`, but only the TikTok tile had that function. On TikTok Business the lookup failed, the list stayed empty, and `TikTokDto` refused the post for a missing privacy level, so a direct post could not be saved. TikTok Business now has its own `creatorInfo`, in the same shape, read from `/business/video/settings/` (privacy levels, the longest video, and the account's comment, Duet and Stitch switches) and `/business/get/` (the nickname). The Business video endpoint posts publicly and has no privacy field, so a Business video shows "Public to everyone. TikTok Business has no privacy choice for videos." in place of the dropdown and carries `PUBLIC_TO_EVERYONE`; switching to a photo clears it and the dropdown returns with the account's own levels. The account's turned-off interactions are greyed out on TikTok Business too. Translated in every locale. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## The logo is the crown speech bubble

**No api, route, gate, i18n or loop change.** The brand mark changed on 2026-10-19 from the plain crown to a speech bubble whose top edge is a crown with three jewels, with three dots cut out. It is the logo that passed Google's branding review for the OAuth consent screen, which asks for the same mark on the app and the homepage. This departs from the design handoff on purpose: the prototype still draws the old crown. `BrandMark` (`ui/logo.component.tsx`, replacing `CrownGlyph`) draws it in two paths and no ids, because it can be on a page many times (every assistant message in the agent chat carries one) and an id would point the later copies at the first, which breaks when that one is hidden. It fills its tile, so `glyphClassName` is gone and callers size the tile only. Logo tiles take `bg-gradient-to-br from-pqBrandGradFrom to-pqBrandGradTo` (#8b5cf6 → #6d28d9, new tokens in both themes); buttons keep `--brand`. The favicons, apple-touch icon, `og-image.png`, `postqueen.svg`, `logo-text.svg`, `auth/calendar.svg` and the extension icons come from the brand kit. Favicon URLs carry `?v=2` because they are not hashed. Emails load `/email/logo-v2.png`, a new name because Gmail's image proxy keeps a URL's first image; `logo.png` carries the same picture for mail already sent. The gold crowns on the founding-member screens are a different shape and stay. The unused `.crown-gradient` class is removed.

## Connections gives the address the MCP server advertises

**No api, route, gate, i18n or loop change.** Connections built every address it gives agents and tools from `NEXT_PUBLIC_BACKEND_URL`, which in production is `https://app.postqueen.ai/api`, the address the app itself calls. The MCP server advertises `NEXT_PUBLIC_OVERRIDE_BACKEND_URL` (`https://api.postqueen.ai`) in its OAuth discovery, so the sign-in address on the API key page and on every agent page, `https://app.postqueen.ai/api/mcp-oauth-dynamic`, failed in clients that check the advertised resource: Codex refused it with "Protected resource https://api.postqueen.ai/mcp-oauth-dynamic does not match expected https://app.postqueen.ai/api/mcp-oauth-dynamic". The layouts now pass the override as `overrideBackendUrl`, and `connectionAddresses` (in `connections.catalog.ts`) builds the MCP, sign-in and Public API addresses from it, falling back to the backend URL as the server does. `MCP_URL` moves the `/mcp` addresses again, as it did before the Connections rewrite dropped it, but never the sign-in address. The token step of the OAuth app card took its MCP address from a fixed `https://api.postqueen.ai/mcp`; the `en` value of `conn_oauth_step_token_detail` changed with the fallback, since the bundle wins at runtime. NanoClaw's `--host-pattern` follows the MCP address it is paired with. The catalog spec now builds the production shape and checks the sign-in address against the server's own `joinBaseUrl(mcpOAuthBaseUrl(), '/mcp-oauth-dynamic')`.

## Connections copy checked against each vendor's own docs

**i18n +18 −12; no api, route, gate or loop change.** An audit of the Connections catalog against each vendor's current docs and PostQueen's own code found steps that fail today. ChatGPT no longer needs Developer mode: custom MCP servers are added at chatgpt.com/plugins with + > Add custom MCP server, Server URL, I understand and want to continue and Create as a plugin, then picked with @ in a new chat; the card says which plans can create posts (Business, Enterprise and Edu on the web; Pro reads only) and drops the Drafts and "older path" notes. NanoClaw checks the group's OneCLI agent with `onecli agents list` after saving the key (see the second pass below). Perplexity Computer follows Plugins > Add custom > Connector > Add MCP connector, and no longer says its sign-in fails or points at Settings > MCP servers. Grok Bot checks plugins under Connect apps > Your plugins > Installed, and its plugin is "in Connect apps", not the Marketplace. OpenClaw's sign-in route carries `--transport streamable-http`; the OpenClaw card and the chat doors install the skill with `-g -a openclaw`, sign the CLI in with `postqueen auth:login` (the key stays as the no-browser route), point Hermes users to its MCP setup, and give Slack and Discord the `channels.*` config patch the tokens need, Telegram `openclaw channels add`. The CLI card leads with `postqueen auth:login`. Gemini CLI no longer says it is free or that it refuses PostQueen's sign-in; free and Google AI Pro or Ultra accounts moved to Antigravity CLI on 2026-06-18. VS Code adds the server as Global > Copilot Global (`~/.copilot/mcp-config.json`, `mcpServers` with `"type": "http"`), so its card says Add to config rather than Add to mcp.json. Also: n8n is self-hosted only until the node is verified, Claude's two-step connector dialog and team rules, Claude Code sees claude.ai connectors, Cursor restarts after saving, Make's Body content type labels, Zapier's Content-Type header, Paperclip's agent types, Reel.Farm's plans and video types, HeyGen's key page, pos_ tokens kept out of URLs, Auto Post as the tab is named, and docs links that relied on redirects. The en bundle held ten of the edited keys, which win over the `t()` fallback at runtime, so those values changed with them. Keys in: `conn_chatgpt_team_note`, `conn_chatgpt_tip_plans`, `conn_chatgpt_step_create(_detail)`, `conn_chatgpt_fix_pro(_detail)`, `conn_nanoclaw_step_grant(_detail)`, `conn_gemini_tip_account`, `conn_gemini_fix_account(_detail)`, `conn_step_cli_sign_in(_detail)`, `conn_openclaw_step_sign_in(_detail)`, `conn_cli_step_key(_detail)`, `conn_docs_devin_desktop`. Keys out, none of them in any bundle: `conn_chatgpt_step_2(_detail)`, `conn_chatgpt_signin_step_1(_detail)`, `conn_chatgpt_tip_1`, `conn_chatgpt_fix_2(_detail)`, `conn_gemini_fix_1(_detail)`, `conn_perplexity_tip_2`, `conn_way_mcp_json`, `conn_way_apps_panel`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

A second pass re-read each vendor's page and corrected the first. The OneCLI that NanoClaw installs has no `grants` command and gives agents secret mode `all`, which picks the PostQueen secret up by its host, so the NanoClaw step only checks the agent; `onecli agents grants attach-secret` is offered for a selective agent on OneCLI 2.9 or later, and `onecli agents set-secrets`, which switches an agent to selective mode, is no longer offered at all. The card is back to Three commands (`conn_way_three_commands` returns and `conn_way_four_commands` from the first pass goes). The key-as-header route is now a last resort against NanoClaw's advice, and a key in the URL path is not refused by NanoClaw, it would just sit in the group's config. Paperclip's menu is Connectors (Connect your own tool > Connect your own MCP server, the App key field, Any agent or Just agents I pick, the Skills page), and a new connection starts every tool as Allowed, writes included, so the card says how to set the Write group to Ask first; its way label is now Custom connector, which retires `conn_way_apps_panel`. Slack and Discord build the bot from OpenClaw's own setup (the Slack manifest), keep their tokens in `~/.openclaw/.env`, stop the gateway around `openclaw config patch`, and add the `groupPolicy: "allowlist"` block without which the bot answers in no Slack channel and only in Discord DMs. OpenClaw wraps every `openclaw mcp add` in `openclaw gateway stop` and `start`, writes `--header` as KEY=VALUE, and takes the no-browser key from `openclaw.json` instead of a shell export, on its own card and on the chat doors. Smaller: ChatGPT asks to confirm by default and its Enterprise and Edu rules, Codex's `codex mcp login`, Claude members' Connect step and the private-network options, Cowork where Claude has no Cowork switch, Grok without the Grok apps claim, Grok Bot's MCP allowlist only if one is used, Perplexity sharing an organization connector, Hermes's `hermes mcp login`, Zed's MCP Servers indicator, Devin's v3000.3 config move, Muse in the US and Canada, and Zapier's arrays of objects. The en bundle also drops 73 `conn_*` keys that no code reads any more; the i18n list is built from `t()` calls, so that does not move it. `conn_zapier_step_in_detail` changed with its fallback.

## Every sign-in and sign-up screen states the Terms

**i18n +1 (`by_continuing_you_agree_to_our`); no api, route, gate or loop change.** 2026-10-21: only the email register form said "By registering you agree to our Terms of Service and Privacy Policy", yet sign-in opens accounts too: Google and Apple create one with no further screen, and a one-time code for an unknown address does as well. `AuthShell` now carries `AuthTermsNotice` ("By continuing, you agree to our Terms of Service and Privacy Policy.") under the form, above the Sign in / Create account footer, so the login page, its code step and the register page all show it below every provider button and the email form, and so does the OIDC sign-up shown while registration is closed. The register form's own line stays only on the screen after a provider round-trip, where AuthShell is not used, so no screen shows two. Hidden without `LEGAL_URL`, as before. The links reuse `terms_of_service`, `and` and `privacy_policy`, like the register line. Translated in every locale. The new `User.termsAcceptedAt` records the moment on each account created from here on, on the installs that show the line. `scripts/ui-migration-check.sh --update` changed `i18n.txt`.

## No withdrawal box at checkout; yearly credits come a month at a time

**i18n +2 −6 (in `purchase_terms_agree`, `purchase_terms_withdrawal`; out `billing_yearly_credits_note`, `withdrawal_waiver_checkout_required`, `withdrawal_waiver_credits`, `withdrawal_waiver_required`, `withdrawal_waiver_yearly`, `withdrawal_waiver_yearly_required`); no api, route, gate or loop change.** 2026-10-21, owner's decision: nobody is asked to give up the 14-day right of withdrawal any more, so a consumer who withdraws gets a full refund. The box that asked for it goes from the first checkout (where it stood in place of the payment form for a yearly plan), from Billing above the plan cards, and from the credits packs, with every "Tick the box" prompt and the pay bar's message for it. In its place, under the payment form, above the plan cards and under the packs, one line for every purchase, monthly included: "By paying you agree to our Terms of Service. If you are a consumer in the EU, the EEA or the UK, you can withdraw within 14 days and get a full refund.", with Terms of Service linking to `${legalUrl}/terms-of-service` the way sign-up does, and nothing where `legalUrl` is unset. It is two keys around the existing `terms_of_service` link, as sign-up builds its sentence. A yearly plan sold from now on gets its credits a month at a time, while a subscription sold before keeps getting each year's credits at once, so no "up front" is left in the copy. The first checkout only ever sells new subscriptions, so `billing_credits_per_year` there reads "credits a year, added a month at a time". Billing's plan cards are also seen by older customers, so `plan_n_credits_year` reads just "{{count}} credits a year", and the credits card keeps "Your plan adds {{amount}} each year.", which is true for both. Values changed in the en bundle as well, which wins over the `t()` fallback. New keys are in `en` only. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only. Rebased on 2026-10-22 over the sign-in Terms entry above (its `by_continuing_you_agree_to_our` stays); `--update` after the rebase changed nothing more.

## A failed post's stored reason reads as an instruction

**i18n +5; no api, route, gate or loop change.** The publish run stores a few failure reasons as fixed strings ("Refresh channel needed", "Channel disabled", "Channel setup not finished", "Subscription required"), because `post.activity` and the frozen post workflows compare them, so they stay as they are in the database. The calendar tooltip and the composer's failure banner showed them word for word, in English, and the generic fallback was a hard-coded English string. `usePostErrorText` (`launches/helpers/use.post.error.text.tsx`) turns those four into what to do ("Reconnect this channel in Channels, then schedule the post again.", and so on), and the fallback goes through `t()` as well; every other reason still shows as stored. The five reasons are now translatable: they are `t()` keys with English fallbacks, and no locale bundle carries them yet, so every language shows the English text until one does. Keys in: `post_error_reconnect_channel`, `post_error_channel_disabled`, `post_error_channel_setup`, `post_error_subscription_required`, `post_error_unknown`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Gemini CLI can sign in

**i18n +2 (`conn_gemini_tip_sign_in`, `conn_gemini_route_3_how`); no api, route, gate or loop change.** Gemini CLI 0.60 and later refused PostQueen's sign-in until v3.6.105 added the RFC 9207 `iss` parameter to the authorization response. On 2026-10-21 a full check against production passed every step (discovery, dynamic client registration, PKCE, browser approval, `iss` equal to the issuer, token exchange, and tools/list on the sign-in address). The Gemini CLI card now offers it the way Claude Code's card does: a tip after the header form, "Prefer to sign in? Add the sign-in address instead, then run `/mcp auth postqueen` in Gemini CLI and sign in to PostQueen as a workspace admin.", and a third route, Sign-in, on the sign-in address with "Run `/mcp auth postqueen` and sign in to PostQueen as a workspace admin." The key address stays the route the steps use. Both keys are `t()` fallbacks only; no locale bundle carries them. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Plan cards say what the credits buy; credits priced on two lists

**i18n +11 −1 (in `plan_ai_credits_month`, `plan_credits_images`, `plan_credits_videos`, `plan_credits_x_posts`, `plan_credits_about`, `plan_credits_note`, `plan_x_posts_use_credits`, `analytics_refresh_credits`, `analytics_refresh_confirm_title`, `analytics_refresh_confirm`, `analytics_refresh_short`; out `plan_n_credits_year`); gates `tier.monthly_credits` 4 → 0, `tier.current` 16 → 18, `billingEnabled` 65 → 67; no api, route or loop change.** 2026-10-23, owner's decision ("Credits v2" Design canvas, approved): credits are priced on two lists. Every subscription that existed before keeps today's (`legacy`); new subscriptions get `v2` (60 / 200 / 600 / 1,200 credits a month, images 1 / 2 / 4 credits whatever the shape, the default video Seedance mini 720p 5 s for 20, X posts 1 and 10 with a link, a manual X analytics Refresh charged per post read). The list is `Subscription.creditPricing`, and the frontend reads it from `GET /billing/credits` (`useCreditPricing`), so every screen that prices something prices it on the viewer's list.

This departs from the design handoff on purpose: the prototype's plan-card inventory ends with "{n} AI Images per month" and "{n} AI Videos per month" and has no block for credits. `PlanCreditsBlock` (`billing/plan.credits.block.tsx`) now leads the feature list of the Billing plan cards and stands above the two columns of the first checkout's "Included in" list: a sparkle on a brand-soft tile, "{{amount}} AI credits a month", and under it, indented, "≈ {{amount}} AI images", "≈ {{amount}} AI videos" and "≈ {{amount}} X posts" (medium images, the list's default video, plain X posts, each on its own). The info button opens "One balance for AI images, videos, Copilot and X posts. Counts are for the default image quality and video length." on a pointer, styled like the chart tooltip because the react-tooltip host is unstyled; on touch it is a line under the counts. A subscriber on the old list sees the old numbers on every card, since a plan change keeps the list. The yearly toggle no longer changes the line: a yearly plan sold now adds its credits a month at a time. The posts row gets "· X posts use credits" (`FeatureRow` and the checkout's `FeatureItem` take a `note`). The Credits card's packs ($15 / $60 / $100) each show "≈ N AI images · ≈ N AI videos", on two lines where the pack is a row. The X analytics Refresh button shows "· ~N credits" when a refresh would cost something, asks "Refresh post numbers?" first, is disabled with "Not enough credits." and Get more credits when the balance is short, and takes a line of its own on a phone. The video form starts at the list's default (Mini first) and waits for the list. New keys are in `en` only. `scripts/ui-migration-check.sh --update` changed `i18n.txt` and `gates.txt`.

## Upstream billing work, October 26 sync

**api +3 (`/billing/renewal`, `/user/delete-account-info`, `/user/subscription` as a literal fetch); i18n +14 −1 (in `delete_account_confirm_members`, `delete_account_confirm_subscription`, `delete_account_confirm_subscription_members`, `finish_trial_charge_me_now`, `finish_trial_confirmation`, `ft_action_body`, `ft_action_title`, `ft_declined_body`, `plan_meta_renews`, `plan_meta_trial_until`, `precondition_channel_used_trial`, `team_members_will_be_disabled`, `trial_banner_active_until`, `trial_feature_locked_end_trial`; out `team_members_will_be_removed`); gates `user.isLifetime` 24 → 25; no route or loop change.** 2026-10-26, upstream's billing commits adapted onto our Billing. The paywall header gets a billing history button that opens the existing list in a modal. Ending the trial asks first ("End trial and pay now"), confirms a bank's 3D Secure check in the app, and says so when the first payment is declined instead of thanking for a charge that did not happen. The downgrade and cancel warnings about team members appear only when the organization has some, and say they are disabled, not removed: the cancel dialog's note was `team_members_will_be_removed`, renamed to `team_members_will_be_disabled` with that text, which is the one key out. Account deletion says when it cancels the subscription and removes the other members (`GET /user/delete-account-info`). Billing names the next charge: the plan line reads "renews on" or "free trial until" a date from `GET /billing/renewal`, and the trial banner names the day; that read is skipped for a founding member, whose plan never renews, which is the new `user.isLifetime` gate. After an immediate plan change Billing reads `/user/subscription` with a literal `fetch` until the webhook has stored the new plan, which puts that path in the api list for the first time (it was already read through SWR). The 14 new keys, plus `end_free_trial` and `billing_pending_payment_cta`, which code already used but no locale carried, are in all 16 locales. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt` and `gates.txt`.

## October 26 upstream sync: media, MCP and HubSpot

**i18n +12 (`from_gallery`, `hubspot_installed`, `hubspot_installed_description`, `install_in_app`, `media_settings`, `media_settings_saved_on_post`, `media_settings_section_description`, `media_settings_section_tooltip`, `select_frame`, `thumbnail`, `thumbnails_and_alt_text`, `youtube_thumbnail_overrides_media`); no api, route, gate or loop change.** 2026-10-26, upstream sync PR 4 of 6. A video's media settings get "Select frame" and "From gallery" (the library in a jpeg and png only mode) in place of the old Create, Edit and Clear Thumbnail labels, which were hardcoded English. The Settings block under the editor starts with a "Thumbnails & alt text" card that opens the same dialog for each attachment (`media_settings` was already in 15 bundles, all but `ka_ge`, and is now used), and YouTube's own thumbnail picker gives way to it, with a note and Remove for a post that still carries one. The calendar opens "PostQueen is installed in HubSpot" after the HubSpot install callback, and Settings > Integrations shows an "Install in HubSpot" card; both only appear when the HubSpot app is configured. Saving the media settings of an attachment that is no media library row (one an agent or the public API added by its URL) sets them on the post and says "Saved on this post. The file is not in your media library." instead of "Alt text saved"; a failed save says "Something went wrong" and keeps the dialog open. Every new key is in all 16 locales. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Each user picks their timezone, October 26 sync

**api +1 (`/user/timezone`); i18n +2 −2 (in `automatic_timezone`, `could_not_save_timezone`; out `coming_soon`, `timezone_detected`); no route, gate or loop change.** 2026-10-27, upstream sync PR 6 of 6 (upstream `2f671180f`). The Timezone card on Settings > Account had a "Coming soon" pill and, under the browser's zone, a "Detected" line. It now holds a select: "Automatic ({{timezone}})" with the browser's zone first, then every IANA zone the browser lists (`Intl.supportedValuesOf('timeZone')`, plus UTC, which Chrome leaves out) with its offset now. Picking one saves it with `POST /user/timezone` (`User.timezoneName`) and reloads, and every date in the app is then shown in it: the calendar's week, day and month, the composer and its date picker, the post preview, the posts list and panel, notifications, billing and analytics. "Automatic" is NULL and keeps plain browser time. Those two keys were only used by the old card, so they leave the list; `timezone` and `timezone_display_description` stay, the description now saying what the setting does ("How dates and times are shown in the app. Posting times already set for a channel stay at the same moment."). `timezone`, `automatic_timezone` and `could_not_save_timezone` are in all 16 locales. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Deleting an account says a shared plan keeps renewing

**i18n +1 (`delete_account_shared_plan_renews`); no api, route, gate or loop change.** 2026-10-27, from the audit after the October 26 sync. Since that sync, deleting an account leaves an organization that has another owner instead of refusing, and only deletes the ones the account owns alone. The left organization's Stripe subscription goes on renewing on the card on file, which can be the card of the person leaving, and nothing said so. `/user/delete-account-info` now answers `sharedPlanRenews` (an owned, shared organization with a Stripe plan not already set to end), and the warning on the form and the confirmation start with one sentence when it is true: the organization stays with the other owner, its subscription keeps renewing on the card on file, and if that card is theirs they can cancel it in Billing first. The form's and the dialog's own fallbacks, `delete_account_warning` and `delete_account_confirm`, were in no locale file; they are now in all 16, so the joined text is in one language.

## A retired network leaves the composer

**i18n −7 (the retired network's Add Channel guide and its post-settings keys, plus `link`, which only its composer called; the key stays in the bundles); no api, route, gate or loop change.** 2026-10-27. The network stops taking new API access requests after 2026-10-31 and closes its public API in March 2027, and the hosted service never had its keys, so it was removed from the code, the Add Channel grid, the composer, the sign-in showcase and the empty-state art (a YouTube tile takes its place there). Lemmy's and Farcaster's settings components were renamed to `lemmy/community.tsx` and `warpcast/channel.tsx`; their stored settings field keeps its name. Three more of its keys (`label_*`) are built at runtime from input labels, so the scan never counted them; they are gone from the bundles too. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## TikTok's daily cap on accounts says the account is fine

**i18n +1 (`tiktok_daily_account_cap_reached`); no api, route, gate or loop change.** 2026-11-02. PostQueen's TikTok app passed the Content Posting API audit, and with it TikTok caps how many accounts may post through the app in 24 hours. When that cap is full, `creator_info` answers `reached_active_user_cap` and the composer used to show the general "TikTok says this account cannot post right now. Try again later.", which reads as a problem with the customer's account. That one code now gets its own line under "Who can see this video?": "TikTok limits how many accounts can post through PostQueen each day, and that limit is full right now. Your account is fine. Try again later; the limit frees up within 24 hours." Every other `cannotPost` code keeps the general line, and the Try again button stays. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Billing fixes from the November 25 upstream sync

**i18n +6 (`refund_charges_failed`, `disputed`, `charge_disputed_no_refund`, `billing_cancel_failed`, `trial_end_admin_only`, `no_ai_credits_ask_admin`); no api, route, gate or loop change.** 2026-11-25, upstream sync PR 4 (billing). The admin charges modal shows a warning when a refund fails (Stripe's reason, or "Could not refund the selected charges") and marks a charge with an open dispute "Disputed" (`text-pqDanger`); such a row cannot be selected and says why. A failed cancel on Billing says "We could not cancel your subscription. Please try again or contact support." instead of ending silently. The trial dialogs (the 406 "End trial and pay now" prompt and the reused-channel prompt) add "Only an admin of this workspace can end the trial and pay." The Payment Required dialog shows a plain member the message with one OK button, since Billing is for admins and the message now says to ask one (`payment_required` and `ok` reused); admins see it as before. The designer tells a plain member who is short of credits for an image to ask an admin instead of opening Billing. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## November 25 upstream sync: channel checklists, extension reconnect, page picker

**api +1 −1 (in `/integrations/social/${identifier}${query`, out `/integrations/social/${integrationData.identifier}`); i18n +24 −13 (in `back_to_postqueen`, `channel_posting_now`, `channel_stays_draft`, `channel_stays_published`, `channel_stays_scheduled`, `channel_tick_to_post_again`, `channel_tick_to_post_again_now`, `channel_tick_to_post_now`, `channel_will_post_again`, `channel_will_post_again_now`, `channel_will_post_now`, `delete_from_channels`, `delete_from_one_channel`, `delete_post_choose_channels`, `delete_published_post_note`, `draft_post_choose_channels`, `instagram_original_sound_not_linked`, `post_date_passed_post_now_warning`, `post_now_choose_channels`, `schedule_post_choose_channels`, `unticked_channels_saved_note`, `update_and_post_now`, `update_and_reschedule`, `update_post_choose_channels`; out `delete_all_channels_cancels_scheduled`, `delete_from_all_channels`, `delete_only_from_channel`, `delete_post_from_all_channels_question`, `draft_all_channels`, `draft_post_in_all_channels_question`, `only_channel_name`, `post_now_all_channels`, `post_now_in_all_channels_question`, `refresh_channel`, `schedule_all_channels`, `schedule_post_in_all_channels_question`, `this_channel_needs_to_be_refreshed`); no route, gate or loop change.** 2026-11-25, upstream sync PR 5 (fixes-2). The owner asked for upstream's per-channel checklist (`e4798dea3`): the Delete, Post now, Update / Schedule and Save as draft dialogs of a post saved for several channels list the channels with their status, what the save does to each, and a tick where the save can change one; the old "all channels or only this one" dialogs and their eleven keys are gone (three were ours). The dialog is not in the design handoff, which has no multi-channel save: it is drawn like the page picker's list (checkbox rows, `ChannelAvatar`, pq tokens) in a `compact: 460` modal with `ModalFormActions`, the danger button for Delete. The extension connect moved into `useExtensionConnect`, so Reconnect on a browser-extension channel goes through the extension instead of opening the state id as a url; its connect request is now built with `URLSearchParams`, which is the api line in. The analytics pane of a channel whose token is dead says "reconnect" with keys that already existed and sends the person to Channels, as every reconnect off that page does, so it no longer requests a connect url itself (the api line out; Analytics' channel menu still does) and `refresh_channel` and `this_channel_needs_to_be_refreshed` leave (the second also from the locales). The Reel audio picker explains original sounds, and the Facebook and Instagram page pickers show a page that was not granted in the Facebook dialog as not selectable, with "Back to PostQueen" on the full-page landing; those two captions are read through a variable, so the scan does not list them. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Connect links from the API and the MCP, November 25 sync

**api +1 (`/integrations/public/connect/${token}`); i18n +12 (`connect_link_automate`, `connect_link_close`, `connect_link_connecting`, `connect_link_continue`, `connect_link_continue_to_site`, `connect_link_expired`, `connect_link_expired_description`, `connect_link_next`, `connect_link_redirect`, `connect_link_system`, `connect_link_title`, `connect_link_trust`); routes +1 (`/(app)/integrations/connect/[token]/page.tsx`); no gate or loop change.** 2026-11-25, upstream sync PR 10 (mcp). The owner took upstream's connect links (`df1eac308`, `3c5134e4c`, `4823080b4`): `POST /public/v1/integrations/connect` and the MCP's `integrationConnectTool` hand out a link to an unauthenticated page that says what connecting a channel means before it sends the person to the platform. The page is not in the design handoff: it is drawn like the OAuth consent page (the blurred brand and pink backdrop, `PostQueenLogo`, a `bg-pqPop` card, pq tokens, the one `Spinner` while the link loads), with no app chrome even when signed in, because the channel goes to the link's workspace and not the one open in the app. Upstream's hex colours, Postiz logo and "Secured by" footer are left out. Upstream sends the browser to the caller's `redirectUrl` on its own once the channel is connected; here the confirmation in `continue.integration.tsx` offers it as a "Continue to <host>" button (`connect_link_continue_to_site`), and the page names that host before the person continues. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt` and `routes.txt`.

## YouTube's official mark and Made with AI, November 25 upstream sync

**i18n +4 (`facebook_made_with_ai`, `label_description`, `youtube_description_is_post_text`, `youtube_made_with_ai`); no api, route, gate or loop change.** 2026-11-25, upstream sync PR 7 (labels). YouTube's API policies allow only its official mark, never rounded, recoloured, dimmed, covered or under 20 px high, so the composer draws it through `PlatformMark` (`new-launch/channel.avatar.tsx`, catalog in `channel-picture.ts`): on a solid plate, hanging off a round avatar's corner or set beside a small one (the version tabs), and in its official monochrome version where a channel is shown unselected or locked, instead of greying it. Wrappers that dimmed a whole channel chip now pass `dimClassName` to `ChannelAvatar`. The YouTube settings show the post text as the video's description (read only, with "Your post text is the video description. Edit it in the editor.") and call the privacy choice "Privacy Status" (`label_privacy_status`, through FormChoice's `translationKey`, so the scan does not count it); the YouTube preview shows the title and the privacy status. YouTube, Facebook, Instagram and Threads settings get a Made with AI box like X's and TikTok's (`label_made_with_ai` was already called by those two and is now in the bundles). Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## A post that may be out says to check first; a spent connect link says so

**i18n +1 (`post_unconfirmed_check_first`); no api, route, gate or loop change.** 2026-11-25, from the release check before v3.6.176. The composer's banner for a failed post ends with "Fix it, then schedule it again or post it now." For a post that was sent but never confirmed, the reason before it says to check the account before posting again, so that ending told the person to risk a duplicate. For that post the banner now ends with "Check the network first. If the post isn't there, schedule it again or post it now."; every other failure keeps its ending. The stored errors that mean "sent but not confirmed" and the notice they are read as moved from `posts.service.ts` to `post.error.message.ts`, so the composer can tell (`isUnconfirmedPostError`). Since #428 a connect link is spent once it connects a channel, and its page said only "Connection links work for one hour." `connect_link_expired_description` now reads "This link has already been used or has expired. Ask whoever sent it to you for a new one." (the backend answers both with the same 404). Both keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## YouTube's official mark wherever a platform icon shows

**No api, i18n, route, gate or loop change.** 2026-11-26, #439, a follow-up to #430. #430 drew YouTube's official mark in the composer and its previews only; the rest of the app still drew the square `youtube.png`, cropped round, as a corner badge, or as the stand-in for a channel photo that is missing or still loading. Every remaining place now checks `isBrandMark` and draws the mark through `PlatformMark` or the brand-aware `ChannelAvatar`, and keeps its old markup, untouched, for every other network. Calendar cards (month, week, day, list) and the posts panel lead with the mark at its 20 px minimum and the channel's photo or initial (`BrandMarkLead` in `new-launch/channel.avatar.tsx`); the mark reaches into the card's padding rather than growing the row, so the week view still packs its hours by `WEEK_PREVIEW_H`. The Channels list and header, the analytics channel lists and header, the shared pick list, the plugs list and the post URL picker use `ChannelAvatar` (the mark on the avatar, or beside one narrower than the mark); the channel filter's stacked button shows only the photo or initial, as before. The analytics "All channels" mosaic lets nothing overlap the mark, and analytics post thumbnails hang it off the corner and show the initial, not the icon, while the thumbnail loads. Add Channel (the tile, which had its own `youtube.svg` case, and both connect steps), the getting-started strip, the connect-link page, the sign-in showcase and the admin import modal draw the bare mark. A disconnected channel's header and the internal-plug picker dim only the avatar, which shows the official monochrome mark, as #430 does in the composer. The headers (Channels, analytics) link the mark to the channel, as the composer's settings header does, and like the public preview page's avatar they no longer fall back to the square icon when there is no photo: the mark itself is the face. The mark is never under 20 px high, so it is about 29 px wide where the icon was 13 or 16: a YouTube week card or month chip queries its own width (`@container`, brand marks only) and hides the channel photo before its time would be cut, so the time stays whole wherever the card can hold it (at 1440 with the posts panel open the photo goes). The mark never hides, since it is what tells the network apart: on a card too narrow for both (900), the time cuts, as the other networks' does. Other networks' cards are unchanged, and no card changes height. Left: the emails and the empty-state art (see `docs/upstream-sync.md`, November 2026, "Left for later"). `scripts/ui-migration-check.sh` moved no baseline.

## The OAuth consent page names the workspace it grants

**i18n +2 (`oauth_consent_workspace`, `oauth_consent_workspace_switch`); no api, route, gate or loop change.** 2026-12-08, upstream sync December 2026 (sec-oauth). The page an OAuth app sends a person to now shows which workspace the access is granted to ("Access will be granted to this workspace", the workspace name, or a `Skeleton` line while it loads), and, when the person belongs to more than one, "To connect another workspace, switch to it in PostQueen and open this page again." Authorize sends that workspace with the approval, and the backend refuses it with 409 if the active workspace changed in another tab meanwhile, so the code never goes to a workspace the page did not name. The block is not in the design handoff: it is drawn with pq tokens (`bg-pqInner`, `text-pqMuted`, the inset border) inside the existing card. If the workspace cannot be read, the block is left out and the approval goes to the active workspace as before. The page also no longer sends the browser to a redirect address with a scheme the browser would run (a web or an app address is still followed). Both keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Analytics compared with the previous period, December 8 upstream sync

**i18n +6 (`analytics_change_down`, `analytics_change_points`, `analytics_change_up`, `analytics_latest_value`, `analytics_more_metrics`, `analytics_period_total`); no api, route, gate or loop change.** 2026-12-08, upstream sync PR AN (upstream `a82b172da`, `7c96f7813`, `4d513f10f`; their UI files were not taken). The analytics tiles of a Facebook, Threads, YouTube or LinkedIn Page channel show how the period compares with the one before it, as the trend chip of the prototype's analytics tiles (`pagesVals()`): a pill with a triangle, `pqOk`/`pqWarn` on their soft tokens, in percent of the previous value, or in percentage points ("pp") for a rate. It is hidden when the platform loaded no previous period, when that period was 0, and when nothing moved; its title says the change and the previous value in words. The prototype shows the chip on every network: X never gets one (each read is billed, and it stays a manual Refresh), nor do Instagram, Pinterest, Google Business or TikTok, whose APIs cannot give the earlier window. A tile whose metric is not a point a day (X's window total, a level such as TikTok followers) shows its value with "Total for the period" or "Latest value" under it instead of a sparkline that would draw a ramp from 0. The splits a platform sends (Facebook reactions and click types, Instagram content type, audience, story navigation and profile activity) are panels drawn like the "By channel" mix: a segmented switch between the metrics a split covers, a stacked bar and a legend with counts and shares, in the ring's palette. Metrics past the eighth tile are listed under "More metrics". Under 640px the tiles go one column, as the design's 300px tile minimum gives there, so a label keeps its room next to the chip. A post's Statistics shows the same panels, and its cards are totalled by the same rule as the channel view (a sum, an average or the latest value). The Statistics action on a calendar post is left out when the channel's platform has no post statistics (`postStatistics: false` on `/integrations/list`) and short links are off, since the window would be empty. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The account page shows the user ID

**i18n +1 (`user_id`); no api, route, gate or loop change.** 2026-12-08, upstream sync December 2026 (fixes-b, upstream `cf2a3c09e`). The Profile card in Settings → Account shows the user's ID, selectable for copying, to accounts that signed up with Farcaster, a wallet or single sign-on: they may have no real email, so they had nothing to give support to find their account. Every other account sees the card as before, and the Email row stays for everyone. Upstream put the ID in the authentication line of its old settings page, which this fork does not have; here it is a row under Email, below a `border-pqLine` hairline, the label in `text-pqMuted` and the value in `font-mono text-pqText`. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Search posts by keyword from the calendar

**api +1 (`/posts/search`); i18n +9 (`load_more`, `no_more_posts_found`, `no_posts_found`, `search_posts`, `search_posts_failed`, `search_posts_hint`, `search_posts_keep_looking`, `search_posts_no_results_hint`, `search_posts_placeholder`); no route, gate or loop change.** 2026-12-08, upstream sync December 2026 (post-search). Upstream's keyword search (`52ccf484e`, `8463b05e0`, `d34fca248`, `c00481725`) gets a search button in the calendar's own toolbar, beside the channel filter (one row with it on phones, where the toolbar stacks), and only when the workspace has channels; the app header and rail keep their inventory. The toolbar now wraps onto a second row when its controls do not fit (`md:flex-wrap`): on main they already ran past the calendar on tablets and at 1180 with the rail pinned and the posts panel open, and the button would have pushed them further. The dialog is not in the design handoff: it is drawn with our modal, the calendar's list rows (`ListItem`, which takes `withDate` here so a row shows its date, and lets its chips wrap under a full date on a narrow row), `Skeleton` rows as tall as a two-line result row (99 px, 125 px on phones, where the chips wrap) while a page loads, `EmptyState` when nothing matches, and the date-range, customer and channel filters, which start from the calendar's and do not change it. ArrowDown and ArrowUp move between the field and the results; Enter or Space opens one. A result opens the composer as a calendar card does, and closing the composer comes back to the search (`AddEditModal` and `ManageModal` take an `onClose`). Upstream's search icon, its `global.scss` date-picker icon and its customer selector arrow are left out. Every new key is in all 16 locales and `i18n.lock`, and so is `clear_search`, which the agent page already called but no catalog had. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## The page picker counts the plan's room and marks pages that are channels

**api +1 (`/integrations/provider/${continueId}/limits`); i18n +5 (`page_already_connected`, `channels_left_on_plan`, `no_channels_left_for_page`, `no_channels_left_on_plan`, `select_one_page_or_account`); no route, gate or loop change.** 2026-12-08, upstream sync December 2026 (multi-page). The page picker after a Facebook, Instagram, LinkedIn Page, Google Business Profile, YouTube or Tumblr sign-in takes the room the plan has from the server (`maxNew`, a count; none without billing) and stops new picks there. While the plan takes fewer pages than there are to add, a line says how many channels are left; once they are used, an amber note says so and the other new pages are dimmed, cannot be picked, and say why on hover ("Unselect one to pick a different page" only once a new page is picked; with none picked, "No channels left on the plan for a new page."). When nothing that can be picked fits, the connect page offers "Back to PostQueen" as it does for pages that cannot be picked. Select all picks within the room. A page that is a channel of the workspace already is marked "Already connected" and never capped, since picking it reconnects it. A connect link made without `allowMultiple` gives a one-page picker: radio buttons with one tab stop and the arrow keys (the radio group pattern), no Select all, and the subtitle "Select the {{provider}} page or account to connect." The room a connect page is told is at most the listed pages that are not channels, which changes nothing on screen. The Configure Channel dialog reads its room from the new `GET /integrations/provider/:id/limits` each time it opens, and shows the one `Spinner` until that opening's count is back (a cached count from an earlier opening is not used). Nothing here is in the design handoff: the marks, line and note are drawn with pq tokens beside the picker's existing pills and the Channels page's amber note. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt`.

## Music pickers play the attached track; a failed invite email copies the link

**i18n +4 (`instagram_audio_preview_unavailable`, `invitation_email_failed_link_copied`, `tiktok_music_library_only`, `tiktok_music_preview_unavailable`); no api, route, gate or loop change.** 2026-12-08, upstream sync December 2026 (fixes-d, upstream `e09a35a7b`, `0191be3cf`). The TikTok Business music and Instagram Reel audio pickers take upstream's behaviour: the attached track's card has a play/stop button (the stored track has no preview link, so it is looked up again, with "Preview unavailable" when it cannot be), and search rows have separate play and add buttons, so clicking a row no longer attaches the track. TikTok's label gets a tooltip that only trending tracks from its commercial music library can be attached. Neither picker is in the design handoff: both are redrawn with pq tokens instead of the old `newBgColorInner` / `newTableBorder` palette (upstream's `text-[#A3A3A3]` is left out), with labelled buttons, our `Input` well, the one `Spinner`, and `PlayIcon` / `StopIcon` added to the shared icons. The TikTok location picker beside them is redrawn the same way, with no behaviour change. A team invite whose email cannot be queued now answers with the link and `emailFailed`: the teams screen copies the link and says "The invitation email could not be sent. The link was copied to your clipboard" as a warning toast. Every new key is in all 16 locales and `i18n.lock` (`play` and `stop`, already called and already in `en`, are now in the other locales and the lock). `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The review ask: a banner above the calendar and a link page, off until REVIEW_ASK_URL is set

**api +2 (`/user/review-ask`, `/public/review-ask/${action}`); i18n +11 (`review_ask_title`, `review_ask_description`, `review_ask_description_any`, `review_ask_button`, `review_ask_button_any`, `review_ask_stop_button`, `review_ask_stop_title`, `review_ask_stop_body`, `review_ask_stop_done`, `review_ask_link_invalid`, `review_ask_opening`); route +1 (`/(app)/(preview)/review-ask/[action]`); no gate or loop change.** 2026-12-08, upstream sync December 2026 (review-ask, upstream `88de107f3`, redrawn rather than taken). With REVIEW_ASK_URL set to an https address, a person 30 days past sign-up sees a banner above the calendar's toolbar until they click through, say "Don't ask me again" or close it (closing ends the banner only; the digest email asks go on). Unset, the layouts tell the calendar so (`reviewAskEnabled`) and the banner is not mounted, so nothing is fetched. The banner is not in the design handoff: it is drawn like the Channels page's notices, on `bg-pqBrandFaint` with a `--brandSoft` inset line, a `pqBrandSoft` star tile (left out on phones, where both buttons then fit on one line), a `pqBrand` button, a quiet "Don't ask me again" and the close icon; buttons are 32 px, 44 px on touch. The copy names the review site only when the URL's host is one the backend knows (Trustpilot, G2, Capterra and a few more), with `_any` keys otherwise. `/review-ask/review` and `/review-ask/stop` are where the email's links land, signed in or not (on the proxy's public list): the review link records the click and moves on to the review page, "Don't ask me again" waits for its button, and anything the backend does not accept, every link while the ask is off included, says "This link no longer works" (at once, without a request, while the ask is off); a request that failed offers to try again. Drawn like `/unsubscribe`. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt` and `routes.txt`.
## Comment automations, shipped switched off (December 8 upstream sync)

**api +2 (`/automations/${automation.id}`, `/automations/${automation.id}/activate`); i18n +82 (`comment_automation`, `comment_automations`, `subtitle_comment_automations` and 79 more `comment_automation_*` / `comment_automations_*` keys); routes +1 (`/(app)/(site)/automations/page.tsx`); gates +1 −1 (`tier.automation_runs` 1 in; `billingEnabled` 67 → 69); no loop change.** 2026-12-08, upstream sync PR AU (upstream `b643351d7`, `6359bcd1d`, `aaf9f4f44`, `e706ce3d8`, `67e631534`, `67a464935`; their UI files were not taken). Facebook and Instagram can answer comments with a public reply and a private message. Nothing of it shows until `AUTOMATIONS_VERIFY_TOKEN` is set (and `AUTOMATIONS_WEBHOOKS_ONLY` is empty): no panel, no page, no composer picker, and `/automations` redirects to the calendar; with the switch off the Channels, Add Channel, composer and Settings screens were compared with origin/main at 1440 dark and 420 light and are the same. Switched on, there is no rail item: a Facebook or Instagram channel in Channels gets an "Automations" block drawn like the Auto-Plugs rows (`bg-pqPop`, the inset border, the status chip, `Skeleton` while the list loads) with a Reconnect button when the channel lacks the messaging permissions, and a link to `/automations`. That page is drawn like `/plugs` (the 260 px column over `gap-[1px]` on `bg-pqLine`, `TwoColumnDetailDrawer` on phones, `PageContentSkeleton`, `ChannelsPageEmpty` for no Facebook or Instagram channel), with the shared `Tabs`, `Slider` and `deleteDialog`; the editor is a modal of `FormSection`s with `FormChoice`, `Select`, `ChannelPickList`, `modalTextareaClass` and `ModalFormActions`. The composer's Facebook and Instagram settings get a "Comment automation" select. Only workspace admins see the create, edit, switch and delete controls. The picker, page and panel are not in the design handoff. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt`, `i18n.txt`, `routes.txt` and `gates.txt`.

## Members see webhooks, Integrations and the shortlink choice read-only

**i18n +6 (`api_key_rotate_failed`, `heygen_voice_failed`, `integrations_admin_only`, `shortlink_admin_only`, `team_removed_admin_rotate_key`, `webhooks_admin_only`); no api, route, gate or loop change.** 2026-12-08, security fix (csrf-and-roles). Changing a webhook, and adding or removing a third-party API key, is now for workspace admins, as saving the shortlink choice already was. A member (`USER`) still sees Settings → Webhooks, Integrations and the Shortlink Settings card, but without the controls the server refuses: the webhook rows lose Send Test, Edit and Delete and the Add button gives way to a line in `text-pqMuted` ("Only an admin of this workspace can add, change or test webhooks."); the Integrations cards lose Add API key, Update key and Disconnect, a line above the grid says so and that connected services still work in the composer and Media, and a key-based card has no footer; the shortlink buttons are disabled, the chosen one still marked, with "Only an admin of this workspace can change this." under them. Removing an admin from the team shows a warning toast suggesting a new API key, since admins could see it. Rotating the API key reports a refusal instead of a new key, saving a set or signature that was deleted in another tab says so instead of reporting it saved, and HeyGen's "write the script" keeps the text and says so when the script cannot be written (no credits left opens the usual Payment Required dialog instead). None of this is in the design handoff; every line reuses the panes' existing muted-text style. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Opening an invite meant for another address says so

**i18n +1 (`invite_for_other_email`); no api, route, gate or loop change.** 2026-12-09, security fix follow-up (csrf-and-roles). A signed-in person who opens an invite link that was emailed to another address joins nothing, as before; the proxy now carries `?invite=other_email` to the calendar or analytics page and a warning toast says "This invitation was sent to another email address. Sign in with that address to join the workspace." (`InviteNotice` in the app layout, shown once; the flag is then removed from the address). The Webhooks pane shows a member each URL as its scheme and host only (`https://hooks.example.com/•••`); admins see it whole. Neither is in the design handoff: the toast is the app's existing one. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## A plan our team set up by hand says so on Billing

**i18n +1 (`plan_meta_set_by_team`); gates: `user.isLifetime` 25 → 26.** A subscription no payment provider sells (a `manual` row: a plan our team granted, such as a reviewer's demo) showed the plan cards' Upgrade, Switch and Cancel buttons, and each answered "please try again" because no provider can change it. `/user/subscription` now returns `platform: null` for such a plan (it left the field out, like a plan the page has only just created), and Billing rests those buttons and puts "set up by our team, write to support@postqueen.ai" in the plan line. The extra `user.isLifetime` read keeps founding members, who have a page of their own, out of it.

## Media library search by file name; a past calendar hour takes no drop

**i18n +2 (`no_media_match_search`, `search_media_by_name`) −2 (`channel_disabled_upgrade_plan`, `select_or_upload_media`); no api, route, gate or loop change.** 2026-12-08, hardening batch 1 (calendar, media, channels). The media library gets back the search by file name that the redesign (`ae1262b89`) left out, as the prototype draws it in both places. On /media (`pagesVals()` isMedia) it is the settings search's field, the glyph inside, `bg-pqInner`, the inset border and `--brand` on focus, 210 px and 36 px high in the toolbar before Select and the view switch, on its own row on phones. In the picker (the prototype's library sheet, `libraryOpen`) it is the full-width 44 px field on `bg-pqBg` without the glyph at the head of the sheet beside Upload, where it was before `ae1262b89` replaced it with the line "Select or upload media." (that line, and its key, go). Text is 16 px on touch, and the clear button inside the field is 44 px there. The search runs 300 ms after the last key (Enter at once), starts the list over from its first page, clears a bulk selection and waits while a bulk delete runs, as the tabs do; an upload ends it, so the new file shows. While the next answer loads the files on screen stay (`keepPreviousData`; the ghost only before any answer), and an empty answer says "No media matches your search" with a "Clear search" button instead of the empty library's "Nothing here yet". The All / Images / Video tabs and the picker's locked kind filter on the server now (`GET /media?type=`, with the same path rules as the library), so a page holds 18 files of that kind instead of that kind's share of 18. In the calendar, a week, month or day cell whose hour passes while the calendar stays open now turns past (one hour clock in `calendar.context.tsx` instead of a per-cell timer that stopped after its first tick), and a drop on a past hour is refused with the existing "Date passed" string as a warning toast; the touch Move sheet refuses a past minute the same way and stays open with the time that was picked, and its picker offers no past time. A drop on the current hour lands at the next five-minute mark rather than the hour's start, which had already passed, and the "What do you want to do?" modal and the "Scheduled for" toast show that time. When the media list request fails, both grids show "Something went wrong" with "Try again" (the search dialog's `EmptyState`, existing keys) instead of an empty state. The calendar's channel filter lists only the selected customer's channels and is cleared when the customer changes. `channel_disabled_upgrade_plan` was called only by `MenuComponent` in `launches.component.tsx`, which nothing rendered; it went with it. Both removed keys stay in the catalogs. Both new keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The OAuth consent page names where a self-registered app sends the answer

**i18n +2 (`oauth_consent_redirect_to`, `oauth_consent_self_registered`); no api, route, gate or loop change.** 2026-12-08, public API hardening (December 2026). An MCP client that registered itself (dynamic client registration) chose its own name, and nothing checks it. For such a client the consent page now shows, under the app's name, the host the answer goes to ("After you choose, you will be sent to", then `claude.ai`, `127.0.0.1:33418` or `cursor://anysphere.cursor-mcp`) and "This app registered itself, so PostQueen has not checked its name. Continue only if you started this connection and recognize this address." An app registered in Settings shows the page as before. The block is not in the design handoff: it is drawn like the workspace block beside it (`bg-pqInner`, the inset border, `text-pqMuted` label and note, the host in `font-semibold` inside a `bdi` so it reads left to right in Hebrew and Arabic). A member who is not an admin can now Deny on this page (Authorize stays admin-only), which sends the app `access_denied`. Both keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Plain textareas for plug, Auto Post and signature text; Made with AI ticked for generated media

**gates −5 (`billingEnabled` 69 → 64); i18n +1 (`copilot_message_paste_cut`); no api, route or loop change.** 2026-12-09, hardening batch 2 (AI features). `@copilotkit/react-textarea` 1.72 sends nothing (its suggestions and its Cmd+K editor are stubbed out upstream), so the plug text, the Auto Post text and the signature are plain textareas, the branch that already existed for accounts without AI, with the same classes. The CopilotKit providers on `/copilot/chat` in `new-layout/layout.component.tsx` and `preview/preview.wrapper.tsx` served only those fields and are removed, with the `aiAvailable` helper they called: those were the five `billingEnabled` reads (the helper's two, the two calls and the preview wrapper's destructuring). The AI gate itself is unchanged in `useAiAvailable`, which the Copilot page and the composer still mount their own providers behind. The composer ticks a channel's own "Made with AI" checkbox when media our generators made is attached (the key comes from `/integrations/list` as `aiLabelSetting`). The Copilot inputs (`AutoResizingTextarea`) stop at 20,000 characters, and a paste that limit cuts shows a warning toast ("AI Copilot messages can be up to 20,000 characters, so the pasted text was cut."), in all 16 locales and `i18n.lock`. The backend routes `/copilot/chat`, `/copilot/credits` and `/copilot/:thread/list` are removed (the api list holds only what the frontend calls, and none of them was in it), and the public API gains `POST /public/v1/generate-video/start` and `GET /public/v1/generate-video/status/:jobId`. `scripts/ui-migration-check.sh --update` changed `gates.txt` and `i18n.txt`.

## Instagram music list, TikTok photo prompts and processing line, Facebook Made with AI box

**i18n +6 (`instagram_audio_login_expired`, `label_who_can_see_this_post`, `this_cannot_be_changed_once_photo_posted`, `tiktok_processing_notice`, `your_photo_will_be_labeled_paid_partnership`, `your_photo_will_be_labeled_promotional`) −1 (`facebook_made_with_ai`); no api, route, gate or loop change.** 2026-12-09, Meta and TikTok fix batch (wave 2). An Instagram (Facebook Login) channel keeps posting once the Facebook login it was connected with expires (its Page token does not), but Instagram's music list still needs that login: the audio picker then says so in place of "No audio found" ("Instagram's music list is not available: the Facebook login this channel was connected with has expired. Posts still publish."), in the list's existing `text-pqSoft` line. The TikTok composer words its prompts for what is posted, as TikTok's Content Sharing Guidelines do ("Your photo/video will be labeled as ..."): on a photo post the disclosure box says photo and the privacy label reads "Who can see this post?"; the English of the two video prompts now says "labeled as" too. Under the consent line a second `text-pqMuted` line says a post may take a few minutes to process and appear on the profile (guideline 5d). TikTok Business photos show the Made with AI box (the API takes the label on photos since 2026-11-27); its wrapper, which only hid the box there, is gone. Facebook's Made with AI box shows only where Facebook takes the label (text, link and photo posts, and stories with a video), as Instagram's does, so it uses the shared `label_made_with_ai` and `facebook_made_with_ai` is no longer called (it stays in the catalogs). None of this is in the design handoff; every line reuses the neighbouring line's style. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## YouTube: Made for kids starts from the channel, and an "Includes paid promotion" box

**i18n +4 (`youtube_paid_promotion`, `youtube_made_for_kids_default`, `youtube_made_for_kids_default_hint`, `youtube_made_for_kids_default_description`); no api, route, gate or loop change.** 2026-12-09, X and YouTube fixes (December 2026). The composer's YouTube "Made for kids" choice no longer starts on No: it starts on the channel's own answer, which YouTube gives when the channel is picked (`status.madeForKids`, kept as a "Made for kids" entry in the channel's publishing options, where it gets its own title, Yes or No and the line "Where Create Post starts each new video." instead of the generic "Applies to every post on this channel."), and with no answer from YouTube neither is selected and saving asks the person to choose. Below "Made with AI" a new "Includes paid promotion" checkbox (unticked) declares paid product placement, drawn like X's "Paid partnership" box with the same 🤝 icon. Neither is in the design handoff; both reuse the composer's `FormChoice` and `Checkbox`. A Copilot card opened in Create Post and a saved set now bring the "made by our generators" mark of their media with them, so the channel's "Made with AI" box ticks as it does for media attached in the composer; a saved set now brings its media back at all (it kept them under `image`, the composer read `media`). Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The checkout asks only for the card and the country

**i18n −1 (`billing_billing_address`); no api, route, gate or loop change.** 2026-12-09, checkout conversion fix. The embedded checkout asked for a full billing address (name, country, street, city, postcode) above the card, because the session was created with `billing_address_collection: 'required'` so Stripe Tax had a location. Stripe Tax needs only the country, and a postcode where the country uses one, so the session now uses `'auto'` and the Payment Element asks for those itself, under the card fields. The tax location was checked in test mode: a trial started with only a country and postcode leaves the customer with that address and a tax location read from it (`source: billing_address`). The "Billing Address" heading and `BillingAddressElement` go, and the card now comes before the optional company details, so the order is the wallet buttons, the card, then "Company details (optional)". This departs from the prototype's checkout, which draws the address block: the design does not decide what Stripe has to collect. Its key stays in the catalogs. The trial headline's line under it ("Add a card to unlock every channel, the AI editor and analytics") promised X and AI Copilot, which stay locked until the first payment; it now reads "Add a card to start scheduling posts and tracking your analytics. Nothing is charged until your trial ends." (English fallback only; the key was never in a catalog). `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Invite refusals say why; the Configure Channel count says when it could not be read

**i18n +4 (`invite_already_used`, `invite_expired`, `invite_no_team_seats`, `page_limits_load_failed`); no api, route, gate or loop change.** 2026-12-09, core fix batch (wave 2). A signed-in person who opens an invite link that joins nothing is now told why, not only when it was emailed to another address: the link expired or is not an invite ("This invitation has expired or the link is not valid. Ask the workspace admin to send you a new one."), it was already used, or the workspace's plan has no team members. `/user/join-org` answers each as a `reason`, the proxy carries it on as `?invite=`, and `InviteNotice` shows the same warning toast it shows for another address. The Configure Channel dialog asks for its page count once instead of retrying forever, and a retry no longer puts the spinner back over the picker and loses what was picked: the picker opens once either answer is in, and when the count could not be read an amber line above it says "Could not check how many more channels your plan allows. Saving still checks it." (drawn like Add Channel's notice, `bg-pqAmberSoft`). In Create Post, "Just update the post details" is offered only where the server takes it, as the calendar already does: not for a scheduled post moved to a time that already passed. None of this is in the design handoff. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## A comment on a post preview rings the team's bell

**i18n +1 (`open_preview`); no api, route, gate or loop change.** 2026-12-09, tracking and preview alerts (wave 2). When a guest, or an account from outside the workspace, comments on a post preview, the workspace gets an in-app notification (`Ana (guest) commented on a post preview: "…"`, or "replied on" for a reply), at most once an hour per preview, linking to `/p/<id>?share=true`. In the notifications panel a row with a `/p/` link gets an "Open preview" button in the existing CTA style, which opens the preview in a new tab as the calendar does (a preview's address is one the ads tags and DataFast must not see, and only a full page load leaves them out), and its look and button come from the link, not from the comment's words, so a guest's text cannot dress the row up as a channel or billing alert. Not in the design handoff; nothing new is drawn. The key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Finish trial keeps the trial when the card is declined; paywall and FAQ copy that was not true

**i18n +5 (`billing_and_start_posting`, `billing_first_purchase_hero_sub`, `billing_pick_your_plan`, `ft_declined_trial_kept_body`, `ft_pay_with_another_card`); no api, route, gate or loop change.** 2026-12-09, checkout conversion fixes. "End free trial" no longer locks the account when the card is declined: Stripe now holds the change back until the first payment goes through (`payment_behavior: 'pending_if_incomplete'`), so a declined card leaves the trial running. The dialog then says "Nothing has changed: your free trial continues as before. Pay with another card to end it now, or keep using your trial." and its button reads "Pay with another card" (it opens the same invoice as before). A trial that already ended the old way keeps the existing wording. The paywall showed "Pick up where you left off" and "Resubscribe" to anybody without a trial, including someone who has never paid; that wording now needs an ended subscription (`subscriptionEndedAt`), and a first purchase without a trial reads "Pick your plan" with "and start posting" in the brand colour, and "Schedule posts and track your analytics in one place. Cancel anytime from settings." (the design draws no such state, so it takes the shape of the other two). The checkout answer now says whether it is a trial; when the server gave none, the page reloads the user so "Your first 7 days are free" does not stay up. The payment form's load error tells the customer what to do instead of naming a developer setting, and the coupon hint no longer mentions a missing key. Before a trial starts the bank is asked to hold $1 on the card, released at once, as Postiz does (`trialCardHoldDeclined`); a card it declines starts no trial, and the checkout's existing "We could not validate your payment method, please try again" says so. The FAQ answer about it now opens with "Not during your trial." and says nothing is charged until the trial ends, in all 16 locales. The two dialog keys are in all 16 locales and `i18n.lock`; the three paywall keys are English fallbacks only, like the rest of that hero. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The checkout says how much VAT the price includes

**i18n +1 (`billing_tax_included_amount`); no api, route, gate or loop change.** 2026-12-09, VAT-inclusive prices. Plan prices, credit packs and the founding charge are now VAT-inclusive (`PRICE_TAX_BEHAVIOR` in `stripe.service.ts`): the listed price is what an EU consumer pays, a business with a valid VAT number in another EU country pays the same price with no VAT (reverse charge), and where Stripe Tax collects nothing the price is the price. The checkout's Tax row therefore shows the VAT inside the total ("$9.48 included") instead of an amount added on top. Subscriptions made before keep their tax-exclusive price until they change plan, when the new price is the inclusive one. The key is fallback-only, like its row label `billing_tax`.

## The activation step can go back for a mistyped address; sign-in says when a provider did not verify the address

**i18n +2 (`provider_email_not_verified`, `wrong_email_address`); no api, route, gate or loop change.** 2026-12-09, account linking hardening. Email+password sign-ups now wait on their activation link whenever the install can send mail, as upstream does it (`REQUIRE_EMAIL_ACTIVATION=false` opts out), so more people see the "Activate your account" step. Under its "Already activated? Sign In" line a second line in the same style says "Used the wrong address?" with a "Create one" link back to the sign-up form (the auth footer's existing `create_one` key), left out where registration is closed, as the footer's is. The resend form above it is unchanged; `/auth/resend-activation` is now capped per address and sender like the other sign-in emails, and still answers the same either way. A Google or Apple sign-in whose address the provider did not verify, and that no account is linked to, used to land back on the sign-in page without a word: the sign-up page now sends it there with `?error=unverified_email` (a code, never the server's text), and the sign-in page shows "Google or Apple has not verified the email on that account, so it cannot sign you in here. Verify it with them and try again, or use your email." above the fields, drawn like the paywall's amber notices (`bg-pqAmberSoft`, `ring-pqAmberLine`). A refused sign-in code request now renders a fresh captcha, since the server has spent the old token. Not in the design handoff. Both keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## HeyGen videos render as a job; Reel.Farm and Nostr say what went wrong

**api +1 (`/third-party/${thirdParty.id}/submit/${job}`); no i18n, route, gate or loop change.** 2026-12-09, long-tail networks and AI fix batch (wave 2). The HeyGen form's submit used to hold one request open for the whole render (about nine minutes), which proxies cut, and a second press rendered the video again. `/third-party/:id/submit` now answers a job, and the form follows the job with an SWR hook (`useThirdPartyJob`, every 5 seconds, as `useVideoJob` does) by `GET /third-party/:id/submit/:jobId` until the video is saved (once, marked as made with AI) or HeyGen says why it failed; each submit carries an idempotency key, so a press after a lost answer gets the same video. A refusal shows HeyGen's reason in the warning toast, with the existing `ai_generation_failed` text as the fallback. While it waits, the full-screen "Grab a coffee" overlay has a Cancel button (the existing `cancel` key, an `outline` `Button`), and after 20 minutes the form stops waiting and shows the same fallback. The Reel.Farm media library shows the backend's message (Reel.Farm's rate limit, or a failed read) where it showed "No media found". The Nostr connect guide's two lines say an `nsec1…` key works as well as hex (`guide_nostr_req`, `guide_nostr_f_key`, English only, as before; the keys are in no other catalog and not in `i18n.lock`). Nothing new is drawn and none of it is in the design handoff. `scripts/ui-migration-check.sh --update` changed `api.txt` only.

## After a checkout, the calendar says what happened to the channels

**i18n +4 (`channels_after_checkout_enabled`, `channels_after_checkout_enabled_body`, `channels_after_checkout_some_disabled`, `channels_after_checkout_some_disabled_body`); no api, route, gate or loop change.** 2026-12-09, Postiz parity (owner). Postiz's `ChannelsAfterPayment` notice, ported: when the checkout returns to the calendar with `?check=` and the payment is settled, a workspace with channels is told either that all of them are enabled, or that some stay disabled. The wording is ours because the re-enable is: a paid plan gives back only the channels a plan change switched off, up to its limit, so a channel still off is one the person turned off or one over the limit. It waits for the channel list's `isLoading`, since its fallback `[]` reads as "no channels", and a workspace with none gets nothing. It also waits for the onboarding tour, which the same return address (`?onboarding=`) starts for a workspace that has not seen it: the tour moves the calendar to its demo week and the address loses `check`, so a settled checkout is kept in sessionStorage until the notice is shown (checked locally: no notice under the tour, the notice once it closes, and at once when the tour was seen). The keys are our own, so an upstream sync of Postiz's `channels_still_disabled*` strings cannot change this text.

## Instagram offers Post / Reel and Story; several pages in one save only where upstream allows it

**i18n +2 (`label_post_type_post_reel`, `facebook_embedded_url`); no api, route, gate or loop change.** 2026-12-09, provider parity batch (owner's choice of upstream's behaviour). The Instagram post type is Post / Reel or Story, as upstream offers it: a post with one video still goes out as a Reel, audio and Trial Reel sit under Post, and the composer no longer turns a single video into a Reel by itself. A post saved as a Reel opens as Post and publishes the same way. Made with AI shows on a story too, which now carries Instagram's label. The page picker after a sign-in takes several pages only on Facebook, Instagram, LinkedIn Page and Google Business Profile; YouTube and Tumblr pick one, as a radio group. Facebook sends its embedded link with photo posts too, so its field is labelled Embedded URL, without "only for text Post" (the label was a hardcoded string, now a key). Both new keys are in all 16 bundles and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Teams, Integrations and comment automations behave as upstream

**i18n +1 −2 (in `role_updated_email_failed`; out `comment_automations_ask_admin`, `integrations_admin_only`); no api, route, gate or loop change.** 2026-12-09, parity batch A (the owner's item-by-item decisions). Settings → Teams shows the role picker to the Super Admin only, since only the Super Admin may change a role now; everyone else sees the role as the existing chip. The member is emailed about the change, and when that email cannot be queued the role still changes and a warning toast says so ("Role updated, but the notification email could not be sent", translated in all 16 locales, in `i18n.lock`). An admin sees the remove button on another admin's row as well, as upstream allows, but still none on the Super Admin's row, and your own row keeps Leave instead. Settings → Integrations gives every member Add API key, Update key and Disconnect again, and loses the "Only an admin..." line above the grid, so the file is back to what it was before the December 8 security fix. Comment automations give every member New comment automation, the on/off switch, Edit, Duplicate and Delete, on the page and in the composer, and the empty state always shows its description, so "Ask an admin of this workspace to create one." is gone. A failed post can be dropped into the posts panel's Drafts like a scheduled one. Both removed keys left every locale and `i18n.lock`. None of this is in the design handoff; no new element was drawn. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The OAuth app's copy button says Copy ID

**i18n +1 (`copy_client_id`); no api, route, gate or loop change.** 2026-12-09, small fixes batch. Settings → Developers → OAuth app has a button that copies the Client ID, and it read "Copy Channel ID": it used the channel menu's `copy_id` key, whose catalog text overrides the "Copy ID" fallback the pane passed. It now has a key of its own that reads "Copy ID", as the prototype's OAuth pane draws it and as upstream's fallback intended; the channel menu keeps `copy_id`. Nothing is drawn differently. The key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Notifications arrive the moment they are made; the trial locks follow TRIAL_FEATURE_LOCKS

**api −1 (`/notifications/read`); gates moved (`isTrailing`, `trialLocked`, `tier.current`, `user.isLifetime`); no i18n, route or loop change.** 2026-12-09, parity batch D (owner). The bell works as upstream's does: opening it reads the list, and reading the list marks it read on the server (`GET /notifications/list`), so `POST /notifications/read` is gone and **Mark all read** only clears the highlight of the rows on screen. The 20-second poll is gone too: the backend pushes each notification over server-sent events (`GET /notifications/stream`, not in `api.txt` because the EventSource address is built from `backendUrl`) and the open tabs show it at once as the existing bottom-end toast, with the row's own button label (`actionLabel`, moved to `notification.look.ts`), while the bell's dot lights until the bell is opened. A toast no longer marks anything read. The toast's button opens a page of the app in the same tab, as the bell's rows do (a post on a network still opens a new tab), and its text takes its own direction (`dir="auto"`); a notice that arrives more than two minutes late lights the dot without a toast. The X and AI Copilot lock cards show only when `trialFeatureLocks` is on (the TRIAL_FEATURE_LOCKS switch, off by default). The Copilot page, the composer and Add Channel each wrote the trial condition out; they now share one hook, `useTrialFeatureLocked` in `trial-lock-card.tsx` (three fewer `isTrailing`), and that hook's behaviour spec names the flag in its test data (four more): `isTrailing` 21 to 22. The lock card's date comes from Stripe's trial end for a workspace on a Stripe plan (a new `tier.current` and `user.isLifetime` check in the same file). `trialLocked` rises from 8 to 14 only because the new specs name the provider flag. Nothing new is drawn and none of it is in the design handoff. `scripts/ui-migration-check.sh --update` changed `api.txt` and `gates.txt` only.

## Composer, calendar and media behave like upstream (parity batch C)

**i18n +6 (`channel_reconnect_in_channels`, `go_to_channels`, `image_too_large`, `media_size_limits`, `media_size_limits_no_compression`, `upload_images_or_video_or_drag_here`), −12 (`first_comment`, `your_comment`, `maximum_size_allowed_1gb_images_video`, `upload_images_or_video_or_drag`, `images_and_video_up_to_1gb`, `post_again`, `post_again_body`, `post_again_done`, `post_again_failed`, `post_again_pick_future`, `post_it_again`, `schedule_again`); no api, route, gate or loop change.** 2026-12-09, Postiz parity (owner, item by item). A published post opens editable like any other: Update asks "Just update the post details" or "Republish the post", and only Republish sends `republish: true`. Save as draft is never shown on a published post, in the composer or on the AI Copilot's post card, and Stop repeating stays. A new post, or a draft on one channel, scheduled for a time that has passed asks first with the existing "The date of this post already passed, so it will be posted now." dialog (Cancel, Post now), the one a saved post moved into the past already shows, and a save that goes out at once says "Publishing now…" rather than "Scheduled for" a past time. The read-only view's Duplicate, Post again and Go to post buttons and its "Published <date>" chip are gone with it (the removed `post_again*` keys). Comments are written in the full editor again, one entry of the thread per comment with its own toolbar and the order, delete and delay icons beside it, as upstream and the handoff's composer both draw them; the textarea comment card (`first_comment`, `your_comment`) is gone. In the channel picker a channel that needs reconnecting is listed, with a red "!" badge (`bg-pqDanger`, `text-pqOnBrand`, the calendar's error-dot style) and, on hover, keyboard focus or a tap on the badge (a tap elsewhere closes it), a card in the popover style (`bg-pqPop`, `--e3`) that says "This channel needs to be reconnected. Reconnect it on the Channels page, or its posts will fail." with a "Go to Channels" link that opens `/channels?focus=<id>` in a new tab. Week and day cards get a Statistics icon in their hover cluster and touch sheet, and a published month chip gets a one-icon Statistics cluster on hover; on touch, a 20 by 22 px actions button sits in the chip's row after the state label, and to fit a tablet's month cell (about 100 px) that chip shows the channel's avatar without the network icon and no preview text or picture, so the time gives way and "Published" stays whole. The handoff draws Statistics on list rows only. Go to post shows only for a post that went out, or failed after going out, and does not repeat. In the composer's media picker, a phone shows "Delete selected (n)" beside the filter tabs once files are picked, where /media keeps its own (the /media button's `pqDanger` text style, existing `delete_selected` key). The media library's drop zone and empty states and the drop overlay say "Images up to 30 MB (GIFs up to 10 MB), videos up to 1 GB" ("Images up to 10 MB, videos up to 1 GB" when image compression is off) where they said 1 GB for everything (the empty state's first sentence is now `upload_images_or_video_or_drag_here`), and an image over the limit is refused before upload with "This image is too large. Images can be up to {{size}} MB." Closing an empty composer asks first; the customer selector is hidden on a saved post. The calendar opens on the view it was left on, and a signed-out visit lands on sign-up. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Joining a workspace from an invite link takes a click; the consent screen names every unchecked app's address

**api +1 (`/user/join-org`); i18n +4 (`invite_join_title`, `invite_join_description`, `invite_join_confirm`, `oauth_consent_unverified_app`); no route, gate or loop change.** 2026-12-10, security fixes. A signed-in person who opens an invite link no longer joins the workspace on that visit: the proxy sends them home with the link as `?join=`, and the app asks first with the standard decision dialog (`deleteDialog`, not destructive): "Join this workspace?", "You opened an invitation to a PostQueen workspace. Join it only if you expected this invitation.", buttons "Join" and the existing "Cancel". Join posts to the same `/user/join-org` the proxy used to call server-side (so the call now shows in `api.txt`), opens the joined workspace through `/user/change-org`, and a refusal shows the existing invite notice. A signed-out visit is unchanged: sign-up or sign-in joins with the invite, as before. The OAuth consent screen showed where the answer goes, with the "not checked" notice, only for clients that registered themselves; it now shows it for every app except the ones this install connects itself (the ChatGPT and HubSpot apps named in the environment). For an app a workspace admin created in Settings > Developers the notice reads "PostQueen has not checked this app or its name. Continue only if you started this connection and recognize this address."; a self-registered client keeps its own wording. Nothing new is drawn and none of it is in the design handoff. All four keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt` only.

## Four unused components that called routes the backend no longer has are gone

**api −9 (`/comments`, `/comments/${comment.id}`, `/comments/${date.utc().format(`, `/comments/${id}`, `/settings/github`, `/settings/github/url`, `/settings/organizations/${emptyOnes.id}`, `/settings/organizations/${id}`, `/settings/repository/${id}`); i18n −6 (`comment_delete_failed`, `connect_your_repository`, `connected`, `invoices_live_in_portal`, `plan_lifetime_note`, `view_founding_membership`); gates moved (`tier.current` 19 to 18, `user.isLifetime` 27 to 26); no route or loop change.** 2026-12-10, API, config and copy findings of the final review. `launches/comments/comment.component.tsx`, `onboarding/github.onboarding.tsx`, `settings/github.component.tsx` and `settings/plan.invoices.component.tsx` were imported by nothing (the onboarding one only by itself through the GitHub one), so none of them rendered anywhere; the first three called `/comments` and `/settings/github…` routes the backend no longer serves (post comments live under `/posts/:id/comments`). Deleting them is the whole api and gates change: nothing that renders calls anything different, and the two gate counts were the plan card's own checks. The six keys were used only there; the five that were in catalogs left every locale and `i18n.lock`. In the same change, three descriptions say what the code does: Settings → Auto Post says new feed items become drafts for review unless you choose to publish them (`autopost_can_automatically_posts_your_rss_new_items_to_social_media`; the rule's default has always been a draft), Signatures belong to the workspace, not "your account" (`you_can_add_signatures_to_your_account_to_be_used_in_your_posts`), both in all 16 locales with their `i18n.lock` lines recomputed, and the organization name is "Shown in the organization switcher." without the promise that it appears on invoices (`organization_name_description`, a fallback only). The Connections catalog says a Bearer prefix is optional on the Public API (the auth middleware strips it), in eleven texts that said the opposite (seven of them also in the English catalog). The language picker keeps its choice for a year, as the other preference cookies do, where it kept it for 7 days. Nothing is drawn differently. `scripts/ui-migration-check.sh --update` changed `api.txt`, `gates.txt` and `i18n.txt`.

## Telegram's connect dialog adds the bot through Telegram's own link; Facebook offers Made with AI on video posts

**api +1 (`/integrations/telegram/links`); i18n +10 (`telegram_bot_added`, `telegram_channel_tab`, `telegram_group_tab`, `telegram_open_in_telegram`, `telegram_option_link`, `telegram_option_qr`, `telegram_option_search_channel`, `telegram_option_search_group`, `telegram_search_risk`, `telegram_still_waiting`); no route, gate or loop change.** 2026-12-10, ninth upstream sync PR 1 (upstream `a3c2b83eb`, `e97d5c2e6`). The Add Telegram dialog opens on a Channel / Group switch (the shared `Tabs`) with three ways to add the bot: a QR code of Telegram's admin link (drawn like the Farcaster QR, 200 px, on a white plate that is a new `--qrPlate` token, `bg-pqQrPlate`), an "Open in Telegram" button that opens the same link, and the bot's exact username to search for, with an amber warning icon (`text-pqAmber`) whose tooltip says that adding any other bot gives a third party access. "I added the bot, continue" leads to the unchanged connect-command step, which gains a Back link and, after a minute without a match, "Still waiting? Check that the bot is an admin of the chat where you posted the command." in `text-pqMuted`. The links come from `GET /integrations/telegram/links`, built from the bot's own username (`getMe`); without a bot token the server answers empty, and an empty or failed answer shows the previous "Please add @bot" step, while the dialog shows the shared `Spinner` until it knows. Upstream's hex colours became tokens: the Telegram-blue buttons are `bg-pqTelegram` (a new `--telegram`, the same `#2ea6dd` in both themes, which the old Connect button had as a literal), the dividers `bg-pqLine`, the button text `text-pqOnBrand`. The Facebook composer shows Made with AI on video posts too, since Facebook now gets the label there (an edit of the video's Page post once it is processed); photo stories still go without it. Georgian gains the `back` key it lacked. Not in the design handoff. Every new key is in all 16 locales and `i18n.lock`; `facebook_made_with_ai`, no longer called since 2026-12-09, left every catalog and the lock, as upstream removed it. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt` only.

## Channel status emails can be turned off

**i18n +3 (`email_off_title_channel`, `info_emails`, `info_emails_description`); no api, route, gate or loop change.** 2026-12-10, ninth upstream sync PR 2 (upstream `67527094c`). Settings → Notifications has a fourth switch under Streak Ended Emails, "Channel Status Emails" with "Receive an email when a channel needs to be reconnected, is turned off or was never finished connecting", in the existing `SwitchRow` style; the loading ghost counts its rows from the list instead of a fixed number, so it has one more bone. The switch is `User.sendInfoEmails` (on by default). It turns off only the channel status emails (the reconnect, turned-off and setup-unfinished notices and the alert when a channel loses access), which now carry their own footer ("You get this because channel status emails are on for your account.", a Manage email notifications link and a one-click "Turn off channel status emails"); the unsubscribe page titles that kind "Turn off channel status emails?". Plan, trial and billing notices still always go. Not in the design handoff. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## The user menu links to the website's cookie settings

**i18n +1 (`cookie_settings`); no api, route, gate or loop change.** 2026-12-10, ads measurement in the browser (owner: no second consent banner in the app). The app asks for no cookie consent of its own: it follows the choice made on the website, which hands it over in the `pq_consent` cookie of the shared root domain, so changing that choice happens on the website. The user menu gains a "Cookie settings" row under Affiliate, in the Affiliate row's style (an external link that opens a new tab, a 16 px stroke icon), that opens `<LEGAL_URL>/cookie-policy#cookie-settings`. It shows only where the deployment publishes its policies (`legalUrl`) and sets up a tag that follows the choice (an ads pixel, Google Tag Manager or DataFast), so a self-hosted install without them gets no link to a page it may not have. The row is not in the design handoff; it was asked for with the consent change. The key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## A refusal of ads measurement also removes the visitor id the server set

**api +1 (`/public/t`); no i18n, route, gate or loop change.** 2026-12-10, release-candidate check of the ads measurement change. When the decision turns to no, `AdsConsentSaver` already removed the ad click cookies the page can reach; it now also removes `_fbp`, and sends one `POST /public/t` with `ads_consent: '0'`, so the server removes the cookies the page cannot reach (the httpOnly `track` visitor id) along with the ones it wrote itself; the no stays in `pq_ads_consent`, and a request that fails is made again on the next page (a flag in localStorage) until it succeeds. The Settings account link sends `ads_consent` in its `/auth/oauth/:provider/exists` body, as the sign-in already did. The `/t` route existed and the app already called it (through `useTrack`, whose address is a ternary the check does not read), so the endpoint is not new to the backend; the literal call is what moves the list. `AdsConsentSaver` now sits inside `LayoutContext`, next to `UtmSaver`, so the request goes to the API through `useFetch`. Nothing is drawn. `scripts/ui-migration-check.sh --update` changed `api.txt` only.

## The join question names the workspace and who invited you, and comes after a sign-in with a copied link too

**api +1 (`/user/invite-preview`); i18n +2 (`invite_join_title_named`, `invite_join_description_named`); no route, gate or loop change.** 2026-12-10, invite and auth hardening. Before it asks, the join question reads what the link names from `POST /user/invite-preview` (a POST, as `/user/join-org` is, so the link stays out of the logged address): the workspace and the admin who made the link. The dialog then reads "Join {{workspace}}?" and "{{inviter}} invited you to the {{workspace}} workspace on PostQueen. Join it only if you expected this invitation." The admin is named by their address only on an emailed invite, as its email does; a copied link names them by name or not at all. The existing `invite_join_title` and `invite_join_description` stay as the text for a link that names no admin and for a preview that did not answer. A link the join would refuse (no longer valid, used by someone else, a plan without team members, or an emailed invite opened by another account) is not asked about: the existing invite notice says why at once, and one the join would do nothing with (the person is a member already) leaves the address without a word. The question keeps its link from the moment it shows up, so a page that moves on while the preview loads still gets it, and it takes only `join` off the address as it is when the answer comes. Someone who opens a copied invite link while signed out and then signs in or signs up no longer joins on the sign-in: the first app page after it asks the same question (the proxy hands the link on as `?join=`, as it does for a signed-in visit, and only to a full page load). The first-run tour waits while that question is open, then starts. `join` now counts as a secret in the address (`untracked.pages.ts`), as `org` does, so no ads tag or DataFast loads on the page that asks, and after Join the link leaves the address before the workspace opens, so it is not the next page's referrer. An emailed invite still joins on the sign-in of the address it was sent to. Nothing new is drawn and none of it is in the design handoff. Both keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt` only.

## Approved Apps names the workspace of each approval

**i18n +1 (`approved_app_workspace`); no api, route, gate or loop change.** 2026-12-10, API and MCP correctness fixes. An approval of an app is made per workspace, so one person who approved the same app in two workspaces saw two identical rows in Settings → Approved Apps, with nothing to say which Revoke ends which. Each row now has a line under the description, "Workspace: <name>", in the row's existing muted 12 px style (`text-pqMuted`), truncated like the app name; the name is plain text after the label rather than an interpolated value, so a name with `&` or `<` shows as written. `GET /user/approved-apps` adds `organization.name` to each row for it. Revoking an approval that is already revoked (in another tab, or with its app) now answers 404 instead of 500, and the page takes that as revoked: the existing "Access revoked successfully" toast and a refreshed list, where it used to keep the row. The line is not in the design handoff. The key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Settings → Account can sign you out of all devices

**api +1 (`/user/logout-all`); i18n +5 (`sign_out_all_devices`, `sign_out_all_devices_description`, `sign_out_all_devices_confirm`, `sign_out_all_devices_failed`, `signed_out_all_devices`); no route, gate or loop change.** 2026-12-10, from the security review. A card under Password, "Sign out of all devices", with the same layout and quiet button as the Password card's header. The button asks first in the existing confirm dialog, then sends `POST /user/logout-all`, which ends every session signed until then (what a password change already does to sessions) and hands this browser a new one, so the page stays where it is and a toast says it is done. A refusal shows the server's words, as the other Account actions do. The button reads Sign out (`sign_out`, already in the key set from the user menu), and that key now has its text in every locale too. Nothing of it is in the design handoff, which has no session controls, so it reuses the Account cards as they are. All six keys are in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt` only.

## The Sign out of all devices card says what it leaves open

**i18n +1 (`sign_out_all_devices_apps_keep_working`); no api, route, gate or loop change.** 2026-12-11, owner decision on the card above. Apps approved with OAuth (MCP clients among them) and workspace API keys are not sessions, so signing out of all devices leaves them working, as a password change does. Someone using the card after losing a device has to know that, so the card's description gains one sentence after the existing one: "Apps you connected and API keys keep working: revoke apps under Approved Apps, rotate the key under API Keys." Both are rows of the same Account group in the settings sub-nav. They are named, not linked: the settings page switches tabs by its own state, which a pane cannot reach, and a router navigation inside the Settings overlay is what that page's own comment warns against. A new key rather than a change to `sign_out_all_devices_description`, so that key's lock line stays. In every locale the sentence keeps the names Approved Apps and API Keys in English, as the sub-nav shows them (those labels have no catalog text). The key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## Teams asks to rotate the API key after someone who could read it leaves

**i18n +4 (`team_rotate_api_key_title`, `team_rotate_api_key_description`, `rotate_now`, `not_now`), −1 (`team_removed_admin_rotate_key`); no api, route, gate or loop change.** 2026-12-12, owner decision. In Settings → Teams, removing an Admin or a Super Admin, or making an Admin a User, now asks in the existing decision dialog (`useDecisionModal`, as the API key card's own Rotate asks): "Rotate the workspace API key?", "This member could see the workspace API key. Rotating it stops this workspace's n8n, Zapier, MCP and script connections that use the key until you update them with the new one.", buttons "Rotate now" and "Not now". Those are the roles `/user/self` hands the key to; removing a User, making a User an Admin, a transfer of ownership, leaving yourself, a cancelled confirm and a refused request ask nothing. A removal is judged on the role the `DELETE` answer carries (the removed membership row), so a roster read before a role change in another tab does not decide it. Nothing rotates on its own. Rotate now sends the same `POST /user/api-key/rotate` as the card, through a hook the card now shares (`useRotateApiKey` in `api-key-card.tsx`, the same request, `/user/self` refresh and toasts), then opens the card itself in a 460 px modal titled API Keys, as the settings page that holds it is, so the new key can be revealed and copied there; a refused rotation shows the card's existing "Could not rotate the API key" warning and no card. The prompt replaces the 10-second warning toast that removing an admin showed, whose key left every locale and `i18n.lock`. Not in the design handoff, and nothing new is drawn. Every new key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `i18n.txt` only.

## An import from Reel.Farm or another provider says when its videos are still converting

**api +1 (`/media/${id}/status`); i18n +1 (`media_imported_processing`); no route, gate or loop change.** 2026-12-12, media pipeline fixes. Import From → Import Selected saves each file the way an upload is saved, so a video comes back `processing` and the library leaves it out until the normalizer has converted it. The modal still said "Media imported successfully" and refreshed the library once, so the videos were missing from the list it showed. When any imported file is still converting, the success toast now reads "Media imported. Videos appear in the library once they are ready.", and the library is refreshed again as each of them finishes: the modal asks `GET /media/:id/status` every five seconds, as the uploader already does (`uppy.upload.ts`), and gives up where the uploader does (25 minutes, or five rounds with no answer). It keeps asking after the modal has closed. A video the server removed instead of converting (one that is no video at all) never shows up, so the modal then shows the uploader's existing warning, "The video could not be converted." with the reason (`could_not_convert_file`, already in the key set). The route is not new to the backend; the uploader has called it since the normalizer shipped, but from the shared library, which the api list does not read. In the same change the uploader stops calling an mp4 that is no video at all (a truncated file, or one with sound only) usable: the server now takes such a file out of the library as it does a .mov it cannot convert (keeping the stored file, which a .mov does not), and the uploader shows its existing "The video could not be converted." warning with the reason instead of "kept as it came". Nothing new is drawn and none of it is in the design handoff. The key is in all 16 locales and `i18n.lock`. `scripts/ui-migration-check.sh --update` changed `api.txt` and `i18n.txt` only.

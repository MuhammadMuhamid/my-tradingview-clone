# Accounts

Added 2026-10-16 (migration `050_user_accounts.sql`). Before this the platform
had one sign-in and every row was that person's.

## 1. Who owns what

- **One ordinary personal account type** (OWNER17, 2026-12-18). Every account
  has the same pages and features, each on its own data; there are no
  administrator or standard product tiers.
- **The installation owner account** is the fixed built-in account
  (`00000000-0000-4000-8000-000000000001`, `ORIGINAL_ADMIN_ID`). It signs in
  with `ADMIN_USERNAME` / `ADMIN_PASSWORD_HASH` from the server environment,
  exactly as before, and owns every row that existed before 050. Its password is
  changed in the environment, not in the app. It cannot be deleted. It also
  keeps the Research repo's recipe leaderboards and best settings.
- **The operator capability** (`role = 'admin'`) is infrastructure, not a
  product tier: the installation-wide controls — the global Platform halt and
  resume, the installation's emergency risk limits and runner (`/api/ops/*`,
  `/api/bot/control/halt|resume|risk-limits`), the Screener's shared symbol list
  and settings, and the shared Shariah list refresh.
- **Users** sign up with email + password, or with Google. Each user's alerts,
  watchlists, chart layouts, drawings, pane studies, Pine scripts and push
  devices carry `user_id`; every repository query is scoped by it, and the
  owner always comes from the session (`userIdOf(req)` in
  `platform/backend/src/security/requestUser.ts`), never from a request body.
- The shipped Pine **library** rows have no owner and are visible to everyone.
  They are read-only built-ins for every account (OWNER17:ACCT-B); saving under
  a library name makes the account's own copy.
- Alert uniqueness is per user: every `ma_alerts_*` unique index and every
  `CONFLICT_TARGET` begins with `user_id`, so one user's upsert can never
  update another user's identical alert.
- An alert notifies its owner's devices only (`sendPush(…, { userId })`).
- Deleting an account deletes everything it owns (`ON DELETE CASCADE`). See
  "Deleting an account" below for what is kept (anonymous package ledger rows,
  audit rows naming only a uuid) and when it is refused.

### Deleting an account (updated 2026-11-09, OD-6, migration `054_account_deletion.sql`)

`DELETE /api/auth/account` with `{confirm: "DELETE", credential?}` from the profile's
Account section. Refused for the installation owner account and while `AUTH_ENABLED=false`. The
credential is asked fresh every time: the authenticator code when two-factor is on,
otherwise the password when the account has one. An account with neither (it only ever
signed in through Google or GitHub) confirms by typing DELETE alone; the signed-in
provider session is then the only factor there is, a documented limitation.

It is refused (409 `membership_active`, before any credential is asked, and again under
the row lock) while the account has an approved seat in a cohort that is open, running
or settling, or money not settled to zero (a settled or cancelled cohort not fully paid
out, or ledger rows on a membership that was never approved). Settle or withdraw first.

In one transaction it then deletes memberships that have no ledger rows (a join
request, a rejection), gives the remaining ones an opaque `former_member_ref` (random,
not derived from the account), and deletes the `users` row. Foreign keys delete
watchlists, layouts, scripts, drawings, pane studies, push devices, alerts with their
events and delivery outbox, verification links, recovery codes, sign-in history and
step-up grants, and set `memberships.user_id`, `memberships.decided_by`,
`packages.created_by`, `ledger_entries.recorded_by` and `admin_audit.actor` to NULL.
`tests/accountDeletionDb.test.ts` holds every foreign key to `users` to its rule, so a
new table cannot silently block or survive a deletion.

The append-only triggers on `admin_audit` and `ledger_entries` still refuse every
DELETE and TRUNCATE and every UPDATE except that one column (`actor`,
`recorded_by`) becoming NULL with every other column unchanged.

Kept afterwards: audit rows that name the account only by its uuid in `target` (no
email or name is stored there, though an administrator's free-text deposit reference
could hold one), and the anonymous membership and ledger rows for settled money,
shown to the administrator as "Former member <ref>". Signing in again with the same
Google or GitHub account creates a new, empty account. The browser forgets the
account's cached chart state (theme kept). There is no route for an administrator to
delete another account.

**Trading (OWNER17:ACCT-E, 2026-12-18, migration `086_deleted_account_automations.sql`).**
Deletion is refused (409 `trading_open`, with each reason in `blockers`, before any
credential is asked, and again under lock) while the account has: an automation still
linked to a package; a 3Commas or custom-webhook automation tracking an open position;
an automation signal whose delivery is unresolved; or, on the Execution Bot (signed
`GET /control/account/deletion-check`), an open position, a working manual order, a
strategy order still being reconciled, an unfinished Spot/derivatives order or a result
not yet delivered here. A Bot that gives no definite answer also refuses it
(`bot_unconfirmed`). Nothing is ever closed, cancelled or liquidated for the user.

With no Bot control channel configured, deletion is refused (`bot_unconfigured`) when
the account shows any sign of having used the Bot (a Bot-linked automation, a Bot
command it sent, a Bot execution delivered to it): the Bot's answer must be definite.

When clear, three steps (review M2), so the one irreversible step never leaves an
untruthful or stuck state:
1. One committed transaction re-checks everything under lock and stops every automation
   of the account, removing its webhook secret and 3Commas bot id. From here nothing can
   be emitted for it: the live runner re-reads the automation under lock before it
   claims or sends a signal (review M1).
2. The Bot retires the account (signed `POST /control/account/retire`, with the user's
   own step-up method, or `session` for an account with no credential; idempotent).
   Its bots are paused and their webhook secrets replaced by a random value nobody
   holds. Its exchange accounts' encrypted API key and secret are overwritten with
   `erased:account-deleted` in the Bot's live database (rows and key hint kept,
   because trade history refers to them; operator backups and not-yet-reused SQLite
   pages keep the old ciphertext until they age out, so revoking the key at the
   exchange is the real control). Its unfinished enrollment links are failed, and the
   account is tombstoned, so every later signed request for it is refused (410
   `account_deleted`) and every automated path treats it as halted.
3. The deleting transaction then finishes here. Every automation of the account is
   marked `owner_deleted_at`: such a row is never listed, claimed (one by one or in
   bulk), started or shown in any Journal or chart overlay, the installation owner's
   included. Its fired signals stay as bookkeeping. The Platform's stored copies of the
   account's Bot webhook secrets are deleted. Sessions, step-up grants, AI/MCP and
   compute-device tokens go with the users row.

The user should also revoke the API key at the exchange; Trading Scene cannot.

What the user is told:
- If the Bot refuses in step 2: 409, "your automations were stopped first and stay
  stopped; nothing else was changed or deleted".
- If the Bot's reply is lost: 503 `deletion_incomplete` /
  `incomplete_bot_unknown`; the account still exists and its Bot side may be retired.
- If step 3 fails: 503 `deletion_incomplete` / `incomplete_bot_retired`; the Bot
  side was retired and the account still exists.

Asking again finishes the deletion in either 503 case.
`tests/accountDeletionTradingDb.test.ts` (Platform) and `tests/accountLifecycle.test.ts`
(Bot) cover it.

## 2. What every account may reach (updated 2026-12-18, OWNER17)

Default-deny. `userMayReach` in `platform/backend/src/security/requestUser.ts`
lists the routes every signed-in account reaches, each scoped to that account
server-side: the chart and its data and its own things; the Screener (read +
pattern analysis); Shariah research, decisions, adoption and Mode for its own
decisions; Backtest, Optimize, Stress, research files and its own computers;
and Trading — its **own** Execution Bot (bots, trades, exchange accounts,
notifications), manual trading, automations, Journal and chart overlays. Every
Bot call is signed for the session's account and the Bot answers only for that
account's rows (another account's id is a 404, OWNER17:ACCT-C). Each account
enrols its own exchange keys on the Bot's credential page (`/enroll`); keys
never reach Trading Scene.

On Operations every account has its **own** trading status, halt, entries
pause and risk limits (`/api/bot/account/*`, OWNER17:ACCT-C/E). Since R21 item 8
the personal halt and pause also cover that account's own automations' 3Commas /
custom-webhook deliveries (halt: nothing sent; pause: entries held, exits sent),
never another account's; see OPERATIONS.md. The
installation-wide controls (§1, operator capability) stay out of this list.
Packages and Members are retired for now: only an account's own recorded
statement (`/api/portfolio`) is read; browsing and joining answer 410
([PACKAGES.md](PACKAGES.md)). A route added later is unreachable until listed.

**The gate checks the path the router dispatches on** (added 2026-11-09, G1).
`canonicalRequestPath` mirrors the router:

- it strips an absolute-form `http://host`;
- it cuts at the first `?` or `#`;
- it percent-decodes as `decodeURI` does.

The session gate, `PUBLIC_PATHS` and the sign-in rate limit all use that one
path. An encoded slash (`%2F`), a malformed escape, or a target without a
leading `/` is refused with 400. `userMayReachRoute` also refuses the
admin-only exceptions by the route pattern the router actually matched (that
list is empty since OWNER17:ACCT-C). Before this, an ordinary account reached `POST /api/layouts/sync-deployments` as
`sync%2Ddeployments`, and encoded sign-in paths escaped the rate limit.

**Shared on purpose, read-only:**

- candles and the symbol/instrument catalog;
- Screener reads and pattern analysis;
- published Shariah decisions;
- the shipped Pine library.

Everything else an account reaches is its own, scoped by `user_id`.
`platform/backend/tests/tenUserIsolationDb.test.ts` proves this against
PostgreSQL. It signs in ten ordinary accounts, the built-in account, and
signed-out, stale-session and unverified sessions. It covers:

- own create, read, update and delete;
- reading, changing and deleting another owner's rows by real and guessed ids;
- creates and updates whose body names another owner;
- paged alert events;
- switching accounts and parallel use;
- the installation-wide routes, and (since OWNER17) each account's own Bot,
  trading, research and Shariah rows.

`platform/backend/tests/sessionGatePathDb.test.ts` holds the gate to the real
router over real HTTP.
The frontend shows every account the same pages (`AccountPage`; the old
`AdminOnlyPage` refusal and `ADMIN_ONLY_HREFS` role filter are gone): an account
page says "Checking your account…" until the session is known, and only an
account holding the operator capability is drawn the installation-wide
controls (`useIsOperator`). The chart workstation's Trade, Positions & Orders,
Strategy Tester and Automate controls are on the chart for every account.

What any account may do with market history is bounded
(`platform/backend/src/api/routes/data.ts`, added 2026-11-01): a backfill or
coverage request is clamped to the newest 200,000 source bars — the same amount
the candles read serves — and the response says so (`clamped`, `coveredFrom`,
`note`). Requests over 20,000 source bars count as heavy, including deep candle
reads and Pine runs: at most two per account and four across all ordinary
accounts run at once (`platform/backend/src/api/historyAdmission.ts`), which bounds
their memory however many accounts sign up. Beyond that the server answers 429
and the browser waits its turn for up to 90 seconds before reporting it;
requests under the threshold, such as a chart's default depth and tail repairs,
take no slot.
a Pine run (`POST /api/pine/run`) that would read more than 200,000 source bars
including warm-up is refused with a sentence naming the limit. The same bound
applies to every account (OWNER17:ACCT-A removed the administrator's uncapped
backfill with the account tiers). Registering a symbol (`POST /api/symbols`,
or implicitly through a backfill) never trusts caller-supplied assets and never
writes a pair the venue does not list (404 instead); a suffix-guessed row is
written only when the exchange directory is unreachable and the quote asset
is recognisable (otherwise 503), and `POST /api/symbols` marks such a row
`degraded` in its response.

## 3. Sessions

Cookie `srtrend_session` = `u2.<userId>.<sessionVersion>.<expiry>.<hmac>`
(90 days, sliding). "Sign out everywhere" and a password change bump
`users.session_version`, ending every other session. A password change is
compare-and-set: it applies only if the account is still at the session version
the request was signed in under and still has the password it checked, so one
that a reclaim or a sign-out-everywhere overtook gets 401 and no session. An
old-format admin cookie is accepted once and re-issued in the new format.

## 4. Google sign-in

OIDC authorization-code flow with PKCE (`platform/backend/src/security/google.ts`).
Configured by three environment variables on the app server
(`platform/deployment/aws/compose.app.yml` passes them through):

| Variable | Value |
|---|---|
| `GOOGLE_CLIENT_ID` | the OAuth client id |
| `GOOGLE_CLIENT_SECRET` | the OAuth client secret (never commit it) |
| `PUBLIC_BASE_URL` | `https://mytradingview.alphawebstudioz.com` |
| `ALLOW_SIGNUPS` | `true` (default) / `false` to close sign-ups / `invite` for invite-only Google onboarding (§4.1) |

Authorized redirect URI in Google Cloud: `<PUBLIC_BASE_URL>/api/auth/google/callback`.
The button appears only when all three are set.

A Google sign-in whose verified email matches an existing account whose email
is NOT verified takes that account back for the Google user, and removes
everything its registrant set up, the password included (emails are not
verified at password sign-up, so this defeats account pre-hijacking; see
"Joining by email" in §7). An account whose email is verified is joined and keeps
everything — its new link written only after its second factor passes, when
two-factor is on, and never in place of a different identity already linked
(`<kind>_already_linked`; REVIEW-O17-INVITE-01 M1). Google is never joined to the
admin by email — the admin links it from Profile while signed in. With
`ALLOW_SIGNUPS=invite` there is no joining by email at all (§4.1).

### 4.1 Invite-only onboarding (OWNER17:INVITE-01, mission §8.2; pre-release)

With `ALLOW_SIGNUPS=invite`, open sign-up (password, Google and GitHub) is
closed. A new person joins only with an invitation code and Google:

1. On `/login` they select **I have an invitation code**, type it and select
   **Continue with Google**. `POST /api/auth/google/invite` checks the code
   (rate limited: 10 tries per address and 5 per code in 15 minutes, plus the
   sign-in limit) and answers with the Google address; the invitation's id is
   sealed in the OAuth state. Nothing is used yet.
2. At `/api/auth/google/callback` the invitation is redeemed and the account
   created in ONE transaction, the invitation row locked
   (`repositories/invitations.ts` `redeemForGoogle`): two people racing with
   one code get exactly one account between them.
3. From then on they sign in with Google alone; no code.

Refused, in plain words, with the code left unused: an unknown, used, revoked
or expired code; a Google identity that already has an account, or whose
email already has one (a code never attaches to or claims an existing
account); a Google or GitHub sign-in of an unknown identity without a code
(`invite_required`); any redemption while invitations are off or sign-in is
off (`AUTH_ENABLED=false`), even with a state sealed before. Nonce, PKCE,
single-use state, two-factor, step-up and recovery are unchanged.

No joining by email in invite mode (REVIEW-O17-INVITE-01 H1): a Google or
GitHub identity not yet linked whose verified email matches an existing
account — verified or not — is refused (`<kind>_link_from_profile`) and
nothing on the account changes. The owner signs in the way they usually do
and links the provider from Profile. An account squatted before invite mode
was switched on needs operator recovery.

Codes are made only by the audited maintenance command (no page):

    cd platform/backend
    npm run invitations -- generate 200 --label friends-dec --expires-days 30 > codes.txt
    npm run invitations -- list [--all] [--label NAME]
    npm run invitations -- status [id]           # no id: type or pipe the code in
    npm run invitations -- revoke [id]           # no id: type or pipe the code in; or: revoke --label NAME
    # deployed: docker exec -i <backend> node dist/scripts/invitations.js <command>

A code is 20 characters of Crockford base32 (100 random bits), shown as
`XXXXX-XXXXX-XXXXX-XXXXX`; capitals, spaces and dashes don't matter. Only its
SHA-256 is stored (migration `090_invitations.sql`); it is printed once, by
`generate`, to stdout (messages go to stderr), and never again. Each generate,
revoke and redemption appends an `admin_audit` row (`auth.invitation.*`, ids
only). A used code stays used when its account is deleted (only `redeemed_by`
is cleared), so a deleted account's Google identity needs a new invitation.
A code is never taken on the command line (shell history, `ps`): `status` and
`revoke` read it from stdin. Hand the codes in `codes.txt` out over a private
channel, then delete the file; a lost code is revoked, not recovered.

**Release-time steps — NOT done (each needs the owner's authorization):**
the real Google OAuth client and redirect URI for production (§4 table), setting
`ALLOW_SIGNUPS=invite` on the deployed backend, applying migration 090 to the
production database, and generating and handing out the real codes. No real
codes exist; tests use mock local Google identities only
(`platform/backend/tests/invitationsDb.test.ts`,
`platform/frontend/tests/dom/invitationSignIn.test.tsx`). Retiring the legacy
admin cookie/login stays separate (X-06). Release item: the rate limits (and the
single-use OAuth state set) are per backend process, like the sign-in limits; with
several replicas they multiply, so run one backend or move them to shared storage
first. Pre-release gap: there is no operator recovery command yet for an
account squatted (registered unverified on someone else's address) before invite
mode was switched on — in invite mode its real owner can no longer take it back by
Google or GitHub sign-in, and no command relinks or recovers it. Build one (audited,
like `set-role`) before relying on invite mode with such accounts present.

## 5. Pages

`/login` (sign in / create account, `?mode=signup`, `/signup`, the two-factor
step), `/verify-email` (where an emailed link lands), `/onboarding` (name + starter
watchlist), `/profile` (name, password, email verification, Google and GitHub links,
two-factor sign-in, recent sign-ins, sign out everywhere, delete account). Browser storage is cleared when a different
account signs in on the same browser.

## 6. Tests

`platform/backend/tests/tenUserIsolationDb.test.ts` and
`platform/backend/tests/sessionGatePathDb.test.ts` (§2),
`platform/backend/tests/accountSecurityDb.test.ts` (verification, two-factor and
GitHub through the real API and PostgreSQL), `platform/backend/tests/accountProviderLinkDb.test.ts`
(taking back an unverified account, linking from the profile, replayed round trips and
the compare-and-set password change), `platform/backend/tests/twoFactor.test.ts`
(RFC 6238 vectors), `platform/frontend/tests/dom/accountSecurity.test.tsx`,
`platform/backend/tests/accounts.test.ts` (tokens, reach, Google token checks),
`platform/backend/tests/accountsDb.test.ts` (two accounts, real API, own
database — nothing of one is visible to or changeable by the other),
`platform/frontend/tests/dom/accountPages.test.tsx`.

### An address registered by someone else (never verified)

Owner decision 2026-12-20 (item 9): signing in with Google or GitHub never joins,
merges or reclaims an existing account because the email matches; an existing
account links a provider only from Profile while signed in. If someone registered
your address and never verified it, nobody can take it back by signing in. Someone
with access to the server releases it:

    cd platform/backend && npm run release-unverified-email -- <email>                 # local: shows what it holds
    cd platform/backend && npm run release-unverified-email -- <email> --yes           # then deletes it
    docker exec -i <backend> node dist/scripts/releaseUnverifiedEmail.js <email> [--yes] # deployed

Without `--yes` it changes nothing and prints what the account holds (created, last
sign-in, watchlists, scripts, backtests, alerts): where mail is not configured every
password account is unverified, so check it is really not the address owner's.

It refuses unless the email was never verified, no Google/GitHub identity is linked,
two-factor is off and it is not the installation owner's account. It deletes that
registration through the ordinary account-deletion path (refused while trading is
open) and appends an `admin_audit` row `auth.unverified_email.released`. The real
owner then registers or signs in with the address.

## 7. Email verification, two-factor sign-in and GitHub

Added 2026-11-05 (migration `052_account_security.sql`). `/api/auth/me` reports
`moneyFeaturesUnlocked` when an account has both a verified email and two-factor on.
Joining a package cohort required both until Packages were retired (2026-12-18, [PACKAGES.md](PACKAGES.md));
linking a provider from the profile requires a verified email (see below). The
built-in installation owner account counts as verified, because it has no email.

**Bot commands need your two-factor** (added 2026-11-09; every account's own since 2026-12-18). Every
command on `/bot` that changes something asks for the authenticator code again,
whether the session came from a password, Google or GitHub. With two-factor off,
only Halt is accepted, with the password, so a halt is never blocked. An account
with neither a password nor two-factor cannot confirm a Bot command
(`platform/backend/src/api/routes/botControl.ts`; [OPERATIONS §1](OPERATIONS.md)).
Turn two-factor on before relying on Bot controls in Trading Scene. On an administrator account, starting setup, turning two-factor
on and turning it off each append an `admin_audit` row
(`auth.2fa.setup_started`, `auth.2fa.enabled`, `auth.2fa.disabled`). Ordinary
accounts are not recorded there.

**Email verification.** Signing up sends a link that works once and expires in 24
hours. Only its hash is stored, and a new link replaces the old one. A provider's
verified address counts as verified. If sending fails, the account is still created
and can ask again from its profile. Opening `/verify-email` uses nothing: the token
is sent, with a POST, only when the person presses "Confirm my email address", and the
page says to confirm only an account they created. Mail scanners and link previewers
open links, and some run the page's script, so a page that verified on load would let
one of them verify an account for whoever registered the address.

**Two-factor sign-in.** Standard TOTP from an authenticator app, in
`platform/backend/src/security/twoFactor.ts`.

- Setup needs a verified email and the account's password, so someone holding an
  unverified address or a stolen session can't lock out the owner. The secret is
  encrypted with `ALERT_ENCRYPTION_KEY`.
- The setup card (updated 2026-11-09, OD-2) puts Apple Passwords first: the QR code,
  an "Open in Passwords / authenticator app" `otpauth://` link, and the setup key in
  groups of four with Copy. It says plainly that any RFC 6238 app works and that keeping
  the password and the codes in the same Apple Passwords store is more convenient but
  separates the two factors less. It does not claim autofill works everywhere. Every
  code field (sign-in, setup, the step-up dialog, account deletion) is one shared
  six-digit input with the numeric keypad and `autocomplete="one-time-code"`; a pasted
  "123 456" or "123-456" is normalised and the sixth digit submits. Recovery codes can
  be copied or downloaded as a `.txt` made in the browser (never sent anywhere). The
  step-up dialog says "Confirmed — no code needed until HH:MM" while this browser holds
  a grant, with "Lock now".
- A correct password or provider sign-in then gives a 5-minute proof cookie, not a
  session. The code or a recovery code turns it into a session.
- Each code works once. Guesses are limited to 5 per 5 minutes per account.
- Ten recovery codes are shown once and stored hashed.
- Turning it ON ends every other session and re-issues this one (added 2026-11-09,
  OD-2): someone holding a stolen session and the password could otherwise enrol
  their own authenticator and keep every session the owner already had.
- Turning it off needs the password and a code, and ends every other session.

**Step-up grants** (added 2026-11-09, OD-2, migration `055_step_up_grants.sql`,
`platform/backend/src/security/stepUp.ts`). A correct authenticator code before a Bot
or Operations command leaves a grant for five minutes, fixed from the moment the code
was entered and never extended by use. The browser holds only an opaque random handle
in the cookie `srtrend_stepup` (HttpOnly, SameSite=Strict, Path=/api); the database
stores its SHA-256. While it is valid, grant-tier commands (Bot halt, resume, pause or
start a bot, close or partly close a trade, pause or resume new entries, Platform halt
and resume, a Platform manual BUY) need no new code. Fresh-tier commands (Bot and
Platform risk limits, account deletion, and the existing two-factor changes) ask for a
credential every time; a correct code there also mints a grant. Only a code mints a
grant, never a password. A grant stops working when it expires, when "Lock now" is
pressed (`POST /api/auth/step-up/revoke`), on sign-out in that browser, and, for every
browser of the account, on sign-out everywhere, a password change, two-factor turned
on or off, new recovery codes, a reclaim, an administrator's two-factor reset or the
account's deletion. It is also refused if the account's session version or role is no
longer what it was when it was minted. `GET /api/auth/step-up/status` tells the dialogs
whether a code is needed (`{twoFactorEnabled, method, grant: {valid, expiresAt?}}`, no
secret). Step-up guesses have their own limit (5 per 5 minutes per account), separate
from the sign-in second step, so wrong codes in a dialog cannot lock the administrator
out of signing in. Platform halt, resume and risk limits append
`platform.<kind>.requested|succeeded|refused` rows to `admin_audit`.

**Joining by email.** If an unverified account's address signs in through Google or
GitHub, the provider has proved who owns it, and the account is taken back for that
person in case someone else registered it first. In one transaction, with the account
row locked: the password, the two-factor secret and recovery codes, BOTH provider links
(a squatter may have linked their own Google or GitHub), push devices and any
outstanding verification links are removed, the avatar becomes the provider's picture,
every session ends, the email counts as verified, and the provider in use is linked. If that provider id turns out to be on
another account, nothing changes and the sign-in fails with "already linked". A
verified account keeps its password, its other links and its two-factor setup, and
must still pass its second factor.

**Linking Google or GitHub from the profile.** The round trip is bound to the session
that started it: the callback links only for that same signed-in account at the same
session version, so a link started before a sign-out-everywhere, a password change or
a reclaim does nothing. Each round trip works once. Linking needs a verified email (the
built-in account counts as verified); an unverified account may link only a Google or
GitHub account whose verified email is its own address, which then verifies it.
Otherwise the browser returns to `/login` with a message saying so, and the profile
says it beside the link buttons. Linking is not a sign-in: it issues no new session and
records no sign-in, and the current session carries on.

**GitHub.** OAuth with PKCE in `platform/backend/src/security/github.ts`. It only accepts
a primary, verified address, and a GitHub account without one is refused.

**Sign-in history.** The newest 50 sign-ins per account, with method, address and browser,
shown on the profile. Deleting an account deletes them.

**Locked out of the built-in (installation owner) account.** Use a recovery code. If those are lost too,
someone with access to the server runs the reset script (added 2026-11-09):

    cd platform/backend && npm run reset-admin-2fa -- --admin          # local
    docker exec -i <backend> node dist/scripts/resetAdmin2fa.js --admin  # deployed

(`--admin` or any account's id.) In one transaction it clears the TOTP secret, its
enabled time and last step, deletes the recovery codes and every step-up grant, bumps
the session version so every session ends, and appends an `admin_audit` row
`auth.2fa.reset` with no actor. Sign in with the password, then turn two-factor on
again from the profile. A running server may keep its cached view of the account for
up to 15 seconds. There is no way to do this from the app.

### Not built

Password reset by email and changing an account's email address. Failed sign-ins aren't
recorded in the history. Rate limits are per process, as `security/rateLimit.ts` states.

### Turning it on in production

Everything stays off until these are set in `/opt/srtrend/deployment/.env`:

1. **Email.** Verify the sending domain in Amazon SES (`ap-south-1`) and add its DNS
   records in Hostinger. Request production access, because until then SES only delivers
   to verified addresses. Set `EMAIL_FROM`, for example `no-reply@alphawebstudioz.com`.
2. **Email permission.** Allow `ses:SendEmail` for that identity on the instance role.
   Containers may not be able to reach that role, depending on the instance's metadata
   hop limit. If sending fails with a credentials error, don't raise the hop limit, which
   would give every container the role. Create an IAM user limited to `ses:SendEmail`,
   and set `SES_ACCESS_KEY_ID` and `SES_SECRET_ACCESS_KEY`.
3. **GitHub.** Create an OAuth App with the callback
   `<PUBLIC_BASE_URL>/api/auth/github/callback`, and set `GITHUB_CLIENT_ID` and
   `GITHUB_CLIENT_SECRET`.
4. **Deploy check.** Production has migrations this repository doesn't ship
   ([OPERATIONS §10](OPERATIONS.md)), so check the dry run applies `052` cleanly.

## When the session cannot be read

A failed `/api/auth/me` read offers no account page and no installation-wide
control, because the account is not known. It retries by itself (after 2, 5, 15, then every 30
seconds, and at once when the browser comes back online), and the chart says why
its trading controls are hidden (`SessionCheckBanner`).

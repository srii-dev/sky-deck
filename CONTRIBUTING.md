# Contributing to SkyDeck

SkyDeck is a non-commercial hobby project. These notes are for anyone (including coding agents) changing the code. Read `AGENTS.md` for the architecture rules and `ARCHITECTURE.md` for how the pieces fit.

## Set up

Requirements: Node.js 22.12 or newer (CI uses the latest 22; the tests load parse5 8, which is ES-module-only, with `require()` through jsdom, and Node 22.12 is the first 22 that allows that without a flag; the unit tests also run on Node 25 and 26, whose built-in `localStorage` the test setup replaces with jsdom's) and [Bun](https://bun.sh). Windows works: the development server's cold-start errors were fixed on 2026-11-25 (dev-plan 0h).

```sh
bun install
bun run dev
```

No API keys are needed to run the app. Never commit secrets, `.env` files or real captured data (messages, positions of private aircraft, personal details).

## Configuration and secrets

- Copy `.env.example` to `.env` for local work. `.env` is ignored by git; `.env.example` holds names only.
- Secrets are read on the server only, through `src/lib/server-config.server.ts` (`requireConfig("supabase")`). Never read `process.env` directly in a feature and never print a value.
- A variable that starts with `VITE_` is sent to every browser. Never put a secret there.
- Database changes are SQL files in `supabase/migrations/` (see `supabase/README.md`): row-level security on for every table, no secrets in the SQL. Put per-user limits in a trigger, never as a subquery on the same table inside a policy: Postgres refuses that with "infinite recursion detected in policy" (it happened twice, for the watchlist and for web push). Let the server set timestamps that ordering or limits depend on.
- A new server setting goes into a group in `CONFIG_GROUPS` (`server-config.server.ts`), `.env.example` (name and a comment, no value) and `DEPLOY.md` (the `wrangler secret put` command). Cron jobs are Nitro plugins in `src/server/` with their cron in `vite.config.ts`; each plugin must ignore the other crons, and the Free plan allows 5 per account.

## The four checks

Run these before opening a pull request. CI runs the same four on every pull request, plus the browser smoke tests (`bun run test:e2e`; install the browser once with `bun x playwright install chromium-headless-shell`).

```sh
bun run test
bun x tsc --noEmit
bun run lint
bun run build
```

The browser tests have four parts: `e2e/smoke.spec.ts` (every page loads), `e2e/screens.spec.ts` (screenshots at three widths in both themes, saved in `test-results/screens/`), `e2e/a11y.spec.ts` (names, landmarks, keyboard, contrast at rest and on hover, 24 px targets, live regions, reduced motion; shared checks in `e2e/a11y-checks.ts`) and `e2e/flows.spec.ts` (flows through the map). Two more run only when asked: `e2e/production.spec.ts` with `E2E_PRODUCTION=1` against a production build (the live site after a deploy), and `e2e/readme-images.spec.ts`, which only draws the README pictures (`node scripts/make-readme-images.mjs`). The flows never touch the live providers: Playwright starts `e2e/stub-upstream.mjs` and points the app at it with `ADSB_UPSTREAM_OVERRIDE`. To add a flow, give the stub the aircraft or answer you need, select aircraft through the search box or the N and P keys (they are drawn on a canvas), and wait for a state on the page, never for a fixed time. On CI the flows run only against the production build (the worker job); against the dev server they run on your own machine.

Lint has no errors and no warnings (since 2026-11-25); keep it that way. Format only the files you changed (`bun x prettier --write <files>`), and do not run Prettier on `README.md`.

## Branches and pull requests

- Work is planned in `dev-plan.md`. Each phase is built in two halves; each half is one branch named `ide/phase-<number>-half-<1 or 2>` (for example `ide/phase-4-half-1`), cut from `origin/dev`.
- `dev` is for working and `main` is production. Pull requests target `dev`, never `main`; they are merged with a merge commit once all four checks are green. The owner merges (or tells the assistant to).
- To put changes live, promote `dev` to `main` and deploy from `main` (see "Promote and deploy" below). Nothing is deployed from `dev` or from a feature branch.
- Small commits, one concern each. Stage files by name. Never rewrite pushed history (no force-push, rebase or amend of pushed commits).
- Push once when the half is finished and tested.

### Half-phase test pass (before the pull request)

1. The four checks pass.
2. Every item of the half is tried in a visible browser at 1280, about 746 and 375 px wide, including the empty and failure states (provider down, quota used up, nothing found). Keep a screenshot of each changed screen at the three widths with the report.
3. A new or changed data source: make one real request to see its format, read its terms, and add the credit to the Credits dialog (`src/lib/credits.ts`) and the README.
4. Update `dev-plan.md`, the README and `CHANGELOG.md` for what changed, `DATA.md` if anything new is stored or sent, and `DEPLOY.md` if a setting, migration, cron or Durable Object is added.
5. Write a short report in the pull request: commits, commands with pass counts, what tests prove, what is NOT verified, risks.

Unfinished features ship behind a feature flag (`src/lib/flags.ts`, `useFlag` in `src/hooks/use-flag.ts`), so `dev` always works.

## Adding a data source safely

- Free and, where possible, keyless. Never put a key in the repository or the browser bundle: keys live in server-side environment variables only.
- Read the terms before building. If they restrict automated, commercial or operational use, or require a licence, stop and ask.
- Call providers from a server function (`createServerFn`), never directly from the browser, unless the rule file says otherwise for that source (Airframes ACARS is the documented exception).
- Pace requests, share identical in-flight requests, cache briefly, back off on 429 and failures, and show a clear message when the source is unavailable.
- Tests use fake fetch, clock and sleep. Tests never make real provider requests.
- Add attribution to the Credits dialog.

## Releases

- Versioning: `0.x` until the first public release, then Semantic Versioning. The first release is tagged `v0.1.0` at the soft launch (plan item 17f).
- `CHANGELOG.md`: add a line under "Unreleased" in the pull request that makes the change (Added, Changed, Removed, Fixed). On release, rename "Unreleased" to the version and date and start a new "Unreleased".
- To release: all four checks green on `dev`, the release checklist in `dev-plan.md` (17e) done, promote `dev` to `main` (see "Promote and deploy"), tag that commit, and create a GitHub release whose notes are the changelog section.

## Claude review

`.github/workflows/claude-review.yml` has Claude review every pull request from this repository and comment on it (inline comments plus a short summary); it can read code and write comments, not change files. It needs the repository secret `CLAUDE_CODE_OAUTH_TOKEN` (made on the owner's computer with `claude setup-token` and stored with `gh secret set CLAUDE_CODE_OAUTH_TOKEN`); without the secret the job skips itself. Reviews use the owner's Claude plan allowance. Comments are posted with the workflow's own GitHub token, so the Claude GitHub App does not have to be installed (it is only needed for `@claude` comments, which this workflow does not use).

## Promote and deploy

`main` only ever moves forward to a `dev` commit whose checks are green (a fast-forward: `git push origin origin/dev:refs/heads/main`, no force). Then check out `main`, run `bun run build` and `bun run deploy`, and run the live tests against the site (`E2E_BASE_URL=<address> E2E_PRODUCTION=1 npx playwright test`) and the uptime check. If the live site breaks, roll back with `bunx wrangler rollback --name skydeck` (see `DEPLOY.md`; Cloudflare refuses a rollback past a deploy that added a Durable Object class, such as the first one with `PushHub`) and fix on `dev`. Deploys are by hand until Cloudflare is connected to the repository.

## Dependencies

Dependabot opens weekly grouped pull requests against `dev`. Adding a dependency needs the owner's approval. CI prints a vulnerability report (`bun audit`); it is informational until known issues in development tools are cleared.

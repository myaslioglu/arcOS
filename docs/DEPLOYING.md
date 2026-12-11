# Deploying

How a change reaches https://4rcos.com and the testnet site, https://testnet.4rcos.com. A deploy runs from GitHub
Actions, signs in to Google Cloud without a key file, and starts as soon as the checks and both bundles pass, so
merging into `main` is the deploy decision. Both sites come from the same commit in the same run: ArcOS from the App
Hosting backend `arcos`, the testnet site from the backend `arcos-testnet` (see [The testnet site](#the-testnet-site)).
The testnet site takes part only once the repository variable `ARCOS_TESTNET_READY` is `true`; until then every deploy
is of ArcOS alone.

1. **A pull request runs CI** ([ci.yml](../.github/workflows/ci.yml)): typecheck, lint, the tests (those of the deploy
   scripts, and a check of the deploy workflow's rules, included), the web build, the ABI drift check and `npm audit`.
   Nothing is deployed from a pull request. The three audits (the root lockfile, `tools/firebase`, `functions/deploy`)
   run through `scripts/audit.mjs`: it fails on every high or critical finding except those whose advisories are listed
   in `scripts/audit-allowlist.json`, each by GHSA id, with the package it is about, a reason, an `until` date after
   which the entry no longer counts, and the audit roots it applies to (`paths`; the root alone when left out). An
   allowlisted package must also be a devDependency only (`npm ls --omit=dev <package>` finds no path to it), or the
   finding fails anyway, unless the entry says `runtime: true` with a reason that explains why that exposure is
   acceptable there; the step prints such an allowance as a WARNING. The allowlist is for advisories with no published
   fix, which an `overrides` entry in package.json cannot settle; the step prints each allowance with its reason.
2. **Merging into `main` starts the Deploy workflow** ([deploy.yml](../.github/workflows/deploy.yml)). A small `plan`
   job first chooses the sites (step 5); it checks nothing out and holds no token. Then two jobs run side by side. They
   install the project's dependencies and run its build, which is third-party code, so they hold no Google Cloud
   credential and no secret. `checks` runs the same CI again on the merged commit. `bundle` builds one bundle per site
   the run deploys, side by side: the mainnet one with the public values in
   [apps/web/apphosting.yaml](../apps/web/apphosting.yaml), the testnet one with
   [apps/web/apphosting.testnet.yaml](../apps/web/apphosting.testnet.yaml) merged over it, as App Hosting merges it
   (`scripts/apphosting-env.mjs --environment testnet`), so neither can drift from its site. Each checks that its
   settings name its own network, and keeps its build output for one day as an artifact. The owner decides when to
   merge; auto-merge is not used.
3. **The `production` environment, then the deploy.** The `deploy` job belongs to a GitHub environment named
   `production`, which accepts the `main` branch only. It starts as soon as `checks` and its bundles have passed; no
   Google Cloud credential exists until then. Every merge deploys, including one that only changes docs. Runs queue one
   behind another (a newer waiting run replaces an older waiting one), and a deploy that has started is not cancelled.
   The bundles are kept for one day, so a `deploy` job started later than that fails at the download and the workflow
   has to be re-run (all jobs).
4. **The deploy, then the smoke checks.** The `deploy` job holds the credential, so it runs none of the project's
   dependencies and none of its build. Once `checks` and the bundles have passed it:
   - downloads each bundle as data, by name, into a temporary folder outside the workspace (the Firebase CLI uploads the
     workspace as the source);
   - scans the bundles (`scripts/scan-bundle.mjs`, taken from this job's own checkout and needing no dependencies) for a
     list of forbidden strings kept in a secret, and stops on any match, or if the list is missing or empty. Because App
     Hosting builds the site again from the uploaded source, the scan covers a build of the same commit, lockfile and
     settings, not the running files themselves;
   - signs in with Workload Identity Federation: GitHub's short-lived token for this repository's `production`
     environment is exchanged for short-lived access as a service account that can do only what a source deploy needs;
   - installs the Firebase CLI from its lockfile (`tools/firebase`: one exact version, every package in its tree
     locked with an integrity hash, install scripts off) and runs `firebase deploy --only apphosting:arcos` with it. The
     CLI uploads the source, App Hosting builds it and rolls it out, and the CLI waits until the rollout has finished;
   - then, only once that has succeeded, reads the environment name of `arcos-testnet` (it must be `testnet`, or App
     Hosting would build it from `apphosting.yaml` alone, as a copy of ArcOS) and runs
     `firebase deploy --only apphosting:arcos-testnet` the same way.

   A separate `smoke` job, with no credentials, then calls ArcOS (`scripts/smoke.mjs`) whenever its deploy succeeded,
   even if the testnet deploy after it failed: `/` answers 200, `/api/pulse` answers 200 with 1,024 ratios, and
   `/api/approvals` answers 200 with at least one row. It retries for
   about two minutes, since a fresh rollout can take a moment. A failed smoke check means the new version is already
   live, so confirm the failure by hand before rolling back: open the site and the two routes in a browser. The
   approvals check reads the allowances of Multicall3, a public contract that anyone can change, so that check can fail
   while the deploy is fine. If the failure is real, roll back (below).
5. **Which sites, and what a failure stops.** A push to `main` deploys both. A manual run (Actions, Deploy, Run workflow)
   can pick `targets`: `both` (the default), `mainnet` or `testnet`; it builds, scans and deploys only those. The
   testnet site is gated by the repository variable `ARCOS_TESTNET_READY`:
   - While it is not exactly `true` (unset included), a push builds, scans and deploys ArcOS alone; the testnet bundle
     isn't built, and the run shows a notice saying so. A manual run with `targets: both` or `testnet` fails at once in
     `plan`, before anything is built or deployed, and says to run again with `targets: mainnet`. It fails rather than
     quietly dropping the testnet site, so a manual run never deploys less than it was asked to.
   - Once it is `true`, both legs run as described here.

   The same run can also deploy the functions (`arcosIndexer`), after the sites. They are gated the same way, by
   `ARCOS_FUNCTIONS_READY`, and `targets: functions` deploys them alone ([OPERATIONS.md](OPERATIONS.md#deploying)). A
   manual run of the sites never deploys them. The workflow never deploys the Firestore indexes or rules: the pinned
   CLI compiles the rules through the Rules API even for `--only firestore:indexes`, and the deployer has no rules
   permission, on purpose. The owner deploys both by hand with `firebase deploy --only firestore:arcos`, as in the
   Firestore foundation's steps ([OPERATIONS.md](OPERATIONS.md#deploying)).

   The order keeps the testnet site from breaking ArcOS:
   - A bundle that fails to build, either one, stops the run before the deploy job, and nothing is deployed. To ship
     ArcOS while the testnet build is broken, run the workflow with `targets: mainnet`.
   - ArcOS deploys first. If its deploy fails, the testnet deploy doesn't start.
   - If the testnet deploy fails (or its environment name check does), ArcOS is already live and its smoke checks still
     run; the run is marked failed for the testnet site only. Fix it and start a new manual run with
     `targets: testnet`; "Re-run failed jobs" would re-run the whole deploy job, ArcOS included. The first time a
     testnet deploy fails, check that the smoke job still ran: it reads an output of the deploy job, which GitHub is
     expected to publish from a failed job too.
   The testnet site has no smoke job: `scripts/smoke.mjs` reads mainnet data. After a testnet deploy, open
   https://testnet.4rcos.com (the menu bar shows "Testnet") and check that
   `curl -sI https://testnet.4rcos.com | grep -i x-robots-tag` answers `noindex, nofollow`.
6. **A dry run, and rolling back.**
   - *Dry run:* Actions, Deploy, Run workflow, tick `dry_run`. It runs the checks and the bundle build, scans and signs
     in, then lists the App Hosting backends and stops. Use it after changing anything in the
     setup below. It proves the sign-in and the read access to App Hosting; the upload to Cloud Storage is first
     exercised by a real deploy. Its table should list `arcos`, and `arcos-testnet` once that backend exists. Until
     `ARCOS_TESTNET_READY` is `true`, pick `targets: mainnet` for a dry run, or it fails in `plan`.
   - *Rolling back:* in the Firebase console open App Hosting, the `arcos` backend (or `arcos-testnet`), its Rollouts
     tab, and choose "Roll back to this build" on an earlier build. This is instant and does not rebuild. To go back
     in git as well, revert the commit and merge the revert; that goes through the same workflow.

## What the setup holds

- **The `production` environment** (repository settings, Environments): no required reviewer (a merge into `main` is
  the deploy decision), deployment branches limited to `main`, and administrator bypass off.
- **Repository variables** `GCP_WIF_PROVIDER` and `GCP_DEPLOY_SA`: the identity provider's resource name and the service
  account's address. They identify things; they are not secrets.
- **The secret `BUNDLE_DENY_PATTERNS`**: one regular expression per line, matched without regard to case and written
  plainly, without slashes around it (as in `/expression/i`) or quotes. The scan stops on a line written that way, since
  it would look for the slashes or quotes too and find nothing, and on a line that is not a valid expression. The list
  is not in the repository.
- **The Firebase CLI** (`tools/firebase`): a private package that names the CLI at one exact version, and its
  `package-lock.json`, which locks the CLI's whole dependency tree. The CLI ships no lockfile of its own, and it is the
  code that runs with the deploy credential. The folder is not an npm workspace of the repo root (the root workspaces
  are `apps/*` and `packages/*`), so the root install never installs it, and its `node_modules` stays out of the source
  the deploy uploads (`firebase.json` and `.gitignore` both leave out `node_modules`). To bump it, change `package.json`
  and regenerate the lockfile with npm 11.19.1: in that folder run `npm install --package-lock-only --ignore-scripts`,
  again until the file stops changing. The deploy job installs it with Node 22's bundled npm 10, so also check that
  `npm ci --ignore-scripts --prefix tools/firebase` works with npm 10. Then run `npm audit --prefix tools/firebase`, read the CLI's release notes, and
  run a dry run before the next real deploy. The same CLI runs `@arcos/data`'s tests: its unit tests load the CLI's
  deploy code (ci.yml) and its emulator suite starts the Firestore emulator with it (emulator.yml), so a bump must pass
  both, `npm test -w @arcos/data` and `npm run test:emulator -w @arcos/data`. Also change the version in the
  `functions:artifacts:setpolicy` command of [OPERATIONS.md](OPERATIONS.md#setting-it-up) (a test in
  `scripts/deploy-workflow.test.mjs` checks the two match). Its `overrides` pin `basic-ftp` and `tar` a major past what
  the CLI declares: on a bump, check that the new version still uses them as checked (`tar`:
  [SECURITY.md](../SECURITY.md#tar-via-the-firebase-cli-in-toolsfirebase); `basic-ftp`: the commit that added it,
  d1c15da, through `proxy-agent` and `get-uri`), and drop one the CLI no longer needs. After a change to `overrides`,
  run `npm update <package> --package-lock-only --ignore-scripts` in that folder first: when a changed selector still
  accepts the version already locked, `npm install` keeps that version.
- **Google Cloud**: a workload identity provider that accepts tokens only from this repository's `production`
  environment, and a deployer service account with App Hosting Developer, Service Usage Consumer and Storage Bucket
  Viewer on the project, and Storage Object Creator on the bucket that holds uploaded source. It has no key. The same
  roles cover both backends (see [The testnet site](#the-testnet-site)). The functions need more roles,
  listed in [OPERATIONS.md](OPERATIONS.md#setting-it-up).
- **Two App Hosting backends** in `europe-west4`, both listed in `firebase.json` with the root `apps/web`: `arcos`
  (https://4rcos.com), which runs as `arcos-web@` and has no environment name, so it reads `apphosting.yaml` alone; and
  `arcos-testnet` (https://testnet.4rcos.com), which runs as `arcos-testnet-web@` and has the environment name
  `testnet`.

The workflow never writes a credential into the repository. The sign-in step leaves a credentials file in the workspace,
which the deploy would upload with the source, so `.gitignore` lists `gha-creds-*.json` and the job fails if it doesn't.

## Watchdog's Telegram settings

Watchdog's routes (`/api/watches`, `/api/telegram/link` and `/api/telegram/webhook`, in `apps/web/src/lib/watch-server.ts`)
read two more runtime settings from [apps/web/apphosting.yaml](../apps/web/apphosting.yaml). Neither reaches the build
(`scripts/apphosting-env.test.mjs` checks that), and the rest of the site runs as before without them:

- `TELEGRAM_WEBHOOK_SECRET`, a Secret Manager secret pinned to a version (`TELEGRAM_WEBHOOK_SECRET@1`): what Telegram
  sends in the `X-Telegram-Bot-Api-Secret-Token` header of every call to the webhook, 32 to 256 characters of
  `A-Za-z0-9_-`. The route compares it in constant time before it reads anything else, and answers 503 while the
  setting is missing, or not 32 to 256 characters of `A-Za-z0-9_-`.
- `TELEGRAM_BOT_USERNAME`, a plain value: the bot's public username, which the link `/api/telegram/link` answers opens
  (`https://t.me/<username>?start=<code>`). It is public, not a secret. While it is `none`, that route answers 503.

The bot's own token is the indexer's (`TELEGRAM_BOT_TOKEN`, a functions secret that arrives with the indexer step,
pull request #39, along with its section of [OPERATIONS.md](OPERATIONS.md)); the site never holds it and never calls
the Bot API. A webhook reply rides in the response body.

### Owner steps

Once, before the pull request that adds the two entries merges: a merge rolls out, and a rollout whose pinned secret is
missing fails. From a machine signed in as the owner (`gcloud auth login`, `firebase login`), with
`export PROJECT_ID=arcos-c80cf`:

1. **The secret.** 43 random base64url characters, piped straight into Secret Manager and never printed. Use the
   replication the session secret has (`gcloud secrets describe ARCOS_SESSION_SECRET --project "$PROJECT_ID"
   --format='yaml(replication)'`): `--replication-policy=automatic` below, or `--replication-policy=user-managed
   --locations=europe-west4`.

   ```sh
   openssl rand 32 | basenc --base64url | tr -d '=\n' | gcloud secrets create TELEGRAM_WEBHOOK_SECRET \
     --project "$PROJECT_ID" --data-file=- --replication-policy=automatic
   ```

2. **Access for the mainnet backend.** `arcos` reads it at runtime, as it reads `ARCOS_SESSION_SECRET`:

   ```sh
   firebase apphosting:secrets:grantaccess TELEGRAM_WEBHOOK_SECRET --backend arcos --project "$PROJECT_ID"
   ```

   Then compare the two policies, and if the session secret has a member the new one lacks, add the same binding:

   ```sh
   gcloud secrets get-iam-policy TELEGRAM_WEBHOOK_SECRET --project "$PROJECT_ID"
   gcloud secrets get-iam-policy ARCOS_SESSION_SECRET --project "$PROJECT_ID"
   ```

   The testnet backend needs nothing: it reads the value `none` (see [The testnet site](#the-testnet-site)).

3. **The bot's username**, from BotFather, is `TELEGRAM_BOT_USERNAME` in `apps/web/apphosting.yaml` (`arcoscombot`). It
   is public and needs no secret; a value that isn't a bot's username (`none`, as on testnet) makes `/api/telegram/link`
   answer 503.

4. **After the rollout**, once https://4rcos.com serves `/api/telegram/webhook`, register the webhook with Telegram.
   This step also needs `TELEGRAM_BOT_TOKEN`, which the indexer step (pull request #39, its owner steps) creates: run
   it only once that secret exists too. Both values are read from Secret Manager into the shell and only the HTTP
   status is printed; expect `200`:

   ```sh
   TOKEN=$(gcloud secrets versions access 1 --secret TELEGRAM_BOT_TOKEN --project "$PROJECT_ID")
   HOOK=$(gcloud secrets versions access 1 --secret TELEGRAM_WEBHOOK_SECRET --project "$PROJECT_ID")
   curl -sS -o /dev/null -w '%{http_code}\n' "https://api.telegram.org/bot${TOKEN}/setWebhook" \
     --data-urlencode 'url=https://4rcos.com/api/telegram/webhook' --data-urlencode "secret_token=${HOOK}" \
     --data-urlencode 'allowed_updates=["message"]' -d drop_pending_updates=true -d max_connections=5
   unset TOKEN HOOK
   ```

   Use the custom domain, never the `hosted.app` address. To rotate the webhook secret: add a new version, bump the
   `@N` pin in `apphosting.yaml`, roll out, then run this step again with that version.

## The Inspector's other chains

The Inspector's routes for Ethereum, Base, Arbitrum One and OP Mainnet (`/t/<chain>/<address>` and its card,
`/badge/<chain>/<address>`, `/api/inspect/<chain>/<address>`; `apps/web/src/lib/inspect-route.ts`) read three more
settings from [apps/web/apphosting.yaml](../apps/web/apphosting.yaml). Without any of them the site runs as it does now:
those routes answer 404, and Arc's are unchanged. What each chain reads, and what was measured, is in
[INSPECTOR-CHAINS.md](INSPECTOR-CHAINS.md); what it costs is in
[OPERATIONS.md](OPERATIONS.md#the-inspectors-other-chains).

- `NEXT_PUBLIC_INSPECT_CHAINS`, a plain value at BUILD and RUNTIME: the chains switched on, by slug, separated by
  commas (`ethereum`, `base`, `arbitrum`, `optimism`). Unset or empty, none is. It is public: it names chains, nothing
  more. On the testnet site it does nothing, since these chains exist on mainnet only.
- `INSPECT_RPC_KEY`, a Secret Manager secret pinned to a version (`INSPECT_RPC_KEY@1`), RUNTIME only: the Alchemy key,
  one for the four chains. The server reads it in `apps/web/src/lib/rpc-urls.ts` and sends it in the `Authorization`
  header, never in a URL. Without it, or with the value `none`, the server reads each chain's public RPC only, which
  works but promises no capacity.
- `INSPECT_EXPLORER_DAILY_BUDGET`, an optional plain RUNTIME value: the explorer calls each server instance may make in
  a UTC day for these chains. Left out, it is 300 ([OPERATIONS.md](OPERATIONS.md#the-inspectors-other-chains)).

The explorer reads use the existing `BLOCKSCOUT_API_KEY`, by chain id; nothing new is needed for them. On Blockscout's
free plan, though, Base has none; they take a paid plan ([INSPECTOR-CHAINS.md](INSPECTOR-CHAINS.md#where-the-reads-go)).

### Owner steps

Once, before the pull request that names `INSPECT_RPC_KEY` in `apphosting.yaml` merges: a merge rolls out, and a rollout
whose pinned secret is missing fails. In bash, the shell Cloud Shell runs (the `read -rsp` line below is bash's), on a
machine signed in as the owner (`gcloud auth login`, `firebase login`), with `export PROJECT_ID=arcos-c80cf`:

1. **The key.** In the Alchemy dashboard (https://dashboard.alchemy.com/apps), create an app for the site, apart from any
   key used for development, with Ethereum, Base, Arbitrum and OP Mainnet (mainnet each) enabled for it, and copy its
   API key. Keep it out of chats, tickets and files.

2. **The secret.** Pasted at a silent prompt, piped straight into Secret Manager and printed nowhere. Use the
   replication the session secret has (`gcloud secrets describe ARCOS_SESSION_SECRET --project "$PROJECT_ID"
   --format='yaml(replication)'`): `--replication-policy=automatic` below, or `--replication-policy=user-managed
   --locations=europe-west4`.

   ```sh
   read -rsp 'Alchemy key: ' K; echo; printf %s "$K" | gcloud secrets create INSPECT_RPC_KEY \
     --project "$PROJECT_ID" --data-file=- --replication-policy=automatic; unset K
   ```

3. **Access for the mainnet backend.** `arcos` reads it at runtime, as it reads `ARCOS_SESSION_SECRET`:

   ```sh
   firebase apphosting:secrets:grantaccess INSPECT_RPC_KEY --backend arcos --project "$PROJECT_ID"
   ```

   Then compare the two policies, and if the session secret has a member the new one lacks, add the same binding:

   ```sh
   gcloud secrets get-iam-policy INSPECT_RPC_KEY --project "$PROJECT_ID"
   gcloud secrets get-iam-policy ARCOS_SESSION_SECRET --project "$PROJECT_ID"
   ```

   The testnet backend needs nothing: it reads the value `none` (see [The testnet site](#the-testnet-site)).

4. **The bundle scan (optional).** Only for an owner who keeps their own copy of the list in the secret
   `BUNDLE_DENY_PATTERNS` ([What the setup holds](#what-the-setup-holds)): GitHub never shows a secret's value again, so
   the list can only be set anew whole, from that copy, where the secret is kept (Settings, Secrets and variables,
   Actions; or Settings, Environments, `production`). Add this line to it, as it is, and not the key:

   ```text
   g\.alchemy\.com/v2/[A-Za-z0-9_-]{16,}
   ```

   The key itself isn't needed there. It is a runtime secret, which the server reads as requests come in, and it is
   never part of a build, so no bundle can hold it; written into the list it would only be one more plain copy of it.
   What a build could hold is a key put into an Alchemy URL (`https://base-mainnet.g.alchemy.com/v2/` and the key) at
   build time, and the line catches that: the deploy then fails, whether the URL is in the browser's bundle or the
   server's, and prints only the line's number. No build holds one now: the server's Alchemy URLs end at `/v2`, and App
   Kit's public endpoints are `*.g.alchemy.com/public`. Without a copy of the list, leave this step out.

5. **The pull request that switches a chain on** (not before steps 2 and 3, and not before the Inspector window reads
   the chain its links carry) adds to `apphosting.yaml`:

   ```yaml
   - variable: INSPECT_RPC_KEY
     secret: INSPECT_RPC_KEY@1
     availability:
       - RUNTIME
   - variable: NEXT_PUBLIC_INSPECT_CHAINS
     value: base
     availability:
       - BUILD
       - RUNTIME
   ```

   and `INSPECT_RPC_KEY` with the value `none`, RUNTIME only, to `apphosting.testnet.yaml`, with
   `scripts/apphosting-env.test.mjs` updated to match (it fails while the merged testnet file names a secret). One chain
   at a time: `base` here is an example. After the rollout, open https://4rcos.com/t/base/0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913
   (Base's USDC): it shows a report that names Base, and the Alchemy dashboard shows the requests. To add a chain, add
   its slug to the value (`base,ethereum`); each change is a merge and a rollout. On 2026-11-28 the owner chose to switch
   the four on together (`ethereum,base,arbitrum,optimism`); taking one off is a merge that removes its slug.

   No chain may be switched on before the change to the Inspector window (`apps/web/src/apps/inspector/Window.tsx`)
   that reads the chain from its link has landed. Off Arc, the proof page's "Open in ArcOS" links to
   `/#app:inspector?chain=<slug>&token=<address>` (`apps/web/src/lib/proof-view.tsx`), and a window that ignores
   `chain=` inspects that address on Arc instead.

To rotate the key, see [OPERATIONS.md](OPERATIONS.md#the-inspectors-other-chains): add a new version, bump the `@N` pin,
roll out, and only then revoke the old key and destroy its version.

## The testnet site

https://testnet.4rcos.com is the same code built for Arc Testnet, on a backend of its own, `arcos-testnet`. It is where
an app that needs one of ArcOS's own contracts (Vault and Vesting, later Pro) goes live first: the app registry
(`apps/web/src/apps/registry.ts`) lists such an app live only on a network where `ARCOS` in `@arcos/chain` names its
contract, and its grey "work in progress" window elsewhere. No such contract has a mainnet address before the audit
gates, so ArcOS never lists one early. The site shows a "Testnet" badge beside the brand and tells search engines to
leave it out: `robots` metadata and an `X-Robots-Tag: noindex, nofollow` header on every answer. It has no robots.txt
rule, since a crawler kept out by one never reads the noindex. A mainnet build has none of these.

### How its settings are made

App Hosting reads `apphosting.<environment name>.yaml` from the app's root and merges it over `apphosting.yaml` at build
time, the environment's values winning ([Firebase: multiple environments](https://firebase.google.com/docs/app-hosting/multiple-environments);
the merge is `MergeEnvVars` in App Hosting's buildpack, `GoogleCloudPlatform/buildpacks`, `pkg/firebase/apphostingschema`).
An `env` item of the environment's file replaces the base item of the same variable whole (value or secret, and
availability); base items it doesn't name are kept; `runConfig` is merged key by key. A backend without an environment
name reads `apphosting.yaml` alone. So `apps/web/apphosting.testnet.yaml` names only what differs:

- `NEXT_PUBLIC_ARC_NETWORK` `testnet` and `NEXT_PUBLIC_SITE_URL` `https://testnet.4rcos.com` (the WalletConnect
  metadata's url and icon come from the site URL);
- `NEXT_PUBLIC_FEE_RECIPIENT` `none`: a merge can't remove an item and App Hosting refuses an empty value, so the word
  stands for "no fee recipient", and Swap and Bridge charge no platform fee;
- `BLOCKSCOUT_API_KEY` `none`, a plain runtime value in place of the mainnet secret, so the backend's account needs
  access to no secret. The server then reads the testnet explorer's public API, which answers servers (the mainnet one
  refuses them);
- `ARCOS_SESSION_SECRET` `none`, also a plain runtime value in place of a mainnet secret: shorter than the 32 bytes a
  session key needs, so the testnet site has no key and sign-in answers 503 there. Signing in on testnet would take a
  secret of its own, with access granted to `arcos-testnet`, named here;
- `TELEGRAM_WEBHOOK_SECRET` `none`, a plain runtime value in place of the mainnet secret (see
  [Watchdog's Telegram settings](#watchdogs-telegram-settings)): shorter than the 32 characters a webhook secret needs,
  and the backend's account needs access to no secret. `/api/telegram/webhook` answers 404 on the testnet site, like
  every route over the token index, before it looks at the secret; the `none` only matters for the 503 a mainnet
  server gives while the secret is missing;
- `TELEGRAM_BOT_USERNAME` `none`: not a bot's username, so `/api/telegram/link` answers 503 there and no testnet
  wallet is ever linked to the bot. Watches are mainnet-only anyway: `/api/watches` answers 404 on testnet, like the
  other routes over the token index.
- `INSPECT_RPC_KEY` `none`, once `apphosting.yaml` names the secret (see
  [The Inspector's other chains](#the-inspectors-other-chains)): a plain runtime value in place of the mainnet secret,
  so the backend's account needs access to no secret. The testnet site reads no other chain anyway.

The WalletConnect project ID and `runConfig` are the base file's. `scripts/apphosting-env.mjs --environment testnet`
merges the files the same way for the workflow's testnet bundle, and fails if `apphosting.testnet.yaml` is missing.

### Owner steps

Once. Until the last step sets the repository variable `ARCOS_TESTNET_READY` to `true`, the workflow deploys ArcOS
alone and never touches `arcos-testnet`, so these steps can be done at any pace. Set the variable only after the backend
exists with the environment name `testnet` (steps 2 and 3): from then on every deploy of `main` deploys the testnet site
too, and fails at its environment name check if that name is wrong. Run them from a machine signed in as the owner
(`gcloud auth login`, `firebase login`):

```sh
export PROJECT_ID=arcos-c80cf
export TESTNET_SA="arcos-testnet-web@${PROJECT_ID}.iam.gserviceaccount.com"
```

1. **The service account the testnet site runs as.** It gets App Hosting's runtime role and nothing else: no
   Firestore, no secret.

   ```sh
   gcloud iam service-accounts create arcos-testnet-web --project="$PROJECT_ID" \
     --display-name="ArcOS testnet site (App Hosting arcos-testnet)"
   gcloud projects add-iam-policy-binding "$PROJECT_ID" \
     --member="serviceAccount:${TESTNET_SA}" --role=roles/firebaseapphosting.computeRunner --condition=None
   ```

2. **The backend.** `--non-interactive` makes it a backend deployed from source, like `arcos`: in interactive mode the
   CLI links a GitHub repository instead. Without `--app` it creates a new Firebase web app named after the backend
   (with a suffix if the name is taken); add `--app <the web app ID of arcos>` to share that one instead.

   ```sh
   firebase apphosting:backends:create --backend arcos-testnet --primary-region europe-west4 --root-dir apps/web \
     --service-account "$TESTNET_SA" --project "$PROJECT_ID" --non-interactive
   ```

3. **Its environment name, `testnet`.** Firebase console, App Hosting, `arcos-testnet`, Settings, Environment,
   Environment name: `testnet`, Save. Check it (the deploy workflow reads the same field before each testnet deploy):

   ```sh
   firebase apphosting:backends:get arcos-testnet --project "$PROJECT_ID" --json | jq -r '.result.environment'
   ```

   It must print `testnet`. `arcos` keeps no environment name.

4. **The domain.** Firebase console, App Hosting, `arcos-testnet`, Settings, Domains, Add custom domain:
   `testnet.4rcos.com`. Add the DNS records the console shows at the DNS provider of `4rcos.com`, and wait until the
   console shows the domain connected and its certificate issued.

5. **WalletConnect.** In the Reown dashboard (cloud.reown.com), the project whose ID is in `apps/web/apphosting.yaml`,
   add `https://testnet.4rcos.com` to the domain allowlist, beside `https://4rcos.com`. Without it, phones can't pair on
   the testnet site.

6. **The deployer.** Nothing to grant, and here is why. `arcos-deployer@` holds App Hosting Developer, Service Usage
   Consumer and Storage Bucket Viewer on the project, so they cover a second backend. Its fourth role, Storage Object
   Creator, is on one bucket only. The CLI uploads each backend's source to `firebaseapphosting-sources-<project
   number>-<region>` (firebase-tools, `deploy/apphosting/deploy.js`): one bucket per project and region, not per
   backend. Both backends are in `europe-west4`, so they share the bucket that role is on. To see it:

   ```sh
   PROJECT_NUMBER="$(gcloud projects describe "$PROJECT_ID" --format='value(projectNumber)')"
   gcloud storage buckets get-iam-policy "gs://firebaseapphosting-sources-${PROJECT_NUMBER}-europe-west4" \
     --format=json | jq '.bindings[] | select(.role == "roles/storage.objectCreator")'
   ```

   It should list `arcos-deployer@`. If the `actAs` fallback was ever granted to the deployer on `arcos-web@`, a testnet
   deploy may need the same on `arcos-testnet-web@`. Grant it only if the testnet deploy fails with
   `iam.serviceAccounts.actAs` denied for that account:

   ```sh
   gcloud iam service-accounts add-iam-policy-binding "$TESTNET_SA" --project="$PROJECT_ID" \
     --member="serviceAccount:arcos-deployer@${PROJECT_ID}.iam.gserviceaccount.com" --role=roles/iam.serviceAccountUser
   ```

7. **Turn the testnet deploy on.** A dry run first (Actions, Deploy, Run workflow, `targets: mainnet`, `dry_run`)
   should list both backends. Then set the repository variable, in a clone of this repository with `gh` signed in as
   the owner:

   ```sh
   gh variable set ARCOS_TESTNET_READY --body true
   ```

   or on GitHub: Settings, Secrets and variables, Actions, the Variables tab, New repository variable, name
   `ARCOS_TESTNET_READY`, value `true`. The value must be exactly `true`, lower case.

8. **The first deploy.** Start a manual run with `targets: testnet` (or merge into `main` for both), wait for it to finish, and
   check the testnet site as in step 5 of the deploy above. To turn the testnet deploy off again, delete the variable
   (`gh variable delete ARCOS_TESTNET_READY`) or set it to anything but `true`.

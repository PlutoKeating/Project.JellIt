<div align="center">

# 🟠 JellIt

**Jennifer says: “Not urgent — but I’ll keep an eye on it.”**

Hand the small things that aren’t urgent but easy to forget to her — she’ll gently remind you at the moment that truly fits.

JellIt (formerly J-nify) is the action side of the eWave product family: let things jell. A little more J.

[中文](README.md) · [Website](https://jnify.plutokeating.beer) · [AGPL-3.0](LICENSE)

</div>

---

## Ever caught in this loop?

> Not urgent → set it aside → gone for good → deadline panic → too late

P people aren't unwilling to do well — it's that many things, once set down, genuinely evaporate. Until the last-hour all-nighter, or forgotten forever.

The classic to-do app's answer is "**ring at a set time + shame you with overdue red**". But that only makes you more anxious — and more likely to mute the notifications.

**JellIt takes a completely different path.**

## Jennifer isn't an alarm. She's a secretary who "keeps watch."

She won't set an alarm that says "must do it at 3 PM." She lets each of your things drift on **low battery** in the background, then waits for a real **window that fits**:

| Signal | When she shows up |
| --- | --- |
| 📅 Calendar gap | The 15 minutes you happen to be free |
| ☀️ Weather | Clear skies and a breeze — good for airing the quilt |
| 📍 On your way | You're heading out, and the locker is downstairs |
| 📱 Usage state | You've been scrolling 20 minutes — reply in passing |
| ⏳ Deadline distance | 10 days left — enough, not "too late" |

And every time she surfaces, she tells you **why now** — no reason, no nudge.

> 💡 **Core principle:** Jennifer doesn't solve "self-discipline." She solves timing and friction. She makes the next step small enough to finish in 30 seconds, and always leaves you a graceful exit.

## One line, and it's Jennifer's

Open the app and just say: "pay the card by month-end" / "air the quilt when you can" / "remind me to reply to Xiaoming."

She notes it, then disappears. When the **truly fitting** moment comes, she returns with the reason and the options:

- ✅ **Do it now** — fill the little hole while you're at it
- ⏰ **Later, another window** — she really won't bother you again
- 🚪 **Forget this one** — a graceful close, no shame
- 🛟 **Cover for me** — draft the extension / schedule a pickup / speak on your behalf

## Why "JellIt"?

**JellIt is the product's name.** To *jell* is to gradually take shape, become clear and organized: JellIt doesn't force you into another person, it lets each pending thing settle into form. The `J` keeps the "a P person turning a little more J" meaning, and `It` ties it to SayIt and GleanIt in the eWave product family. **J-nify is the former name**, kept only in the repository name, engineering identifiers and historical records.

**Jennifer** is the in-app agent and the brand mascot. She's a J-person assistant who truly understands P people: she doesn't force discipline on you, but translates J-type order into the "timing nudges" a P person can comfortably accept. Her name and the promise "Not urgent — but I'll keep an eye on it" stay unchanged.

## eWave product family

JellIt, SayIt, GleanIt and eWave Core belong to the eWave product family, each with its own entry point and complete main path:

- **SayIt** owns multimodal capture and records; a user's own to-dos and action commitments can be handed to JellIt automatically.
- **JellIt** owns action items, opportunity windows, nudges and result capture, and is the sole action writer and sole proactive reminder for handed-off items. Jennifer's persona, conversation and private memory stay in JellIt and do not move with a connection.
- **GleanIt** owns long-term persona / memory governance and host supply; it reads JellIt's behavior results only with authorization and never owns Jennifer's writable persona.

The action link (SayIt → JellIt → SayIt), structural link (SayIt → GleanIt) and behavior link (JellIt → GleanIt) are approved product-family designs, **not yet implemented**. All three products use CausallyID's `issuer` / `sub`; the first version requires an explicit user mapping and never merges accounts by email or `sub`.

Engineering identifiers do not change with the public brand: the `jnify` package name, database name, legacy service directory and the `PlutoKeating/Project.J-nify` repository stay as they are; OIDC scopes and client IDs use `jellit.*` / `jellit-app` / `jellit-web`.

## Engineering implementation

| Layer | Tech | Notes |
| --- | --- | --- |
| Frontend | Flutter (Dart) + flutter_appauth | Sign-in with a CausallyID account (OIDC authorization code + PKCE); three-screen UI + capture/decision loop; live at `https://jnify.plutokeating.beer` (target: `jellit`) |
| Backend | **Cloudflare Worker**: TypeScript + Hono | The only new backend; deploy = GitHub Actions `wrangler deploy` (auto on push to main) |
| Data | **Per-user Durable Object + D1 + R2** | DO SQLite holds items/windows/nudges/decisions/behavior events; D1 holds accounts, devices, due indexes and config; R2 holds attachments and exports. Legacy `jnify-data` (`data/`) is frozen read-only and kept only for the one-time config backfill |
| Account | **CausallyID** (`id.causally.xyz`) | One account for all three products: email code / passkey / GitHub, no password |
| Modeling | 15 entities in SPEC §6 | USER / ITEM_COMMITMENT / OPPORTUNITY_WINDOW / NUDGE / DECISION … |

**Runtime secrets** live only on the backend: legacy `JNIFY_DATA_URL` + `JNIFY_DATA_KEY` are used only for the one-time config backfill before retirement (CF Worker secrets) and are deleted afterward; the request path depends only on D1 / R2 / DO bindings. The app holds no server-side keys; no plaintext secrets in the repo.

**Where data lives (plainly):** items, decisions, memories and rhythm policies live in a per-user Durable Object (SQLite on Cloudflare), D1 holds only indexes and metadata, and R2 holds attachments; every request is checked against your own CausallyID account. Jennifer needs to see item content when she uses a model, and GleanIt needs to read it once you authorize it. Raw signals (calendar / weather / location / usage) are processed only on the device. Historical data on the old server stays in a frozen volume and receives no new writes.

## Quick start

**Backend (local development):**

```bash
cd backend
npm ci                                  # install deps
cp .dev.vars.example .dev.vars
npx wrangler d1 migrations apply jellit --local   # local D1
npx wrangler dev                        # run Worker locally (DO / D1 / R2 are simulated)
```

`data/` no longer participates in day-to-day development; start the legacy service only for the one-time config backfill before retirement — see [`data/LEGACY.md`](data/LEGACY.md).

**Backend (deploy):** push `main` (changing `backend/**`) → GitHub Actions auto `wrangler deploy` to prod; or manually Actions → Deploy Backend → Run workflow.

**Frontend (Flutter):**

```bash
cd frontend
cp .env.example .env                    # optional: override BACKEND_BASE_URL (prod default is built in)
flutter pub get
flutter run
# Release packages: see docs/devops/release.md (tag vX.Y.Z auto-builds APK/AAB and publishes a GitHub Release)
```

📖 Full details in [`docs/QUICK_START.md`](docs/QUICK_START.md).

## Repository structure

```
frontend/      Flutter client (sign-in + three screens + capture/decision loop)
backend/       Cloudflare Worker backend (TS + Hono; DO + D1 + R2)
data/          legacy jnify-data service (frozen read-only; see data/LEGACY.md)
docs/          Docs: SPEC / ARCHITECTURE / API / QUICK_START / HANDOVER
docs/devops/   Release guide / alert SMTP / secrets registry
.github/       GitHub Actions (CI / backend & website deploy / app release / ops / production smoke)
LICENSE        AGPL-3.0
```

## Documentation

- 📘 [`docs/SPEC.md`](docs/SPEC.md) —— full project spec (data model / architecture / interaction / acceptance)
- 🏛️ [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) —— system architecture
- 🔌 [`docs/API.md`](docs/API.md) —— REST API
- 🚀 [`docs/QUICK_START.md`](docs/QUICK_START.md) —— quick start
- 🗂️ [`docs/HANDOVER.md`](docs/HANDOVER.md) —— project handoff (implementation / deployment / ops snapshot as of 2026-08-30)
- 📐 [`docs/compose/specs/2026-08-29-jennifer-agent-complete-spec.md`](docs/compose/specs/2026-08-29-jennifer-agent-complete-spec.md) —— Jennifer agent complete implementation spec (official doc set / MCP-style context / structured memory / streaming / change cards & undo / admin surface)

> Documentation freshness: `README`, `ARCHITECTURE`, `API`, `QUICK_START`, `data/README`, and `docs/devops/*` describe the current implementation and operations. Dated files under `docs/compose/plans|specs|reports` and `DECISION_QUESTIONNAIRE` are historical records. [`docs/HANDOVER.md`](docs/HANDOVER.md) stops at 2026-08-30; data and sign-in changed on 2026-10-07 (see `ARCHITECTURE` and `DECISION_REGISTER` §7), so its Supabase parts are out of date.

## Website

Product landing site (live): [https://jnify.plutokeating.beer](https://jnify.plutokeating.beer). Target for cutover: `https://jellit.plutokeating.beer`; see [`docs/devops/cutover.md`](docs/devops/cutover.md).

- Source: `website/` (Vite + React + TypeScript + React Router + Tailwind CSS 4)
- Content: Home (marketing) / Features / Download (reads the latest release live from GitHub Release, no redirect away)
- Deploy: the website and the API are served by the same Cloudflare Worker on one domain (`[assets]` in `wrangler.toml` points at `website/dist`), released by `deploy-backend.yml`. The live host is jnify; jellit switches after DNS/Route is ready
- Local preview: `cd website && npm ci && npm run dev`
- Full deploy & custom-domain config: [`docs/devops/website-deploy.md`](docs/devops/website-deploy.md)

## CI/CD & releases

- ✅ **CI gate** (`.github/workflows/ci.yml`): on push / PR, parallel checks —— frozen data-service tests + type check, backend unit/type checks (incl. a real Worker + local fake JWKS integration path), frontend analysis + tests, and website tests + lint + build.
- 🩺 **Production smoke** (`.github/workflows/smoke-production.yml`): daily/manual public-site, backend, read-only Admin API checks, plus Android-emulator launch verification.
- 📦 **Frontend auto build & release** (`.github/workflows/release-frontend.yml`): trigger on tag `vX.Y.Z`, verify the tag matches `frontend/pubspec.yaml`'s version, build Android APK/AAB (ubuntu, **fixed release-keystore signed**), and publish a GitHub Release; iOS archive (xcarchive, macos, unsigned — needs Apple cert). ⚠️ The `+N` in `pubspec.yaml` (= Android `versionCode`) must strictly increase per release (a decrease once blocked overlay installs); see [`docs/devops/release.md`](docs/devops/release.md).
- 🚢 **Deploy** (`.github/workflows/deploy-backend.yml`): on push to main (backend/** or website/**) it builds the website, applies D1 migrations, then runs `wrangler deploy`; the live address for site and API = **`https://jnify.plutokeating.beer`** (target: `jellit`; API under `/v1/*`, `/admin`, `/health`; everything else is the website). The legacy data service is not in the deploy path.
- 🗄️ **Legacy data service**: `data/` is frozen read-only; production data and volumes are retained. Retirement order (backfill first, verify `admin_config`, then stop the service) is in [`data/LEGACY.md`](data/LEGACY.md) and [`docs/HANDOVER.md`](docs/HANDOVER.md).
- 📧 **Alert email**: Worker alerts go out over SMTP; see [`docs/devops/smtp.md`](docs/devops/smtp.md). Sign-in no longer sends email links (codes are sent by the CausallyID account service).
- 🔐 **Secrets registry**: all prod secrets live in GitHub Actions Secrets / Cloudflare Worker Secrets / the legacy server's `data/.env`; no plaintext secrets in the repo; see [`docs/devops/SECRETS_REGISTRY.md`](docs/devops/SECRETS_REGISTRY.md).

## Roadmap

- ✅ **M0 Skeleton** (**v0.1.x released**) — capture → drift → manual window → four-choice loop; accounts/settings, email deep links, 30-day sessions (v0.1.5).
- ✅ **M0.5 + M1 (v0.2.0 released, 2026-08-29)** — local execution layer (local notifications + "never again"), four signal sources (screen usage / system calendar / weather / location, processed locally), local window engine, offline queue, natural-language chat (Jennifer agent harness), admin panel (hot-reloadable multi-provider LLM + metrics dashboard + alerts), reminder rhythm policies, anonymous metrics & closure rate.
- ✅ **M2 Jennifer brain (v0.3.0 released, 2026-08-29)** — official doc set (identity/workflow/tools + skills, admin-editable with hot reload), structured memory & per-user memory doc, MCP-style local data context, streaming chat, change cards with one-click undo, admin docs/memory/playground, 15 tools incl. LLM-powered rescue drafts.
- ⏳ **M3 Gradual rollout** — seed-user recruiting and distribution later; the old closure/cost dashboards were retired with the legacy data service.

> **Status badges (H2)**: ✅ shipped · 🚧 in progress · ⏳ planned. Only shipped capabilities appear in marketing copy; planned ones live on the roadmap. See [`docs/DECISION_REGISTER.md`](docs/DECISION_REGISTER.md).

## License

This project is licensed under the [**GNU AGPL-3.0**](LICENSE). The full license text is in the root `LICENSE`.

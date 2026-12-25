# body-lab-api-nest

Independently deployed NestJS API/BFF for body-lab account-scoped logs, taxonomy, prediction snapshots, JSON export/import, and Redis-backed realtime sync.

The server is a data and sync hub. It stores events and client-generated prediction snapshots; it does not run the analytics engine.

This repo is not a root `docker-compose.yml` app service. For local/dev it can use PostgreSQL, Redis, and auth infrastructure from the workspace root infra compose, but the API itself is expected to run via local commands or its own Docker image/deployment.

## Runtime Contracts

- Auth service key: `body-lab`
- JWT audience: `service:body-lab`
- Allowed permission: any body-lab permission except `visitor`
- `visitor` or missing body-lab permission is denied
- Login flow uses hosted OIDC through `POST /session/oidc/start`, `GET /session/oidc/callback`, and `POST /session/oidc/complete`
- `BODY_LAB_OIDC_REDIRECT_URI` must exactly match the auth-api-nest OIDC client redirect URI and should point to this BFF callback, for example `http://localhost:3020/session/oidc/callback`
- Native app custom schemes such as `bodylab://auth/callback` and `bodylab-mac://auth/callback` are return URIs used after this BFF callback completes; they are not auth-api-nest redirect URIs
- Client-facing responses contain only the hosted authorize URL, login transaction id, opaque body-lab session, and callback status/error fields. They never include the OIDC client secret or service credential.
- Production URL: `https://lab.lafamila.xyz`
- Local Mac/simulator URL: `http://localhost:3020`
- Physical iPhone dev URL: `http://{LAN_IP}:3020`
- Local dev should bind `HOST=0.0.0.0` when testing from another device on the LAN
- Auth-side service setup is request-driven: submit a `body-lab` service onboarding request to OhAuth, sign in via `/login` and approve it in the superadmin console at `/` after OTP. Store the one-time confidential OIDC client secret only on the server. Use an update request for changes to an approved spec.

## Environment

Copy `.env.example` to `.env` and configure:

- `DATABASE_URL`: PostgreSQL database `body_lab`, provided by local root infra compose or deployment infrastructure
- `REDIS_URL`: shared Redis used for minimal sync notifications, provided by local root infra compose or deployment infrastructure
- `AUTH_ISSUER_URL`: independently deployed `auth-api-nest` issuer
- `AUTH_API_BASE_URL`: independently deployed `auth-api-nest` API base URL used for this BFF's OIDC authorize/token/revoke calls
- `AUTH_JWKS_URL`: optional direct JWKS URL; if omitted the API uses OIDC discovery from the issuer
- `AUTH_AUDIENCE`: defaults to `service:body-lab`
- `AUTH_SERVICE_KEY`: defaults to `body-lab`
- `AUTH_DENIED_PERMISSIONS`: comma-separated denied permission values; defaults to `visitor`
- `BODY_LAB_OIDC_CLIENT_ID`: auth-api-nest OIDC client id registered for body-lab native clients
- `BODY_LAB_OIDC_CLIENT_SECRET`: required confidential client secret stored only on this API server
- `BODY_LAB_OIDC_REDIRECT_URI`: redirect URI registered for the OIDC client; this must stay distinct from any native app custom scheme return URI
- `BODY_LAB_SESSION_COOKIE_NAME`: optional cookie name for browser-style clients
- `BODY_LAB_SESSION_MAX_AGE_SECONDS`: body-lab session lifetime
- `BODY_LAB_LOCAL_TIME_ZONE`: local date boundary used by day views and daily weight uniqueness; defaults to `Asia/Seoul`

Permission definitions, OIDC client redirect URIs/scopes, and backend credential scopes are owned by the approved auth service onboarding request. Changes require a new onboarding update request rather than manual auth admin mutation.

## Local Dev Commands

```bash
npm install
npm run db:migrate
npm run build
npm run lint
npm run test
npm run test:e2e
```

## Docker / Deploy Commands

```bash
docker build -t body-lab-api-nest .
```

### Synology production

The NAS checkout is `/volume1/www/_System/body-lab-api-nest` on `main`. The launcher is a separate workspace file, `/volume1/www/_System/.scripts/deploy-body-lab-prod.sh`. Upload it with the workspace scripts before first use. A pull in this API repo alone cannot install the launcher.

1. Provision a dedicated `body_lab` database and role on shared PostgreSQL. Grant schema creation/migration privileges and ensure pgcrypto is available. Back up the existing database before deployment. Do not run demo seeds or reset storage.
2. Restrict the NAS repo's untracked `.env` to its owner. Use Docker-network hosts in `DATABASE_URL` (e.g. `teddy-postgres:5432/body_lab`) and `REDIS_URL` (e.g. `redis://teddy-redis:6379/0`); keep a unique `REDIS_KEY_PREFIX`. Use unquoted Docker env-file values. Do not use the laptop's localhost endpoints.
3. Set `NODE_ENV=production`, `HOST=0.0.0.0`, `PORT=3020`, `PUBLIC_BASE_URL` and `PRODUCTION_BASE_URL` to `https://lab.lafamila.xyz`. Omit development LAN settings. Set `AUTH_API_BASE_URL` and `AUTH_ISSUER_URL` to `https://auth.lafamila.xyz`, and omit the development JWKS override for discovery. The authorize URL must work in the phone's browser. Confirm service `body-lab`, audience `service:body-lab`, confidential client `body-lab-api`, its production secret and exact `BODY_LAB_OIDC_REDIRECT_URI=https://lab.lafamila.xyz/session/oidc/callback` in production OhAuth.
4. Proxy HTTPS `lab.lafamila.xyz` to `127.0.0.1:3020` on the NAS. Forward paths unchanged (no added `/api` prefix). Disable response buffering for `/sync/events`, allow long-lived SSE connections, and allow at least 12 MiB request bodies for backup import.

```sh
cd /volume1/www/_System
bash .scripts/deploy-body-lab-prod.sh --dry-run
bash .scripts/deploy-body-lab-prod.sh
curl -fsS https://lab.lafamila.xyz/health
```

The Docker entrypoint applies pending migrations before startup. Restarting this API invalidates in-memory sessions; sign in again. A healthy HTTP response is not proof of OIDC or cross-device sync. Verify login and, with sync enabled on both devices, a same-account edit and refresh. Photos are not synced.

## API Surface

- `GET /health`
- `POST /session/oidc/start`
- `GET /session/oidc/callback`
- `POST /session/oidc/complete`
- `GET /session/me`
- `POST /session/logout`
- `GET /taxonomy`
- `GET /days/:date`
- `PATCH /days/:date`
- `POST /logs/weights`, `GET /logs/weights`, `PATCH /logs/weights/:id`, `DELETE /logs/weights/:id`
- `POST /logs/meals`, `GET /logs/meals`, `PATCH /logs/meals/:id`, `DELETE /logs/meals/:id`
- `POST /logs/drinks`, `GET /logs/drinks`, `PATCH /logs/drinks/:id`, `DELETE /logs/drinks/:id`
- `POST /logs/health-imports`, `GET /logs/health-imports`, `PATCH /logs/health-imports/:id`, `DELETE /logs/health-imports/:id`
- `POST /logs/manual-workouts`, `GET /logs/manual-workouts`, `PATCH /logs/manual-workouts/:id`, `DELETE /logs/manual-workouts/:id`
- `POST /logs/bathroom`, `GET /logs/bathroom`, `PATCH /logs/bathroom/:id`, `DELETE /logs/bathroom/:id`
- `POST /predictions`, `GET /predictions`, `PATCH /predictions/:id`, `DELETE /predictions/:id`
- `GET /export`
- `POST /import`
- `GET /sync/events` for server-sent events; clients pull changed records after each notification

All domain routes require a valid body-lab session. Native clients send it through `X-Body-Lab-Session`; browser-style clients can use the `body_lab_session` cookie.

### BodyLab native state and rollout

Deploy the API before enabling native sync. The normal migration runner
(`npm run db:migrate`, also invoked by the Docker entrypoint) applies
018 (account state), 019 (private meal photos) and 020 (legacy meal retirement).
**Back up PostgreSQL before deployment.** Migration 020 deletes old V1 meal presets,
bare matching category logs and imported legacy meal/favorite placeholders.
It updates affected revisions and unlinks obsolete category references on retained
logs. It preserves manual native meals including their protein values, edited
labels, unrelated categories, other logs and account data. Rolling back the image
does not restore deleted data. Avoid running old writers during this migration.
Use `node --test scripts/test-retired-meals.cjs` for an isolated regression check.

- `GET /lab/state` with the existing `X-Body-Lab-Session` returns
  `{"revision":0,"document":null}` for an untouched account.
- `PUT /lab/state` accepts exactly `{revision,document}` and returns the saved
  envelope. Send the revision from GET (0 to create); a stale revision returns
  HTTP 409. Refetch and resolve the conflict; do not silently replay stale
  state. Each committed write invalidates the existing account SSE resource
  `days`. The event contains no document or measurement.
- Document schema 1 stores the native LabDocument, including per-day records.
  Timestamps are ISO-8601, day keys are YYYY-MM-DD, optional values may be
  omitted or null. Only defined fields and summary health metrics are accepted;
  trend-only forecasts may omit intakeKcal and activityKcal independently.
  Meal, favorite and ingredient `nutrients` accept optional `sugars` in grams.
  Supply a finite nonnegative number, or omit it/use null when unknown.
  Sugars are included in total `carbs`: an explicit total below sugars is rejected.
  If sugars are known and carbs are omitted or null, the API stores carbs equal
  to sugars, including zero. PUT and v2 restore apply the same rules; old
  documents without sugars need no migration.
  A day's optional `drinks` array holds records with a document-unique UUID
  `id`, an ISO `date` on that Asia/Seoul day, `kind`, integer `ml`
  (1 to 10,000), and optional total `kcal` and `carbs` (grams). Plain
  `water` and black `coffee` allow only absent, null or zero nutrients;
  `other` allows either total independently (finite, 0 to 100,000) and an
  optional `name` of 1 to 80 Unicode code points. Send the name already trimmed;
  blank names, control characters and a case-insensitive `data:` prefix are
  rejected. Use no name (omitted or null) for water or coffee.
  This array is separate from the legacy backup collection `data.drinks`.

  A `personal-trend-v2` forecast can carry `evidence`. Only `samples`
  (nonnegative integer count of paired v2 next-day forecasts) and
  `personalized` (boolean) are required when evidence is present. Optional
  numbers include `baselineKg`, `weeklyMeanKg` (last seven days of measured
  weights), `dailyTrendKg` (robust kg/day), `adjustmentKg` (learned correction),
  `maeKg`, and `lowerKg` / `upperKg` (empirical 80% interval from absolute
  historical errors, available from seven samples). Supply both interval
  endpoints or neither; the closed interval must contain `predictedKg`.
  Each numeric evidence field, including the sample count, has a maximum
  absolute value of 1,000,000. Only the trend, adjustment and carb delta may
  be negative. `waterMl` and `coffeeMl`
  are plain drink totals; `waterHour` and `coffeeHour` are volume-weighted
  Seoul hours in [0, 24), omitted without a matching drink.
  `lateMl` includes **all** fluid consumed in the last
  four hours before bedtime. `carbDeltaG` is signed, `fastHours` is the
  actual fast before first intake, and `overnightHours` is the time from last
  caloric intake to the next measurement assuming no further intake. The API
  stores these client calculations without recomputing them.

  A `morning-09-v3` forecast requires evidence with the same `samples` and
  `personalized` fields, plus `targetAt` and a boolean `learningPaused`.
  Its issue timestamp must fall on the enclosing Seoul day. Both `targetDay`
  and the instant `targetAt` must designate the **next** calendar day at
  09:00:00 KST (00:00:00 UTC). A paused forecast cannot be complete or
  personalized. Optional counts are `trainingCount`, `routineSamples`, and
  `estimatedMeals`; optional nonnegative totals are `routineKcal`, `exerciseKcal`,
  `carbsG`, `proteinG`, `fatG`, and `sugarsG`. All use the evidence limit above.
  `otherMl` is the optional total volume of other drinks (0 to 1,000,000 mL);
  `otherHour` and `mealHour` are optional Seoul hours in [0, 24).
  These fields require no new user input.
  V1/v2 snapshots without these fields remain valid; the native document and
  backup format versions do not change.

  Send `X-Body-Lab-Features: personal-trend-v2, morning-09-v3` on state PUT.
  A stored drinks array (even empty) or evidence object requires the v2 token.
  A stored or incoming named drink (even without a weight or forecast),
  v3 forecast, or any new evidence key even on a v2
  forecast, requires **both** tokens. For incompatible writes the server
  returns **409 "Client upgrade required"**; upgrade rather than stripping
  data or retrying. GET still returns the complete document. Older headers
  remain valid on compatible documents. Explicit full v2 restore can replace
  enhanced state without this header. This is a compatibility flag, not a
  credential: session, account, exercise permissions and revision checks remain.
  Upgrade all API writers before enabling v3 clients. After storing v3 data,
  do not route writes to an older API binary: it lacks the v3 downgrade guard.

  Every permitted account can use `pushup`, `knee`, `assisted`, `pullup`,
  `squat`, `walk`, `uphill`, and `stairs`. Walking remains valid for historical
  records and HealthKit imports.
  Adding a custom catalog ID via PUT or v2 restore requires the destination
  session's admin or superadmin permission (403 otherwise). Other members can
  tune existing custom exercises; a deleted custom ID needs an admin to re-add.
  The schema excludes photo attachments, sample streams, credentials and ownership fields.
  Consent for uploading summaries is handled by the client before PUT.
  Maximum compact JSON document size: 4 MiB (UTF-8); the PUT parser permits an
  extra 64 KiB for the envelope. Configure upstream request limits accordingly.
- Full backups remain schema 1 when no Lab state exists. Schema 2 adds
  `data.labDocument` alongside all legacy collections, without any source
  account ID or revision. Explicit v2 restore replaces those collections and
  the destination document in one transaction, advancing the destination
  revision; v1 restore only replaces legacy collections. The personal and
  admin backup import routes accept up to 12 MiB. Admin prediction settings
  retain their existing independent restore operation.

### Private meal photos and live updates

Migration 019 adds photo metadata and a transactional deletion queue. Create a **private**
Cloudflare R2 bucket and give only this API an Object Read & Write key for that bucket.
Copy the six storage settings in [.env.example](.env.example) to the server env file,
selecting `STORAGE_BACKEND=r2`. Use the R2 S3 endpoint, not a public domain.
Do not enable public access or automatic bucket creation. No client AWS credentials.
With storage disabled (default), photo calls return 503; ordinary sync still works.

- After saving the meal to the authenticated account's document, list with
  `GET /lab/meals/:mealId/photos` and use PUT, GET or DELETE on
  `/lab/meals/:mealId/photos/:photoId`. Use the same session header as state sync.
  IDs are UUIDs. PUT a raw JPEG (6 MiB max, 12 per meal); repeat identical PUTs safely.
  Photos are **not** in JSON backups. Removing a meal, including by restoring another
  document, schedules deletion of its objects. Back up the DB and bucket together.
- All replicas need the same `REDIS_URL` and `REDIS_KEY_PREFIX`; isolate environments
  by prefix. Allow long-lived `/sync/events` responses, disable proxy buffering and
  caching, and allow request sizes for both photos and imports. Redis signals are
  not persistent: re-read after subscription or reconnect. Local events still work
  when Redis is unavailable. Do not mix older and newer channel naming across replicas.
- Checks: `node scripts/test-meal-photos.cjs` (disposable PostgreSQL) and
  `node scripts/test-lab-redis.cjs` (loopback Redis, separate namespace).

Isolated database regression check after building:
`node --test scripts/test-lab-postgres.cjs`. This starts a disposable
PostgreSQL cluster with a private Unix socket, applies the migrations, tests
competing writes and backup rollback, then stops and removes the cluster.
Requires local `initdb`, `pg_ctl` and pgcrypto; does not use DATABASE_URL.

## OIDC Login Flow

1. Client calls `POST /session/oidc/start` with optional `clientKind`, `clientInstanceId`, `deviceName`, and `returnUri`.
2. The response returns `authorizeUrl`, `loginTransactionId`, and `expiresAt`. The client opens `authorizeUrl`.
3. auth-api-nest handles hosted login and redirects back to this service's fixed `BODY_LAB_OIDC_REDIRECT_URI`.
4. `GET /session/oidc/callback` exchanges the authorization code server-side, creates the opaque body-lab session, and then:
   - redirects to the supplied `returnUri` with `status`, `loginTransactionId`, `errorCode`, and `error` query params when a return URI was supplied, or
   - redirects to `/admin` or renders a small completion/error page when no return URI was supplied.
5. Native clients finish by calling `POST /session/oidc/complete` with `loginTransactionId` to receive the opaque `sessionId`, `user`, and `expiresAt`.

Access denied remains service-owned UX. Native clients should treat `status=error` or `errorCode=access_denied` from the return URI, or a `401` from `POST /session/oidc/complete`, as a body-lab login denial and render their own no-access screen.

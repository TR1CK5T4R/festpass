# FestPass backend

Everything behind the browser: the REST API (`apps/api`), the background worker (`apps/worker`), the database packages (`packages/db`, `packages/mongo`), shared schemas (`packages/shared`) and the local infrastructure (`infra/`).

Back to the [project README](../../README.md) · See also the [frontend README](../web/README.md)

## Status

| Area | Where | Status |
|---|---|---|
| Express app with health check, Vitest + Supertest | `apps/api` | Done (Day 1) |
| Worker process with clean shutdown | `apps/worker` | Done (Day 1) |
| Postgres, MongoDB, Redis and S3 storage (SeaweedFS since Day 8) in Docker with healthchecks | `infra/docker-compose.yml` | Done (Day 1) |
| Database schema, CHECK constraints, seed | `packages/db` | Done (Day 2) |
| Env validation, structured errors, request IDs, readiness checks | `apps/api` | Done (Day 3) |
| Auth with rotating refresh tokens | `apps/api` | Done (Day 4) |
| Organizations and role-based access | `apps/api`, `packages/shared` | Done (Day 5) |
| Events and ticket tiers | `apps/api` | Done (Day 6) |
| Pre-signed banner uploads | `apps/api`, `packages/shared` | Done (Day 8) |
| Booking engine: Postgres correctness and idempotency | `packages/db`, `apps/api` | Done (Day 11) |
| Booking engine: Redis gate, compensation, fallback, reconciliation job | `apps/api`, `apps/worker`, `packages/db` | Done (Day 12) |
| Hold expiry (delayed job + sweeper), cancel, order state machine, Bull Board | `apps/worker`, `apps/api`, `packages/db`, `packages/shared` | Done (Day 13) |
| Rate limiting (token bucket) on login, register, booking, presign | `apps/api` | Done (Day 14) |
| Starting a Razorpay payment (test mode), order details for checkout | `apps/api` | Done (Day 15) |
| Signed, idempotent Razorpay webhooks; late payments re-reserved or refunded; refund job | `apps/api`, `packages/db`, `apps/worker` | Done (Day 16) |
| Ed25519-signed QR tickets, issue-tickets job, my tickets, QR reissue | `packages/shared`, `packages/db`, `apps/worker`, `apps/api` | Done (Day 17) |
| PDF tickets in private storage, emails (SendGrid/console) sent once, PDF download links | `apps/worker`, `packages/db`, `apps/api` | Done (Day 18) |
| Hold expiry jobs, rate limiting | `apps/worker`, `apps/api` | Planned (Days 13–14) |
| Razorpay orders and webhooks, order state machine | `apps/api`, `apps/worker` | Planned (Days 15–16) |
| Signed QR tickets, PDFs, email | `packages/shared`, `apps/worker` | Planned (Days 17–18) |
| Check-in and scan events | `apps/api`, `packages/mongo`, `packages/db`, `apps/worker` | Done (Day 19) |
| Socket.IO live updates | `apps/api`, `apps/worker`, `packages/shared` | Done (Day 21) |
| Waiting room | `apps/api`, `apps/worker`, `packages/shared` | Done (Day 22) |
| Caching and query performance | `apps/api`, `packages/db` | Done (Day 23) |
| Load tests | `apps/api`, `packages/db`, `infra/k6` | Done (Day 24) |
| Organizer analytics | `apps/api`, `packages/db`, `packages/mongo` | Done (Day 25) |
| Sponsors, booth scans and reports | `apps/api`, `apps/worker`, `packages/db`, `packages/mongo` | Done (Day 26) |
| AI copilot with typed tools | `apps/api`, `apps/worker`, `packages/shared`, `packages/mongo` | Done (Day 27) |
| Security pass, audit log, request IDs in jobs, metrics, Dockerfiles, CI | all | Done (Day 28) |

Only rows marked **Done** exist in the code. The sections below that are marked _Planned_ describe the design being built.

## Processes

| Process | Started by | Job |
|---|---|---|
| **API** (`apps/api`) | `pnpm dev`, port 4000 | Handles HTTP requests under `/api/v1` and Socket.IO connections. Kept fast: anything slow goes to a queue. |
| **Worker** (`apps/worker`) | `pnpm dev` | Runs background jobs from Redis queues (BullMQ). Today: hold expiry (`expire-order` per order and `sweep-expired-orders` every minute, Day 13), inventory reconciliation every minute (Day 12), refunds (Day 16), ticket issuing (`issue-tickets`, Day 17), ticket, expiry and refund emails with PDF tickets (Day 18) and scan event retries (`write-scan-event`, Day 19). An outage of MongoDB only delays those retries. Later: issuing tickets, building PDFs, sending email, refunds, reports. |

They are separate processes so a slow PDF or a stuck email can never slow down booking, and each can be restarted or scaled on its own. Both shut down cleanly on SIGTERM so deploys don't cut work off halfway.

## Data stores

| Store | Holds | Why this store |
|---|---|---|
| **PostgreSQL 16** | Users, orgs, events, tiers, orders, payments, tickets | The source of truth for money and capacity. It has transactions, row locks and CHECK constraints, so overselling is blocked by the database itself. |
| **MongoDB 7** | Scan events (time-series), copilot conversations | Many small append-only writes, read through aggregations for analytics. |
| **Redis 7** | Inventory gate (`inv:*`, `usr:*`, `req:*`, Day 12), job queues (BullMQ, Days 12–13), rate-limit buckets (`rl:*`, Day 14), the waiting room (`wr:*`, Day 22) | Fast, temporary state. Redis can say "no" quickly, but never has the final say on a booking, and every number in it is reset from Postgres. |
| **S3 storage** (SeaweedFS locally, R2 in production) | Event banners (public prefix), ticket PDFs (private prefix, pre-signed GETs only, Day 18) | S3-compatible object storage. The browser uploads directly with pre-signed URLs, so file bytes never pass through the API. |

Locally all four run from `infra/docker-compose.yml` on host ports 5433, 27018, 6380 and 9000, bound to 127.0.0.1.

## Folder layout (today)

```
apps/api/
  src/config/env.ts                 Zod schema for every env var; exits with a readable list if any is invalid
  src/lib/logger.ts                 pino logger (redacts Authorization, Cookie, X-Admission-Token, Set-Cookie)
  src/lib/errors.ts                 AppError + NotFound, Validation, Conflict, Forbidden, Unauthorized, RateLimited
  src/lib/rate-limit.ts             Token bucket (Lua, Redis TIME), rateLimit() middleware, byIp / byUser / byIpAndEmail keys
  src/lib/queues.ts                 `ordersQueue`, `inventoryQueue` from the shared factory, on the fail-fast client (the API only adds jobs)
  src/lib/cookies.ts                readCookie() for the refresh and admin cookies
  src/lib/redis.ts                  ioredis clients: `redis` (lazy connect, auto-reconnect) and `gateRedis` (no offline queue: fails fast for the booking gate)
  src/lib/slug.ts                   slugify() for org and event URLs
  src/lib/cursor.ts                 Opaque (startsAt, id) cursors for keyset pagination
  src/lib/cache.ts                  cached() (cache-aside with a generation key and one load per key per process), invalidatePublicEvents(), liveStock()
  src/lib/revalidate.ts             revalidateEventPages(slug): tells the web app to rebuild /e/{slug} and / (fire and forget)
  src/lib/metrics.ts                prom-client registry, the latency histogram and httpMetrics, the queue-depth gauge, metricsEndpoint() (bearer token)
  src/lib/actor.ts                  actorOf(req): the signed-in user and request ID, for audit records and jobs
  src/lib/storage.ts                S3 client (AWS SDK v3, path-style), presignPost(), headObject(), publicUrl()
  src/middleware/request-logger.ts  pino-http: one request ID per request, X-Request-Id header
  src/middleware/validate.ts        validate({ params, query, body }) with Zod; 400 with field details
  src/middleware/error-handler.ts   notFound + the single error handler (standard error shape)
  src/middleware/cors.ts            CORS for WEB_ORIGINS only, with credentials (hand-written, no library)
  src/middleware/require-auth.ts    Verifies the Bearer access token and sets req.user = { id }
  src/middleware/require-event-permission.ts  Same check as below, for routes that name an event: the org comes from the event
  src/middleware/require-org-permission.ts  Loads the caller's membership of :orgId and checks the matrix (404 / 403)
  src/modules/auth/                 routes, controller (cookie handling), service (passwords, tokens, rotation), repository
  src/modules/health/               routes, controller, service (parallel checks, 1 s timeout), repository (pings)
  src/modules/orgs/                 routes, controller, service (slugs, member rules), repository (last-owner lock)
  src/modules/events/               routes (org + public), controller, service (rules), repository (keyset list, tier row lock), status.ts (transitions)
  src/modules/orders/               routes (POST /events/:eventId/orders, GET /orders/:orderId, POST /orders/:orderId/cancel), controller (replays stored answers), service (request hash, on-sale checks, gate, compensation, expiry job, cancel), repository
  src/sockets/index.ts              attachSockets(): Redis adapter, handshake auth, rooms, emitScan()
  src/sockets/availability.ts       announceChange(), the throttle, the shared read of current numbers
  src/modules/queue/                routes (POST /events/:eventId/queue/join, GET /queue/status), controller, service (sale checks, status)
  src/modules/analytics/            routes (GET /orgs/:orgId/events/:eventId/analytics/sales, /checkins), controller, service (org check, 30 s cache), repository
  src/modules/copilot/              llm.ts (LlmClient + Anthropic adapter), tools.ts (Zod-validated, club-checked tools), agent.ts (loop, limits, system prompt), service (conversations, drafts, send), routes
  src/modules/sponsors/             organizer routes (sponsors, booths, sponsor users), GET /events/:id/booths, POST /booths/:id/scans, GET /sponsors/mine, /sponsors/:id/analytics
  src/modules/checkins/             routes (GET /events/:eventId/checkins/manifest, /summary, POST /checkins, /batch), controller, service (verify, decide, persist the scan)
  src/modules/tickets/              routes (GET /me/tickets, GET /tickets/:id, POST /tickets/:id/reissue, GET /orders/:id/tickets-pdf), service (QR signed on read, owner checks, PDF link), repository
  src/modules/webhooks/             routes (express.raw, mounted before express.json), signature (HMAC + timingSafeEqual), service (verify, record, enqueue), repository
  src/modules/payments/             gateway.ts (Razorpay SDK, the only file that calls it), service (startPayment), repository, routes (POST /orders/:orderId/pay)
  src/modules/admin/                POST /admin/session (admin cookie for ADMIN_EMAILS), Bull Board at /admin/queues behind it
                                    gate.ts (Lua reserve/release, 50 ms limit), inventory.ts (syncInventory after publish and tier changes), stats.ts (booking counters)
  src/modules/uploads/              routes, controller, service (presignBanner with the permission check, verifyBanner with HeadObject)
  src/app.ts                        Builds the Express app (no listening); readiness checks can be injected
  src/server.ts                     Connects Mongo, listens on API_PORT, attaches sockets, graceful shutdown
  scripts/storage-init.ts           Creates the bucket, public-read policy for banners, CORS for WEB_ORIGINS (idempotent)
  scripts/upload-banner.ts          The whole upload flow from the command line, as the web app will do it
  scripts/seed-analytics-demo.ts    pnpm demo:analytics: demo buyers, orders and gate scans for the seeded event
  scripts/explain-checkins.ts       pnpm perf:explain-mongo: explain() of the check-in aggregation on 100,000 scans
  scripts/loadtest-server.mjs       Starts the production build against festpass_perf and Redis database 3 (pnpm loadtest:api)
  scripts/loadtest-setup.ts         A sale for k6: event, one tier, N buyers with signed tokens -> infra/k6/.data/sale.json
  test/                             auth, orgs, events, orders (concurrency, idempotency), uploads, cors, errors, health and env tests; helpers.ts (fast users and orgs) (Supertest, no open port); global-setup.ts migrates the test DB
  vitest.config.ts                  Loads .env, forces NODE_ENV=test, silent logs, test database, one test file at a time
  tsconfig.json                     Typecheck config (src, test and scripts)
  tsconfig.build.json               Build config (src only, output to dist/, uses packages' built dist/)
  Dockerfile                        Two-stage production image: build + pnpm deploy, then node:22-alpine as the node user
apps/worker/
  src/index.ts           Zod env check, pino logger, `inventory` and `orders` queues with job schedulers (reconcile and sweep,
                         every 60 s) and one worker per queue; closes workers, queues, Prisma and Redis on SIGTERM/SIGINT
  src/env.ts             Zod env check for the worker (keys, storage, email provider and templates)
  src/processors.ts      expireOrder(), sweepExpiredOrders(), refundPayment(), issueOrderTickets(), sendTickets(), sendOrderExpired(),
                         sendRefundIssued(), writeScanEvent(), reconcile(); processJob() routing by name, with every dependency passed in (WorkerDeps)
  src/email/             provider.ts (EmailProvider interface), sendgrid.ts (dynamic templates), console.ts (log + HTML preview)
  src/pdf.ts             buildTicketsPdf() (pdfkit, one A5 page per ticket) and qrPng() (qrcode)
  src/storage.ts         TicketStorage: put() and signedDownloadUrl() on S3
  src/refunds.ts         Razorpay refunds (the worker's only Razorpay code); "already fully refunded" counts as done
  Dockerfile             Same two-stage build as the API's; no port, exits after the job in progress on SIGTERM
  test/scan-events.test.ts  write-scan-event writes the scan at its original time; malformed payloads are rejected
  test/expiry.test.ts    real BullMQ worker with a 2-second hold, double runs, job vs sweeper race, early job, sweeper
  test/emails.test.ts    PDF, send-tickets once (retry, race, failure), follow-up emails, console preview (fakes for email and storage)
packages/db/
  prisma/schema.prisma   All Postgres tables, enums, relations and indexes (snake_case via @map/@@map)
  prisma/migrations/     *_init (generated from the schema) and *_check_constraints (hand-written SQL)
  prisma.config.ts       Prisma 7 CLI config: schema path, migrations, seed command, DATABASE_URL
  src/index.ts           Exports the PrismaClient singleton (pg driver adapter) and all generated types
  src/seed.ts            Idempotent demo seed; `seed(db)` is also imported by the tests
  scripts/               perf-db.ts (the festpass_perf database, refuses any other), seed-bulk.ts (pnpm perf:seed), explain-hot.ts (pnpm perf:explain), verify-inventory.ts (pnpm loadtest:verify)
  src/emails.ts          @festpass/db/emails: claimEmail() (email_log row + 5-minute lease), markEmailSent(), releaseEmailClaim(), findOrderForEmail()
  src/tickets.ts         @festpass/db/tickets: issueTickets() (lock, PAID only, one per unit, ON CONFLICT (order_id, seq), PAID -> TICKETED), bumpQrVersion(),
                         findTicketForGate(), checkInTicket() (the guarded UPDATE that decides entry)
  src/payments.ts        @festpass/db/payments: recordCapturedPayment() (insert once, lock, transition, re-reserve or refund_pending),
                         markPaymentRefunded(), findPayment(), findPendingRefunds()
  src/order-state.ts     @festpass/db/order-state: ORDER_TRANSITIONS, canTransition(), guarded transition()
  src/audit.ts           @festpass/db/audit: recordAudit(tx, actor, entry), the AuditAction list
  src/sponsors.ts        @festpass/db/sponsors: findSponsorForReport(), claim/mark/release in sponsor_report_log (5-minute lease)
  src/analytics.ts       @festpass/db/analytics: tierSales(), salesByDay() (date_trunc in India time, generate_series)
  src/inventory.ts       @festpass/db/inventory: reconcileInventory(store) sets inv:{tierId} from Postgres and reports drift
  src/booking.ts         @festpass/db/booking: reserveTickets() (the raw-SQL booking transaction), findStoredAnswer(),
                         releaseHold() (guarded transition + sold_count back), findOverdueHolds()
  src/testing.ts         @festpass/db/testing: migrateTestDatabase(), truncateAll() (only on *_test databases)
  src/generated/         Generated Prisma client (git-ignored, rebuilt by `prisma generate` on install)
  test/                  global-setup.ts (migrates the test DB), constraints.test.ts, seed.test.ts, booking.test.ts
packages/shared/
  src/index.ts           paginationQuerySchema, idParamsSchema, ApiErrorBody type
  src/auth.ts            registerSchema, loginSchema, PublicUser and AuthResponse types
  src/orgs.ts            createOrgSchema, member schemas, org/member params, OrgSummary and OrgMemberView
  src/permissions.ts     ORG_ROLES, ORG_ACTIONS, the PERMISSIONS matrix and can(role, action)
  src/pagination.ts      paginationQuerySchema and the Page<T> response type
  src/events.ts          event and tier schemas, eventWindowIssues/tierWindowIssues, public list query, EventView, EventSummary, TierView
  src/money.ts           rupeesToPaise (string parsing, never float maths), paiseToRupees, formatPaise
  src/redis-keys.ts      redisKeys.inventory / userHeld (shared by API and worker)
  src/queues.ts          QUEUES and JOBS names, job payload schemas (the worker validates them)
  src/realtime.ts        joinEventSchema and the Socket.IO event and payload types
  src/checkins.ts        checkinSchema, batchCheckinSchema, SCAN_RESULTS and the check-in response types
  src/server.ts          @festpass/shared/server (Node only): createQueue() with retry/backoff defaults, releaseRedisStock(),
                         loadTicketPrivateKey(), encodeTicket() / createTicketSigner() (Node crypto Ed25519)
  src/qr.ts              QR format FP1.<payload>.<signature>, verifyTicket() (@noble/ed25519, Node and browser), base64url helpers
  src/orders.ts          createOrderSchema, idempotencyHeadersSchema, OrderView, soldOut() / perUserLimit() refusals
  src/uploads.ts         BANNER_CONTENT_TYPES, BANNER_MAX_BYTES (2 MB), presignUploadSchema, PresignedUpload
  test/money.test.ts     rupee/paise edge cases (₹99.99, ₹0.29, 3 decimals rejected) and a round trip up to ₹1,000
packages/mongo/
  src/index.ts           connectMongo() (also creates the time-series collection), pingMongo(), disconnectMongo()
  src/scan-event.ts      ScanEvent model on a time-series collection, the { meta.eventId, ts } index, recordScanEvent()
  src/sponsor-analytics.ts sponsorPipeline() ($match gate + this sponsor's booths, $facet: attendance, visitors, booths, heatmap, folded breakdowns) and sponsorAnalytics()
  src/analytics.ts       checkinPipeline() ($match, $facet, $dateTrunc, $sortArray) and checkinAnalytics()
```

**How packages are imported:** each package's `exports` has a `development` condition pointing at `src/index.ts`. The API's dev server (`tsx --conditions=development`), Vitest and TypeScript (`customConditions` in `tsconfig.base.json`) all use it, so a change in `packages/db` is picked up without a build step. `pnpm build` and `node dist/server.js` ignore it and use each package's compiled `dist/`.

### Postgres schema (`packages/db`)

- **Prisma 7** with the `prisma-client` generator and `@prisma/adapter-pg`. Prisma 7 no longer ships a Rust query engine; it talks to Postgres through the standard `pg` driver, which is why the adapter is a dependency.
- **IDs** default to `gen_random_uuid()` in Postgres itself, so rows inserted by raw SQL (the booking path) get IDs the same way as rows created through Prisma.
- **CHECK constraints** (`*_check_constraints/migration.sql`): `ticket_tiers.sold_count` between 0 and `capacity`, `capacity > 0`, `price_paise >= 0`, `per_user_limit` 1–10, `events.ends_at > starts_at`, plus `orders.amount_paise >= 0` and `order_items.qty > 0`. Prisma can't express CHECKs, so they live in SQL and Prisma's drift check simply ignores them.
- **Unique keys that make retries safe:** `payments.razorpay_payment_id`, `orders.razorpay_order_id`, `tickets(order_id, seq)`, `tickets.code`.
- **Delete rules:** children that mean nothing alone cascade (tiers with their event, order items with their order, memberships). Orders, payments and tickets never cascade, so deleting an event or tier that has sales fails instead of silently erasing money records.
- **Seed** (`src/seed.ts`): every write is an `upsert`, so a second run inserts nothing. Updates are empty, so live counters like `sold_count` are never reset; the one exception is that seed users get their demo password (`festpass-dev`, bcrypt cost 12) back.

### Request pipeline (`apps/api/src/app.ts`)

0. **`helmet`** sets the security headers on every response, errors included. The API's content policy is `default-src 'none'; frame-ancestors 'none'` (JSON never loads anything). `/admin/queues` (Bull Board) gets helmet's default policy instead.
1. **`requestLogger`** (pino-http) gives the request an ID: the incoming `X-Request-Id` if it is 1–64 characters of `[A-Za-z0-9_-]`, otherwise a new UUID. The ID goes into `req.id`, every log line (`req.log`) and the `X-Request-Id` response header. Responses are logged at `warn` for 4xx and `error` for 5xx.
   **`GET /metrics`** comes next (before the latency histogram, so scrapes don't count themselves), then **`httpMetrics`**, which times every request. The `route` label is the pattern each router was mounted at (`mount()` stores it in `res.locals.mountPath`) plus the matched route's own path, or `unmatched`.
2. **`cors(env.WEB_ORIGINS)`**: if the request's `Origin` is on the allow-list it is echoed back with `Access-Control-Allow-Credentials: true` (credentials never work with `*`), preflights get a `204` allowing `Content-Type`, `Authorization`, `X-Request-Id` and `Idempotency-Key`, `Idempotent-Replayed`, `Retry-After` and `RateLimit-*` are exposed to the web app, and every response has `Vary: Origin`. Other origins get no CORS headers, so browsers won't let their pages read the response.
3. **`/api/v1/webhooks`** is mounted next, before any body parser, because its signature check needs the raw bytes (Day 16).
   **`express.json({ limit: '256kb' })`** then parses bodies: the largest real one is a 200-scan offline batch (about 220 KB). Bigger is `413`.
   Hot endpoints then run **`rateLimit()`** (Day 14) before validation: a token bucket per IP + email (login), IP (register) or user (booking, presign). Over the limit: `429 RATE_LIMITED` with `Retry-After`; `RateLimit-*` headers on every answer; if Redis is down the request passes (fail open).
4. **Feature routers** under `/api/v1`. Each feature is `modules/<feature>/{routes,controller,service,repository}.ts`: controllers handle HTTP only, services hold business rules, and repositories are the only code that touches a data store. `validate({ params, query, body })` runs before a controller, reports every invalid field at once and replaces the raw values with the parsed ones.
5. **`notFound`** turns anything unmatched into a `NotFoundError`.
6. **`errorHandler`** is the only place that writes error responses. `AppError` subclasses keep their status, code and details; body-parser errors become `INVALID_JSON` or `BAD_REQUEST`; anything else is logged with its stack and returned as a generic `INTERNAL_ERROR` 500 (message and stack only when `NODE_ENV=development`). Express 5 forwards rejected promises from async handlers here, so handlers need no try/catch.

### Authentication (`src/modules/auth/`)

- **Register:** the email is trimmed and lowercased by `registerSchema`, the password is hashed with bcrypt (cost 12), and a unique-violation from Postgres becomes `409 EMAIL_TAKEN`, so two simultaneous sign-ups with one email can't both succeed. Registering also logs the user in.
- **Login:** looks the user up by email and always runs `bcrypt.compare`, against a dummy hash when the email is unknown, then returns the same `401 INVALID_CREDENTIALS` either way. The password hash is only ever selected by `findUserForLogin`; every other query uses a column list without it, and `toPublicUser` copies fields one by one.
- **Sessions:** a login creates a refresh token with a new `family_id`. The browser gets 256 random bits (base64url) in the `fp_refresh` cookie (`httpOnly`, `SameSite=Lax`, `Path=/api/v1/auth`, `Secure` in production, expires with the token); Postgres stores only its SHA-256.
- **Refresh:** finds the token by hash. Unknown or expired: `401 INVALID_REFRESH_TOKEN`. Already revoked: reuse, so every token in the family is revoked, a warning is logged (user and family IDs only) and `401 REFRESH_TOKEN_REUSED` is returned. Otherwise one transaction runs `UPDATE refresh_tokens SET revoked_at = now() WHERE id = $old AND revoked_at IS NULL` and inserts the replacement in the same family; if the update matched no row, a parallel refresh already used the token and that counts as reuse too. A rejected refresh also clears the cookie.
- **Access tokens:** HS256 JWTs with `sub = userId`, lifetime `ACCESS_TOKEN_TTL_SECONDS` (15 min). `requireAuth` accepts only `Authorization: Bearer`, verifies with `algorithms: ['HS256']` and sets `req.user = { id }`; anything about the user is loaded fresh from the database.
- **Logout:** revokes the presented token's family and clears the cookie; always 204, even with no cookie.
- **Never logged:** pino redacts `Authorization`, `Cookie` and `Set-Cookie`, and request bodies (passwords) are not logged.

### Organizations and permissions (`src/modules/orgs/`)

- **Matrix as data:** `PERMISSIONS` in `packages/shared/src/permissions.ts` maps each role to its allowed actions; `can(role, action)` is a lookup. Adding an action or changing a role is a one-line data change, and the web app imports the same table to decide which buttons to show.
- **Enforcement:** org routes run `validate({ params })` (orgId must be a UUID), then `requireOrgPermission(action)`, then body validation, so a non-member learns nothing from validation errors. The middleware loads the `(org_id, user_id)` membership row: none is `404 Organization not found` (the same response as an org that doesn't exist), a role without the action is `403`, otherwise `req.membership = { orgId, role }`.
- **Create:** the org and its OWNER membership are one nested Prisma create, so there is never an org without an owner. The slug is derived from the name when not given; a duplicate is `409 SLUG_TAKEN`.
- **Members:** added by email (the user must already have an account; `404` otherwise, `409 ALREADY_MEMBER` via the primary key). Role changes and removals go through `changeMembership()`, which in one transaction runs `SELECT ... FROM org_members WHERE org_id = $1 AND role = 'OWNER' FOR UPDATE`, then refuses (`409 LAST_OWNER`) if the target is the only OWNER. The lock makes concurrent demotions take turns, so the second one sees the first's result.
- **Not yet:** a member can't leave an org on their own (only an OWNER can remove them), and `/orgs/mine` is not paginated.

### Events and ticket tiers (`src/modules/events/`)

- **Routes:** organizer routes are mounted at `/api/v1/orgs/:orgId/events` (`mergeParams`) and use the permission matrix: `event:create` to create, `event:update` for edits and tiers, `event:publish` to publish or close, `org:read` to view. Every lookup is `WHERE id = $eventId AND org_id = $orgId`, so an org can never touch another org's event by ID. Public routes are at `/api/v1/events` and need no login.
- **Slugs:** `slugify(title)`; if the insert hits the unique index, retry up to 5 times with a random 4-hex suffix (`tech-fest-3f9a`). The database decides, so two simultaneous "Tech Fest" events can't get the same slug. Slugs never change after creation.
- **Dates:** the shared schemas check `endsAt > startsAt`, `saleEndsAt > saleStartsAt` and `saleEndsAt ≤ endsAt`; a tier's own window must sit inside the event's. On a partial update the service merges with the stored event and re-runs the same checks, including every existing tier's window.
- **Status:** `status.ts` lists the allowed transitions (DRAFT → PUBLISHED → CLOSED). Publishing also needs at least one tier and `startsAt` in the future. The change itself is `UPDATE ... WHERE id = $1 AND status = $from`, so two parallel publishes can't both succeed.
- **Tier lock after sales:** `updateTierLocked()` runs `SELECT ... FROM ticket_tiers WHERE id = $1 FOR UPDATE`, then checks the rules against the locked row: once `sold_count > 0` the price can't change and capacity can only grow. The booking engine's `UPDATE ... sold_count` takes the same row lock, so no sale can slip in between the check and the update. Deleting uses `DELETE ... WHERE sold_count = 0`. The Day 2 CHECK (`sold_count <= capacity`) stays as the last line of defence.
- **Keyset pagination:** `listEvents()` orders by `(starts_at, id)` and continues with `starts_at > c.starts_at OR (starts_at = c.starts_at AND id > c.id)`, fetching `limit + 1` rows to know whether there's another page. The cursor is that pair, base64url-encoded. Served by the `events(status, starts_at, id)` index.
- **Organizer list and queue settings:** `GET /orgs/:orgId/events` items carry `capacity` and `soldCount` summed over the event's tiers (read with the page, no extra query). Events carry `queueMode` and `admitRatePerSec` (1–1000, default off at 50/s from the database); the create schema leaves them optional and the update schema has no defaults, so a partial update never resets them.
- **Public page revalidation** (`src/lib/revalidate.ts`): after an event that isn't a draft is edited, published, closed, or has a tier added, changed or removed, the service calls `revalidateEventPages(slug)`, which POSTs `{ slug }` to `WEB_REVALIDATE_URL` with `Authorization: Bearer REVALIDATE_SECRET`. It runs after the database work (never inside a transaction), isn't awaited, times out after 3 s and only logs a warning on failure: the organizer's request has already succeeded, and the page refreshes within 60 s anyway. Banner changes go through the event PATCH, so they're covered.
- **Public view:** `GET /events` shows `PUBLISHED` events whose `ends_at` is still in the future; `GET /events/:slug` also shows `CLOSED` ones, never drafts. Each tier carries `available = capacity - sold_count`, which is only a hint; booking (Day 11) rechecks in Postgres.

### Caching public reads (`src/lib/cache.ts`)

- **Cache-aside:** `getPublicEvent()` and `listPublicEvents()` in `modules/events/service.ts` call `cached(key, load)`. A Lua script reads the generation (`cache:events:gen`) and the key `<key>:<generation>` in one round trip; on a miss the load runs, and its JSON is stored for 30 s under the generation read *before* loading. The fail-fast client with a 50 ms limit is used, and if Redis doesn't answer the request reads Postgres.
- **Invalidation:** `refreshPublicPages()` (after an edit, publish, close or tier change commits) bumps the generation, then asks the web app to revalidate, so its rebuild gets fresh data. Bumping instead of deleting means a load that read the old row just before the edit is stored under a generation nobody reads any more.
- **Stampede:** concurrent misses for the same key in one process share one load (`loading` map), so a popular key expiring costs one query per instance.
- **Availability:** event pages overlay each tier's `available` (and `soldCount`) from `inv:{tierId}` on every request, hit or miss, keeping the Postgres number where Redis has none. List totals can be up to 30 s old.
- **HTTP:** `compression()` in `app.ts`; `Cache-Control: public, max-age=5, stale-while-revalidate=25` on the two public reads (only when found); Express's ETags give `304`s.

### Analytics (`src/modules/analytics/`, `packages/db/src/analytics.ts`, `packages/mongo/src/analytics.ts`)

- **Route:** `requireAuth`, then the `eventParamsSchema` params, then `requireOrgPermission('analytics:read')`. The service then checks that the event belongs to the org (`404` otherwise) and wraps each answer in `cached()` for 30 s.
- **Sales:** `tierSales()` sums order items per tier with `FILTER (WHERE status ...)`: paid is `PAID`/`TICKETED`, held is `PENDING`, and revenue is quantity times the price paid. `salesByDay()` groups paid orders by `date_trunc('day', created_at AT TIME ZONE 'Asia/Kolkata')` and fills quiet days with `generate_series`. Revenue comes back as `bigint` and is turned into a number. Both take the client as an argument, so `pnpm perf:explain` measures the same SQL.
- **Check-ins:** `checkinPipeline()` does the gate scans' `$match`, then `$facet` (`$dateTrunc` timeline, results, top-10 college and branch, year, tier, entered count), then `$project` with `$sortArray` for the peak. `checkinAnalytics()` runs it and turns dates into ISO strings. The `{ 'meta.eventId': 1, ts: 1 }` index is declared on the schema and built by `ScanEvent.init()`.

### Copilot (`src/modules/copilot/`)

- **Route** (`/orgs/:orgId/copilot`): `requireAuth`, the org params, then `requireOrgPermission('analytics:read')`. `POST /messages` adds `rateLimit({ name: 'copilot' })` and validates `{ text, conversationId? }`. `createApp({ llm })` takes the model as a dependency: the default is `anthropicLlm()` when `ANTHROPIC_API_KEY` is set, otherwise `null`, which answers `503`. Tests pass a scripted fake.
- **Loop** (`runAgent()`):
  1. Adds the question, with today's date in India time as a separate text block so the system prompt stays the same on every request (cacheable).
  2. Calls the model and appends its whole response, thinking blocks included, unchanged.
  3. On `tool_use`, runs every call of that turn in parallel and returns all results in one user message (errors with `is_error`).
  4. Stops on `end_turn`, `refusal`, the iteration cap, the token budget (checked before each call) or the `AbortSignal.timeout`.
- **Executor** (`executeTool()`): unknown tool, then strict Zod parse, then `eventBelongsToOrg(orgId, eventId)` for any eventId, then the runner. Runners call `analytics.sales/checkins`, `events.listOrgEvents/getEvent`, `sponsors.listSponsors` plus `sponsorAnalytics()`, and `findAnnouncementRecipients()`. It never throws: failures become `{ ok: false, error }`.
- **Adapter** (`anthropicLlm()`): `client.messages.create` with `max_tokens: 16000`, `output_config: { effort: 'low' }` and the abort signal; 2 SDK retries. No sampling parameters, which Claude Haiku 5.5 refuses.
- **Storage:** `CopilotConversation` (`packages/mongo`), indexed `{ orgId, userId, updatedAt }`. Every read and write is filtered by both org and user.
- **Send:** `sendDraft()` needs `event:update`, then does a guarded `updateOne` on `drafts.$` from `draft` to `sent`, then `emailsQueue.add('send-announcement', ..., { jobId: 'announcement-{draftId}' })`. If queuing fails, the draft goes back to `draft` and the API answers `503`. The worker's `sendAnnouncement()` claims `email_log` with `(orderId, 'announcement:{draftId}')` for each recipient from `findAnnouncementRecipients()`.

### Sponsors (### Sponsors (`src/modules/sponsors/`, `packages/mongo/src/sponsor-analytics.ts`, worker `sendSponsorReport`)

- **Organizer routes:** `requireOrgPermission('event:update')`. Every call also checks that the event is in the org and the sponsor is in the event (`404` otherwise). Duplicate names hit unique indexes and come back as `409`.
- **Booth scans:** the booth is loaded with its event's org and status, and membership must have `checkin:scan` (no member: `404`; wrong role: `403`; event not `PUBLISHED`: `409`). Then the scan:
  1. Returns the remembered answer for a seen `clientScanId` (Redis, 1 hour).
  2. Verifies the QR, then checks the ticket's event and `qr_version`, then requires `checked_in_at` (`NOT_CHECKED_IN`).
  3. Writes the `BOOTH` scan event with `persistScan()`, awaited, which queues a retry if MongoDB fails. Refusals are recorded too. Postgres is never written.
- **Portal:** `findSponsorForMember()` only returns the sponsor if the user is in `sponsor_members`. `sponsorAnalytics()` takes the booth IDs from that row and is cached 30 s.
- **Report:** `closeEvent()` calls `queueSponsorReports()` after the commit, adding one job per sponsor on the `reports` queue with `jobId = sponsor-report-{sponsorId}` (1 s limit; logged if Redis is down). The worker's `sendSponsorReport()`:
  1. Skips unless the event is `CLOSED`.
  2. Claims each sponsor user in `sponsor_report_log`.
  3. Builds the numbers and the PDF once.
  4. Sends to each claimed user, marking each as sent.
  5. On a failure, releases the unsent claims and throws, so BullMQ retries.

  `EmailMessage.attachments` carries the PDF to SendGrid (`disposition: attachment`) or to the console preview folder.

### Load tests (### Load tests (`infra/k6/`, `scripts/loadtest-*`, `packages/db/scripts/verify-inventory.ts`)

- **Target:** `loadtest-server.mjs` sets `NODE_ENV=production`, points `DATABASE_URL` at `festpass_perf` and `REDIS_URL` at database 3, sends revalidation to a closed port, and imports `dist/server.js`. `BOOKING_GATE=off` from the shell turns the gate off (`orders/gate.ts` then reports `skipped` without calling Redis).
- **Setup:** `loadtest-setup.ts` inserts a club and its owner, creates, prices and publishes the event through the API (so publishing loads the gate's stock as in production), inserts the buyers with `createManyAndReturn` and signs a 2-hour token for each with `JWT_ACCESS_SECRET`.
- **k6** (`grafana/k6:2.3.0` in Docker, reaching the API at `host.docker.internal`): `flash-sale.js` uses a ramping arrival rate with one buyer per attempt (`exec.scenario.iterationInTest`), `http.expectedStatuses(201, 409, 429)` and thresholds that fail the run on any other status; `browse.js` a constant arrival rate. `report.js` prints the summary; the full JSON goes to `infra/k6/.data/`.
- **Verify:** `findInventoryProblems()` (`packages/db/src/inventory.ts`) groups order items by tier and returns any tier where `sold_count` differs from the quantities in `PENDING`/`PAID`/`TICKETED` orders, or those exceed capacity. `verify-inventory.ts` runs it over every tier, compares the sale's `sold_count` with its orders and with k6's count of `201`s, and exits 1 on any difference.

### Query performance (`packages/db/scripts/`)

`seed-bulk.ts` (`pnpm perf:seed`) creates and migrates `festpass_perf` and fills it with set-based SQL; `perf-db.ts` refuses any other database. `explain-hot.ts` (`pnpm perf:explain`) captures Prisma's SQL from its query log and runs `EXPLAIN (ANALYZE, BUFFERS)` on each hot query. The `hot_query_indexes` migration adds `tickets.event_id` (filled from each ticket's order, then `NOT NULL`), the `(order_id, event_id)` foreign key with its `orders(id, event_id)` unique key, `tickets(event_id, checked_in_at)`, and replaces `orders(status, expires_at)` with a partial index on pending orders (Prisma's `partialIndexes` preview feature, so the schema still describes every index). `issueTickets()` now writes `event_id`, and `listTicketsForGate()` and `countCheckins()` filter on it. Results are in the [project README](../../README.md#performance).

### Banner uploads (`src/modules/uploads/`, `src/lib/storage.ts`)

- **Presign:** `POST /uploads/presign { eventId, contentType }`. The body names the event, so the org comes from the event row (`findEventOrg`) and the service checks the membership itself: no membership or no such event is `404 Event not found` (like `requireOrgPermission`), a role without `event:update` is `403`. The key is chosen by the server, `orgs/{orgId}/events/{eventId}/banner/{uuid}.{ext}`, and `createPresignedPost` signs a policy containing that key, `content-length-range 1..2097152` and `Content-Type` equal to the requested type, valid for 5 minutes. Signing is local (HMAC with the secret key), with no call to storage.
- **Upload:** the browser POSTs a multipart form (policy fields first, file last) straight to storage, which rejects a bigger file (`400 EntityTooLarge`) or another content type (`403 AccessDenied`). The API never sees the bytes.
- **Confirm:** `PATCH /orgs/:orgId/events/:eventId { bannerKey }`. `verifyBanner()` first matches the key against `^orgs/{orgId}/events/{eventId}/banner/{uuid}.(jpg|png|webp)$` (without a storage call), then runs `HeadObject`: missing object (404 from storage), a type outside JPEG/PNG/WebP, or a size over 2 MB is a `400` on the `bannerKey` field. This runs before the database update, outside any transaction. `bannerKey: null` removes the banner.
- **Serving:** every event response (organizer, public list, public detail) has `bannerUrl = S3_PUBLIC_URL + '/' + bannerKey`. `pnpm storage:init` sets a bucket policy that allows anonymous `s3:GetObject` only on `orgs/*/events/*/banner/*`; everything else in the bucket needs signed requests. Ticket PDFs (Day 18) will live under a different prefix and be shared only as short-lived pre-signed GETs, because they carry a name and an entry QR.
- **CORS on storage:** the browser talks to storage directly, so `storage:init` also sets bucket CORS for `WEB_ORIGINS` (POST, GET). The API's own CORS doesn't apply there.
- **Not yet:** replaced banners are not deleted from storage, and the content type is the uploader's declaration (not sniffed from the bytes).

### Audit log (`packages/db/src/audit.ts`)

- `recordAudit(tx, actor, entry)` inserts one `audit_log` row with the transaction the caller is already in:
  - `addMember` and `changeMembership` (`modules/orgs/repository.ts`).
  - `transitionStatus` for publish and close (`modules/events/repository.ts`, now a transaction: the guarded update, then the record only if it matched).
  - `markPaymentRefunded` (`packages/db/src/payments.ts`; the actor is the system, and the org and amount come from the same `UPDATE ... RETURNING`).
- The copilot's `sendDraft` writes its record after queuing the email, because the draft lives in MongoDB.
- Controllers pass `actorOf(req)` (`{ userId, requestId }`). The migration's trigger makes the table append-only, and it has no foreign keys on purpose.

### Metrics (`src/lib/metrics.ts`, `src/modules/orders/stats.ts`)

- The registry is the module's own, not prom-client's global one, so test files that build several apps never register a metric twice.
- `collectDefaultMetrics` adds process and Node metrics.
- `festpass_booking_outcomes_total{outcome}` and `festpass_booking_gate_total{event}` replace the old in-process counters; `bookingCounts()` reads them as numbers for tests.
- The queue gauge's `collect()` calls `getJobCounts` on every queue in `lib/queues.ts`, within 1 s. If Redis doesn't answer in time, that scrape skips the gauge.

### Health and shutdown

- **Liveness** (`/health/live`) answers whenever the process can serve HTTP, and checks nothing else, so a database outage never makes the platform restart a healthy API process.
- **Readiness** (`/health/ready`) runs `SELECT 1` on Postgres, `PING` on Redis and an admin `ping` on Mongo in parallel, each with a 1 s timeout. Any failure returns 503 so the load balancer stops sending traffic; the reasons go to the logs, not to the client.
- **Startup:** env is validated first, then Mongo is connected (fail fast if it can't be). Prisma and ioredis connect on first use and reconnect by themselves.
- **Shutdown** on SIGTERM/SIGINT: `server.close()` stops new connections and waits for in-flight requests, then Prisma, Redis and Mongo are closed, then the process exits 0. If that takes more than 10 s it exits 1.

## Core flows

### Booking a ticket

Done (Days 11–12): steps 1–5. Planned: hold expiry (Day 13).

`POST /events/:eventId/orders` → `orders/service.ts` → `@festpass/db/booking`:

1. **Idempotency first.** The body is hashed (SHA-256 of the event and the items sorted by tier). If `idempotency_keys` already has this user's key, the stored answer is returned (`Idempotent-Replayed: true`), even if the sale has closed since; a different hash is `422 IDEMPOTENCY_KEY_REUSED`.
2. **Pre-checks, no locks:** the event exists and isn't a draft (else 404), isn't closed (`409 EVENT_CLOSED`), every tier belongs to it (400 on `items.N.tierId`), and every tier's sale window (its own, or the event's) is open (`SALE_NOT_STARTED`, `SALE_ENDED`).
3. **Redis gate** (`gate.ts`, Day 12): one Lua script, run atomically by Redis, checks every item's `inv:{tierId}` stock and `usr:{eventId}:{userId}:{tierId}` held count against the tier limit, then takes all or nothing and leaves a 60 s `req:{userId}:{key}` marker. Results: `OK` (continue), `SOLD_OUT` / `LIMIT` (409 straight away, same error shape as Postgres, counted as `rejectedAtGate`, not stored under the key), `DUPLICATE` (a copy of a request in flight: skip the gate), `MISS` (no key yet: skip the gate, refill the key after the booking). A Redis error or no answer within 50 ms also skips the gate with a warning; Postgres then decides alone.
4. **One transaction** (`reserveTickets`, READ COMMITTED, raw SQL):
   1. `pg_advisory_xact_lock(hashtextextended(userId || ':' || eventId, 0))`: one user's requests for one event take turns until COMMIT/ROLLBACK, which releases the lock. Without it, one user's 20 parallel requests got 11 tickets against a limit of 2 in testing.
   2. Re-read the idempotency key: a duplicate that waited on the lock returns the first request's answer.
   3. Per-user limit: the user's quantities in `PENDING`, `PAID` and `TICKETED` orders per tier, plus this request, must be within `per_user_limit` (else `409 PER_USER_LIMIT`). The same read returns each tier's price and tickets left; a tier already sold out is refused here (`409 SOLD_OUT`) before anything is written.
   4. `SAVEPOINT reserve`, then `INSERT` the `PENDING` order (`expires_at = now() + HOLD_MINUTES`), its items (with `unit_price_paise`) and the `201` answer into `idempotency_keys`, so the order and its stored answer commit or fail together.
   5. Last, for each item **sorted by tier ID** (one lock order for everyone, so no deadlocks):
      ```sql
      UPDATE ticket_tiers SET sold_count = sold_count + $qty, updated_at = now()
      WHERE id = $tierId AND sold_count + $qty <= capacity AND price_paise = $priceReadInStep3;
      ```
      No row: `ROLLBACK TO SAVEPOINT reserve` undoes the order and the tiers already taken. If the price is unchanged it was sold out (`409 SOLD_OUT` stored); if an organizer changed the price in between, steps 4–5 run again with the new price (up to 3 attempts). Taking the tickets last holds each tier's row lock only for the `UPDATE` and the `COMMIT` (Day 24: measured under load, see the project README).
5. **Compensation:** if the gate took stock but the transaction didn't book (refused, a replay, `key-reused` or an exception), the `release` script gives it back (`INCRBY` only on an existing `inv:` key, `DECRBY` the user's count). If that fails, Redis is left too low until reconciliation.
6. If two requests use the same key for different events at once (different advisory locks), the unique `(user_id, key)` index makes the second one's INSERT fail; its whole transaction rolls back and it answers `422`.
7. **Reconciliation:** `reconcileInventory()` sets `inv:*` from `capacity - sold_count` for published events whose sale hasn't ended: after publishing and tier changes (one event, 1 s limit) and every minute in the worker (all events). Drift is logged.
8. **Expiry** (Day 13): after the commit the API adds an `expire-order` job with `jobId = orderId` and `delay = expiresAt - now` (500 ms limit; if Redis is down, the sweeper handles it). The worker's `releaseHold(orderId, 'EXPIRED')` does nothing before `expires_at`, runs the guarded `PENDING → EXPIRED`, and only if that hit a row returns `sold_count` per item (tier-ID order) in the same transaction; then it gives Redis the stock and the user's count back. A sweeper every minute releases overdue `PENDING` orders the same way. `POST /orders/:id/cancel` uses `releaseHold(orderId, 'CANCELLED')`.

No network call happens inside the transaction. `maxWait`/`timeout` are 10 s because in a flash sale many short transactions queue for the same tier row and for pool connections.

### Paying

Done (Days 15–16): starting a payment, and the webhook with what follows it.

- `POST /orders/:id/pay` (`modules/payments/`): owner only (others get 404), `PENDING` and before `expires_at` (`HOLD_EXPIRED` even if the sweeper hasn't run), not free. If `razorpay_order_id` is set, it is returned; otherwise `paymentGateway.createOrder()` (the only code that talks to Razorpay) creates one for `amount_paise` with `receipt` and `notes.orderId` = our order ID, **outside any database transaction** with a 10 s limit, and `attachProviderOrder()` stores it with `UPDATE ... WHERE razorpay_order_id IS NULL AND status = 'PENDING'` so parallel calls keep one. Razorpay errors are logged and answered `502 PAYMENT_PROVIDER_ERROR`; nothing is stored. The response has the public key ID, Razorpay order ID, amount and prefill for Checkout.
- `GET /orders/:id` returns the owner's order and event; the checkout page polls it after payment.
- The browser's "payment succeeded" callback only updates the screen. The order becomes `PAID` only when Razorpay's webhook arrives and its HMAC signature checks out against the raw request body.
- `POST /webhooks/razorpay` (`modules/webhooks/`) is mounted before `express.json()` with `express.raw`, so `isValidSignature()` checks `HMAC-SHA256(raw body, RAZORPAY_WEBHOOK_SECRET)` against `X-Razorpay-Signature` with `timingSafeEqual` before anything is parsed (`400 INVALID_SIGNATURE` otherwise; `503` without a secret). The order is found by the stored Razorpay order ID or our ID in the payment's notes; unknown orders and other events get `200` so Razorpay stops retrying.
- Webhooks can be delivered more than once, so `recordCapturedPayment()` inserts with `ON CONFLICT (razorpay_payment_id) DO NOTHING RETURNING id`; only a new row continues, in the same transaction: `SELECT ... FOR UPDATE` on the order, then `PENDING → PAID`, or for `EXPIRED` a re-reserve with the booking's conditional `UPDATE` under a savepoint (`EXPIRED → PAID`, or the payment marked `refund_pending`). Cancelled orders and second payments for paid orders are marked `refund_pending` too.
- After the commit, follow-ups are queued from the stored state: `issue-tickets` (jobId = order ID) for a `PAID` order, `refund-payment` (jobId = payment ID) for each `refund_pending` payment. A redelivery after a failed enqueue queues them.
- `refund-payment` (worker): only for a payment still `refund_pending`; Razorpay's refund API outside any transaction ("already fully refunded" counts as done); then `markPaymentRefunded()` sets the payment `refunded` and moves an `EXPIRED` order to `REFUNDED` (a paid or cancelled order keeps its status).

### Order states

Done (Days 13 and 16): the state machine in `packages/db/src/order-state.ts`; PAID → TICKETED arrives with tickets (Day 17). Status only changes through `transition(tx, orderId, from, to)`: it refuses a move the table doesn't allow and runs a guarded `UPDATE orders SET status = $to WHERE id = $1 AND status = $from`, so two jobs racing on the same order can't both succeed.

```mermaid
stateDiagram-v2
  [*] --> PENDING
  PENDING --> PAID: webhook
  PENDING --> EXPIRED: hold timed out
  PENDING --> CANCELLED: user cancels
  PAID --> TICKETED: tickets issued
  EXPIRED --> PAID: late payment, re-reserved
  EXPIRED --> REFUNDED: late payment, no stock
  PAID --> REFUNDED: refund
```

### Entry at the gate

Done (Days 17 and 19).

- Each ticket's QR code holds `{ t, e, v, iat }` (ticket, event, QR version, issue time) signed with Ed25519. There's no personal data in it, and it can't be forged without the private key, which never leaves the server.
- `POST /events/:eventId/checkins` (`modules/checkins/`, behind `requireEventPermission('checkin:scan')`): `verifyTicket()` with the public key derived from the signing key (`400 INVALID_QR`), the signed event must match (`409 WRONG_EVENT`), the signed version must equal `qr_version` (`409 QR_REVOKED`), then `checkInTicket()` runs `UPDATE tickets SET checked_in_at = now(), checked_in_by = $2 WHERE id = $1 AND qr_version = $3 AND checked_in_at IS NULL RETURNING checked_in_at`. If ten phones scan the same ticket at once, exactly one gets a row back; the rest re-read it and get `409 ALREADY_CHECKED_IN` with when and by whom.
- `POST /events/:eventId/checkins/batch` runs up to 200 offline scans one at a time in client-timestamp order and returns a result per scan, in that order, with its `clientScanId`. A timestamp in the future becomes now. Sending a scan again is safe: the winning `clientScanId` is stored in `tickets.checked_in_scan_id`, so a scan that already got its ticket in answers `ACCEPTED` again and adds no history row (a re-sent refusal does log a second row, marked `shortcut:` in the service). `POST /checkins` takes an optional `clientScanId` for the same reason.
- `GET /events/:eventId/checkins/manifest` (`listTicketsForGate()`) gives scanners `{ id, v, used }` for every ticket of the event, with no personal data, so they can catch revoked and used tickets offline. Offline behaviour and its limits are in the [frontend README](../web/README.md#the-scanner-app).
- Every scan, whatever the result, is then written to MongoDB (`ScanEvent`, a time-series collection in `packages/mongo`), not awaited, so the gate doesn't wait. The attendee's college, branch, year and tier are copied in. If the write fails, a `write-scan-event` job (10 attempts, exponential backoff from 5 s) retries it from the worker; the check-in is never undone.

### Live updates (`src/sockets/`)

- **Connecting:** Socket.IO shares the API's HTTP server, WebSocket only, because long polling would need sticky sessions. The handshake reads `auth.token`: none means anonymous, and a bad or expired one is refused with `UNAUTHORIZED`. A connection is ended when its token expires, so membership is checked again.
- **Rooms:** clients send `event:join` with `{ eventId, room: 'public' | 'staff' }` and get `{ ok }` back; the server builds the room name. Staff needs a token and club membership (`NOT_FOUND` otherwise, whether or not the event exists).
- **Availability:** after a commit, `announceChange()` (or `announceAvailabilityChange()` in the worker) publishes the event ID on `availability-changed`. Each instance receives it and tries `SET avail:throttle:{eventId} NX PX 500`. The winner waits out the window, reads the numbers from Postgres, and broadcasts through the Redis adapter. Joining a public room sends the current numbers, shared for a second per instance, and drafts have none.
- **Scans:** `emitScan()` sends each scan to the staff room with its ticket ID, tier, gate and result. It isn't throttled, since each scan is a feed entry and the room is only staff. A re-sent scan isn't announced twice.
- **Shutdown:** `sockets.close()` ends all connections and closes the HTTP server, because open WebSockets would otherwise keep `server.close()` waiting. Clients reconnect to another instance.

### Waiting room (`src/modules/queue/`, `packages/shared/src/waiting-room-server.ts`)

- **Joining:** `joinWaitingRoom()` runs a Lua script: unless the user already has an admission, `ZADD NX wr:{eventId}` with Redis `TIME` as the score, and `SADD wr:active`, both at once. The API only accepts a join while the sale is open and `queueMode` is on, and uses the fail-fast Redis client with a 500 ms limit (`503 QUEUE_UNAVAILABLE`).
- **Admitting:** the worker's `admit-waiting-rooms` job (its own queue, every second, no retries because the next tick is the retry) reads each active event's settings from Postgres. If queue mode is off, the event is closed or the sale has ended, `closeWaitingRoom()` deletes the line. If the sale has moved later, it waits. Otherwise `admitNext()` reads the next `admitRatePerSec` users, signs their tokens, removes them and stores the tokens in one Lua step, then publishes on `queue-admitted`.
- **Notifying:** an authenticated socket joins `user:{id}` on connection. Each API instance subscribes to `queue-admitted` and sends `queue:admitted { eventId }` with `io.local`, because every instance receives the message and going through the adapter would repeat it per instance.
- **Booking:** `assertOnSale()` in `modules/orders/service.ts` calls `isValidAdmission()` after the sale checks and before the Redis gate, so an unadmitted request never takes stock. It runs after `findStoredAnswer()`, so a retry of a finished booking still gets its order. It only checks the signature, so it needs no Redis.
- **Reading:** `waitingRoomPlace()` uses `MULTI`, because admission moves a user between keys and two separate reads could miss them. `X-Admission-Token` is redacted in `lib/logger.ts` and allowed in `middleware/cors.ts`.

## Engineering rules

- Postgres is the source of truth for capacity and money; Redis is only a fast gate and cache.
- No network calls (payments, storage, email, AI) inside a database transaction.
- Anything that can be retried is idempotent: unique constraints, guarded updates, idempotency keys, job IDs derived from the order ID.
- Webhooks are verified before anything is parsed or acted on.
- Money is integer paise, times are UTC `timestamptz`, IDs are UUIDs.
- Every request body, query and route param is validated with a Zod schema from `packages/shared`.
- Sensitive actions are recorded in `audit_log` in the same transaction as the change; the table is append-only.
- Every job carries the `requestId` of the request that caused it; the worker logs it on every line of the job.

## API endpoints

| Method | Path | Auth | Description |
|---|---|---|---|
| GET | `/metrics` | `Bearer <METRICS_TOKEN>` | Prometheus metrics; `401` wrong token, `404` when `METRICS_TOKEN` is unset |
| POST | `/api/v1/auth/register` | none | `201 { user, accessToken }` + `fp_refresh` cookie; `409 EMAIL_TAKEN` |
| POST | `/api/v1/auth/login` | none | `200 { user, accessToken }` + cookie; `401 INVALID_CREDENTIALS` |
| POST | `/api/v1/auth/refresh` | cookie | Rotates the cookie, `200 { user, accessToken }`; `401 INVALID_REFRESH_TOKEN` or `REFRESH_TOKEN_REUSED` |
| POST | `/api/v1/auth/logout` | cookie | Revokes the session's token family, clears the cookie, `204` |
| GET | `/api/v1/auth/me` | Bearer | `200 { user }`; `401` without a valid access token |
| POST | `/api/v1/orgs` | Bearer | Create an org; caller becomes OWNER. `201 { org }`; `409 SLUG_TAKEN` |
| GET | `/api/v1/orgs/mine` | Bearer | `200 { orgs }` with the caller's role in each |
| GET | `/api/v1/orgs/:orgId` | `org:read` | `200 { org, members }`; `404` for non-members |
| POST | `/api/v1/orgs/:orgId/members` | `member:manage` | Add a user by email with a role. `201`; `404` unknown email; `409 ALREADY_MEMBER` |
| PATCH | `/api/v1/orgs/:orgId/members/:userId` | `member:manage` | Change role. `200`; `409 LAST_OWNER` |
| DELETE | `/api/v1/orgs/:orgId/members/:userId` | `member:manage` | Remove. `204`; `409 LAST_OWNER` |
| POST | `/api/v1/orgs/:orgId/events` | `event:create` | Create a DRAFT event; slug from the title. `201 { event }` |
| GET | `/api/v1/orgs/:orgId/events` | `org:read` | The org's events (all statuses), `{ items, nextCursor }` |
| GET | `/api/v1/orgs/:orgId/events/:eventId` | `org:read` | `200 { event }` with tiers |
| PATCH | `/api/v1/orgs/:orgId/events/:eventId` | `event:update` | Partial update, including `bannerKey` (checked with HeadObject) or `null`; `409 EVENT_CLOSED` |
| POST | `/api/v1/orgs/:orgId/events/:eventId/publish` | `event:publish` | DRAFT → PUBLISHED; `409 NO_TIERS`, `EVENT_IN_PAST`, `INVALID_TRANSITION` |
| POST | `/api/v1/orgs/:orgId/events/:eventId/close` | `event:publish` | PUBLISHED → CLOSED |
| POST | `/api/v1/orgs/:orgId/events/:eventId/tiers` | `event:update` | Add a tier. `201 { tier }`; `409 TIER_NAME_TAKEN` |
| PATCH | `/api/v1/orgs/:orgId/events/:eventId/tiers/:tierId` | `event:update` | Edit a tier; `409 PRICE_LOCKED` / `CAPACITY_LOCKED` after a sale |
| DELETE | `/api/v1/orgs/:orgId/events/:eventId/tiers/:tierId` | `event:update` | `204`; `409 TIER_HAS_SALES` |
| GET | `/api/v1/events` | none | Published, not-yet-ended events; `?cursor=&limit=&orgId=` |
| GET | `/api/v1/events/:slug` | none | Published or closed event with tiers and `available`; drafts `404` |
| POST | `/api/v1/webhooks/razorpay` | `X-Razorpay-Signature` | Verified on the raw body; `200 { handled, outcome }`; `400 INVALID_SIGNATURE` / `INVALID_PAYLOAD`; `503 WEBHOOKS_NOT_CONFIGURED` |
| GET | `/api/v1/events/:eventId/checkins/summary` | Bearer, `checkin:scan` | `200 { summary: { checkedIn, totalTickets, recent } }`; MongoDB being down empties `recent`, not the counts |
| GET | `/api/v1/events/:eventId/checkins/manifest` | Bearer, `checkin:scan` | `200 { manifest: { eventId, generatedAt, tickets: [{ id, v, used }] } }`, no personal data |
| POST | `/api/v1/events/:eventId/checkins` | Bearer, `checkin:scan` | `200 { result: "ACCEPTED", ticket }`; `409 ALREADY_CHECKED_IN` / `WRONG_EVENT` / `QR_REVOKED`; `400 INVALID_QR` |
| POST | `/api/v1/events/:eventId/checkins/batch` | Bearer, `checkin:scan` | Offline sync: `200 { results }`, one per scan in client-time order |
| GET | `/api/v1/me/tickets` | Bearer | The caller's tickets with signed QR strings |
| GET | `/api/v1/orders/:orderId/tickets-pdf` | Bearer (owner) | `200 { pdf: { url, expiresAt } }`, a 5-minute pre-signed GET; `404` for others; `409 PDF_NOT_READY` |
| GET | `/api/v1/tickets/:ticketId` | Bearer (owner) | One ticket; `404` for others |
| POST | `/api/v1/tickets/:ticketId/reissue` | Bearer (owner) | Bumps `qrVersion` (old QRs outdated at the gate); `409 TICKET_USED` once checked in |
| GET | `/api/v1/orders/:orderId` | Bearer (owner) | `200 { order, event }`; `404` for others |
| POST | `/api/v1/orders/:orderId/pay` | Bearer (owner) | `200 { payment }` for Razorpay Checkout, creating or reusing the Razorpay order; `409 ORDER_NOT_PENDING` / `HOLD_EXPIRED` / `NOTHING_TO_PAY`, `502`, `503 PAYMENTS_NOT_CONFIGURED` |
| POST | `/api/v1/orders/:orderId/cancel` | Bearer (owner) | PENDING → CANCELLED, tickets back on sale; `409 ORDER_NOT_PENDING`; `404` for others' orders |
| POST | `/api/v1/admin/session` | Bearer, `ADMIN_EMAILS` | `204` + 15-minute `fp_admin` cookie (`Path=/admin`); `403` otherwise |
| GET | `/admin/queues` | `fp_admin` cookie | Bull Board (`orders`, `inventory`) |
| POST | `/api/v1/events/:eventId/orders` | Bearer + `Idempotency-Key` | Hold tickets: `201 { order }` (`PENDING`, `expiresAt`); `409 SOLD_OUT`, `PER_USER_LIMIT`, `SALE_NOT_STARTED`, `SALE_ENDED`, `EVENT_CLOSED`; `422 IDEMPOTENCY_KEY_REUSED`; replays carry `Idempotent-Replayed: true` |
| POST | `/api/v1/uploads/presign` | Bearer, `event:update` on the event's org | `201 { upload: { url, fields, key, maxBytes, expiresAt } }` for a JPEG/PNG/WebP banner up to 2 MB; `400` other types, `404` non-members, `403` scanners |
| GET | `/api/v1/health/live` | none | `200 { "status": "ok" }` whenever the process can answer |
| GET | `/api/v1/health/ready` | none | `200` if Postgres, Redis and Mongo all answer, else `503` with the down dependency marked `"down"` |

Error shape, request IDs, validation and pagination conventions: see the [project README](../../README.md#conventions).

## Running and testing

From the repo root (see the [project README](../../README.md#getting-started) for full setup):

```bash
pnpm infra:up                          # Postgres, MongoDB, Redis, SeaweedFS
pnpm db:migrate && pnpm db:seed        # tables, CHECK constraints, demo data
pnpm storage:init                      # bucket, banner public-read policy, CORS
pnpm storage:upload-banner ./banner.png  # with the API running: presign, upload, PATCH, print the URL
pnpm --filter @festpass/db test        # constraint + seed tests (need Postgres)
curl localhost:4000/api/v1/health/ready
curl -i localhost:4000/api/v1/nope -H 'X-Request-Id: demo-1'
pnpm dev                               # API on :4000, worker, web
pnpm --filter @festpass/api dev        # only the API
pnpm --filter @festpass/worker dev     # only the worker
pnpm --filter @festpass/api test       # API tests
docker build -f apps/api/Dockerfile -t festpass-api .        # production image (from the repo root)
docker build -f apps/worker/Dockerfile -t festpass-worker .  # worker image
```

**Docker images:** `apps/api/Dockerfile` and `apps/worker/Dockerfile` build in two stages:
1. Install the workspace, build the app and its packages, and `pnpm deploy --prod --ignore-scripts` the app (production dependencies plus each package's `dist/`, chosen by its `files` field). The skipped install scripts are `prisma generate`, whose output is already compiled into `packages/db/dist`, and bcrypt's, which loads a prebuilt binary at runtime.
2. Copy only that into `node:22-alpine` and run as the `node` user.

`.dockerignore` is an allow-list, so `.env` and anything else not listed never reach the build.

**CI:** `.github/workflows/ci.yml` runs install (with a cached store), lint, build, typecheck, the tests against Postgres, Redis and MongoDB service containers, `pnpm audit --prod --audit-level high`, and both Docker builds, on every push to `main` and every pull request.

Tests use Vitest and Supertest against `createApp()`, without opening a port. `test/events.test.ts` covers the organizer flow, every tier rule, the price and capacity lock after a sale, publish rules and transitions, draft visibility and cursor pagination (every event exactly once, even with an insert between pages). `test/orgs.test.ts` drives every role × action through the real permission middleware, checks 404 for non-members, the member endpoints and the last-owner rule (including a concurrent race on the repository). `test/auth.test.ts` runs the full auth flow against the test database (truncated before each test): register, duplicate email, generic login error, `/me` with missing/expired/forged tokens, rotation, reuse revoking the family, and logout. `test/errors.test.ts` covers validation (400 with field details and the request ID), the 404 shape, invalid JSON, `AppError` rendering, hidden 500 details and request-ID reuse. `test/health.test.ts` injects fake checks to prove readiness returns 503 when a dependency fails or hangs. `test/uploads.test.ts` spies on the S3 client's `send` (no storage server needed): the presigned policy holds the size range and content type, bad types are 400, non-members 404, scanners 403, and a PATCH with a missing, oversized, non-image or foreign key is rejected. `test/orders.test.ts` runs every booking test with Redis working, failing and hanging (mocked on `gateRedis`), and checks compensation, missing keys and reconciliation against real Redis (database 15, flushed before each test). `test/checkins.test.ts` connects to the `festpass_test` MongoDB database and covers one-and-a-duplicate, ten parallel scans, rejected QRs, the time-series collection and copied fields, a failing Mongo write, and batch ordering. `test/webhooks.test.ts` signs bodies with the test secret and covers bad signatures, 5 deliveries (sequential and parallel), a failed enqueue, late payments and refunds. `test/payments.test.ts` replaces `paymentGateway.createOrder` with a fake and covers ownership, expiry, status, reuse of the Razorpay order (sequential and parallel) and provider errors. `test/rate-limit.test.ts` builds apps with tiny limits (`createApp({ rateLimits })`) and checks bursts, refill, headers, parallel requests, keys and fail-open against real Redis; every other suite runs with limits too high to hit. `test/admin.test.ts` covers who gets the admin cookie and what Bull Board accepts. `apps/worker/test/expiry.test.ts` runs a real BullMQ worker against the test database. `test/env.test.ts` covers env parsing. Database tests run against `DATABASE_URL_TEST`, which Vitest migrates automatically. `packages/db/test/constraints.test.ts` proves Postgres rejects an oversold tier even through raw SQL, and `packages/db/test/seed.test.ts` proves the seed is idempotent; both read `DATABASE_URL` from the root `.env`.

## Environment variables

See the full table in the [project README](../../README.md#environment-variables). The API loads the root `.env` with Node's `--env-file-if-exists` and validates it in `src/config/env.ts`: `NODE_ENV`, `API_PORT`, `LOG_LEVEL`, `DATABASE_URL`, `REDIS_URL`, `MONGODB_URI`, `JWT_ACCESS_SECRET` (32+ characters), `ACCESS_TOKEN_TTL_SECONDS` (default 900), `REFRESH_TOKEN_TTL_DAYS` (default 7), `WEB_ORIGINS` (comma-separated, default `http://localhost:3000`), `WEB_REVALIDATE_URL` (default `http://localhost:3000/api/revalidate`) and `REVALIDATE_SECRET` (32+ characters, shared with the web app), `BOOKING_GATE` (`on` or `off`, default `on`), `ANTHROPIC_API_KEY` (optional, `sk-ant-...`), `COPILOT_MODEL`, `COPILOT_MAX_ITERATIONS`, `COPILOT_TIMEOUT_MS`, `COPILOT_TOKEN_BUDGET`, `RATE_LIMIT_COPILOT`, `HOLD_MINUTES` (minutes, fractions allowed, up to 60, default 10), `ADMIN_EMAILS` (comma-separated), `RAZORPAY_KEY_ID` (must start with `rzp_test_`) and `RAZORPAY_KEY_SECRET` (both or neither; also read by the worker for refunds), `RAZORPAY_WEBHOOK_SECRET` (16+ characters), `TICKET_SIGNING_PRIVATE_KEY` (parsed as an Ed25519 key at startup), `RATE_LIMIT_LOGIN`, `RATE_LIMIT_REGISTER`, `RATE_LIMIT_ORDERS`, `RATE_LIMIT_PRESIGN`, `RATE_LIMIT_QUEUE_JOIN` (`<burst>/<per minute>`), `ADMISSION_TOKEN_SECRET` (32+ characters, different from `JWT_ACCESS_SECRET`, also read by the worker), and storage: `S3_ENDPOINT`, `S3_REGION` (default `us-east-1`), `S3_BUCKET`, `S3_ACCESS_KEY_ID`, `S3_SECRET_ACCESS_KEY` and `S3_PUBLIC_URL`. If any is missing or malformed, the process prints every problem and exits with code 1 before opening a port. `packages/db` reads `DATABASE_URL` (Prisma CLI, seed), and tests use `DATABASE_URL_TEST`; the Prisma CLI and Vitest load the root `.env` themselves.

## Change history

- **Day 1:** Express app with `GET /api/v1/health` and its test; worker entry point with clean shutdown; Docker Compose for the four data services.
- **Day 2:** Prisma 7 schema for all Postgres tables in `packages/db`, CHECK-constraint migration, hot-path indexes, idempotent seed, `db:*` scripts, constraint and seed tests.
- **Day 3:** `apps/api/src` split into config, lib, middleware and modules; Zod env validation; pino-http request IDs; `AppError` hierarchy and one error handler; `validate()` middleware; `/health/live` and `/health/ready`; graceful shutdown; Mongo connection in `packages/mongo`; shared pagination schema; separate auto-migrated test database with `truncateAll`.
- **Day 4:** auth module (register, login, refresh with rotation and reuse detection, logout, `/me`), `requireAuth` middleware, bcrypt cost 12, hashed refresh tokens in an `httpOnly` cookie, shared auth schemas, API tests against the test database, seed users with a real password.
- **Day 5:** organizations with OWNER/MANAGER/SCANNER roles, permission matrix and `can()` in `packages/shared`, `requireOrgPermission` middleware (404 for non-members, 403 for missing permission), member management with a row-locked last-owner rule, matrix-driven tests.
- **Day 6:** events and ticket tiers under `/orgs/:orgId/events` (create, list, get, update, publish, close; tier create, update, delete), status transitions, price lock and grow-only capacity after a sale under a row lock, public keyset-paginated `GET /events` and `GET /events/:slug`, `events(status, starts_at, id)` index.
- **Day 7:** CORS middleware for the web app's origin with credentials (`WEB_ORIGINS`); `packages/shared` imports its own files with `.ts` extensions (rewritten to `.js` on build) so the Next.js bundler can read it as source.
- **Day 8:** storage module on AWS SDK v3 and SeaweedFS in docker compose (MinIO images are no longer pullable); `POST /uploads/presign` with a 2 MB, type-locked pre-signed POST for a server-chosen key; `bannerKey` on event PATCH verified with HeadObject; `bannerUrl` on every event; `storage:init` (bucket, banner-only public-read policy, CORS) and `storage:upload-banner` scripts; upload tests with S3 mocked.
- **Day 9:** event responses include `queueMode` and `admitRatePerSec` (validated 1–1000, no defaults on update); the org event list sums `capacity` and `soldCount` over tiers; shared `money.ts` (rupee/paise) with Vitest tests in `packages/shared`; friendlier shared messages for dates and numbers.
- **Day 10:** on-demand revalidation of the public pages: `revalidateEventPages()` POSTs to the web app's `/api/revalidate` with a shared secret after public event, tier or banner changes; `WEB_REVALIDATE_URL` and `REVALIDATE_SECRET` env vars; shared `revalidateEventSchema` and `PublicEventView`; tests with `fetch` spied.
- **Day 11:** booking engine in Postgres: `POST /events/:eventId/orders` with a required `Idempotency-Key`; `@festpass/db/booking` (advisory lock per user and event, per-user limit, conditional `UPDATE` per tier in ID order, savepoint for sold-out rollback, order and stored answer in one transaction); `idempotency_keys` table; `validate()` checks headers; `HOLD_MINUTES`; concurrency, idempotency and rollback tests.
- **Day 12:** Redis gate in front of the booking transaction: Lua `reserve`/`release` scripts on a fail-fast client (50 ms, no offline queue), compensation, duplicate-request marker, fallback to Postgres only; `@festpass/db/inventory` reconciliation run after publish and tier changes and every minute by the worker's first BullMQ job; booking counters logged every minute; booking tests in three Redis modes.
- **Day 13:** order state machine (`order-state.ts`); `releaseHold()` and `findOverdueHolds()`; `expire-order` job per order (`jobId` = order ID) and a sweeper every minute in the worker (`processors.ts`); `POST /orders/:id/cancel`; shared queue names, job schemas and a queue factory with retries and backoff (`@festpass/shared/server`); Bull Board at `/admin/queues` behind an admin cookie for `ADMIN_EMAILS`; the gate's per-user key now lives for the hold plus 5 minutes; holds in seconds (`HOLD_MINUTES` may be fractional); worker tests.
- **Day 14:** token-bucket rate limiting (`lib/rate-limit.ts`: one Lua script, Redis `TIME`, lazy refill) on login, register, booking and presign with `RATE_LIMIT_*` env limits, `RateLimit-*` and `Retry-After` headers, fail-open when Redis is down; `createApp({ rateLimits })` for tests.
- **Day 15:** payments module (Razorpay SDK behind `paymentGateway`, test keys only): `POST /orders/:id/pay` (Razorpay order created outside any transaction, reused on repeat and parallel calls), `GET /orders/:id`; CORS allows `Idempotency-Key` and exposes the booking and rate-limit headers; shared test helpers `createSaleEvent()` and `book()`.
- **Day 16:** Razorpay webhooks (`express.raw`, HMAC with `timingSafeEqual`, `payment.captured` and `order.paid`); `@festpass/db/payments` (insert-once payments, late-payment re-reserve or `refund_pending`); state machine extended to exactly the listed transitions; `issue-tickets` and `refund-payment` jobs queued from stored state; worker refund job; `pnpm webhook:simulate`; `RAZORPAY_WEBHOOK_SECRET`.
- **Day 17:** Ed25519 QR tickets: `pnpm keys:generate`, `FP1.<payload>.<signature>` signed with Node crypto (`@festpass/shared/server`) and verified with `@noble/ed25519` (`@festpass/shared`); `issueTickets()` and the worker's `issue-tickets` job (the `tickets` queue is now worked); `GET /me/tickets`, `GET /tickets/:id`, `POST /tickets/:id/reissue`; `TICKET_SIGNING_PRIVATE_KEY` checked at startup.
- **Day 18:** PDF tickets and email: `email_log` (migration) with claim/sent for once-only sending; worker `EmailProvider` (SendGrid dynamic templates, console preview), `send-tickets` (pdfkit + qrcode PDF in a private prefix, 24-hour pre-signed link, inline QR), `send-order-expired`, `send-refund-issued`; processors take a `WorkerDeps` object; `GET /orders/:id/tickets-pdf`; worker env for keys, storage and email.
- **Day 19:** check-in: `POST /events/:eventId/checkins` and `/batch`, `requireEventPermission`, `checkInTicket()` (guarded `UPDATE` with `qr_version`), `ScanEvent` on a MongoDB time-series collection written after the commit, `write-scan-event` retry job, `MONGODB_URI` in the worker; every queue (including `emails`) now shows in Bull Board.
- **Day 20:** for the scanner: `GET /events/:eventId/checkins/manifest` and `listTicketsForGate()`; `tickets.checked_in_scan_id` (migration) and an optional `clientScanId` on `POST /checkins`, so a re-sent scan gets its original answer instead of a false conflict.
- **Day 27:** organizer copilot: `LlmClient` + Anthropic adapter (`@anthropic-ai/sdk`), six Zod-typed tools with server-side club checks, the agent loop with iteration, time and token limits, `CopilotConversation` storage, draft send with a `send-announcement` worker job, `ANTHROPIC_API_KEY`, `COPILOT_*`, `RATE_LIMIT_COPILOT` and `SENDGRID_TEMPLATE_ANNOUNCEMENT`.
- **Day 26:** sponsors: organizer routes, booth listing, `POST /booths/:id/scans`, `/sponsors/mine` and `/sponsors/:id/analytics`; `sponsorPipeline()` with small-group folding; the `reports` queue, `sendSponsorReport` job, `buildSponsorReportPdf()`, email attachments and `SENDGRID_TEMPLATE_SPONSOR_REPORT`; `sponsor_report_log` table.
- **Day 25:** analytics endpoints (`/analytics/sales`, `/analytics/checkins`) with the `analytics:read` permission and a 30 s cache; `tierSales()`/`salesByDay()` in `@festpass/db/analytics`; `checkinPipeline()` and the scan index in `@festpass/mongo`; `pnpm demo:analytics` and `pnpm perf:explain-mongo`.
- **Day 24:** load tests: `scripts/loadtest-server.mjs` (production build against `festpass_perf` and Redis database 3), `scripts/loadtest-setup.ts`, k6 scripts in `infra/k6/`, `findInventoryProblems()` and `pnpm loadtest:verify`; `BOOKING_GATE` env var; the booking transaction takes the tickets last and refuses an already sold-out tier before writing.
- **Day 23:** cache-aside for `GET /events/:slug` and `GET /events` (`lib/cache.ts`) with generation-based invalidation, a shared load per key and live stock from `inv:*`; `compression` and `Cache-Control`; `pnpm perf:seed` and `pnpm perf:explain`; `tickets.event_id` with a two-column foreign key, `tickets(event_id, checked_in_at)` and a partial index for the sweeper.
- **Day 22:** waiting room: `POST /events/:eventId/queue/join`, `GET /queue/status`, the `admit-waiting-rooms` job, admission tokens checked in `createOrder`, user rooms and `queue:admitted`; `ADMISSION_TOKEN_SECRET` and `RATE_LIMIT_QUEUE_JOIN`; fixed the console email provider crashing on `order-expired` and `refund-issued` previews.
- **Day 21:** Socket.IO with `@socket.io/redis-adapter`, handshake auth, public and staff rooms, a per-event throttle with its claim in Redis, availability announced from booking, cancel, late payment and the worker's expiry and sweep; scans sent to the staff room; `GET /events/:eventId/checkins/summary`; shutdown closes sockets first.
- **Day 28:** security and operations:
  - Security: helmet (a nothing-allowed content policy for the API, the default one for Bull Board) and a 256 KB JSON limit.
  - Audit log: `audit_log` (append-only by trigger, no foreign keys) and `@festpass/db/audit` `recordAudit()`, written in the same transaction for member changes, publish and close, and refunds, and after queuing for copilot sends.
  - Request IDs: passed into sponsor-report and announcement jobs too, and bound to the worker's per-job logger.
  - Metrics: `GET /metrics` (prom-client, `METRICS_TOKEN`) with route-pattern latency, booking outcome and gate counters (replacing `bookingStats`) and queue depth.
  - Delivery: multi-stage Dockerfiles with `pnpm deploy`, a `files` field in each package, `.dockerignore`, and GitHub Actions CI.

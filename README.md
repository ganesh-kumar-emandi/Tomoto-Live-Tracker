# Tomato Live

Order dispatch and live tracking backend built with **Node.js (>=20)**, **Express 5**, **PostgreSQL**, **Redis** (GEO, BullMQ, pub/sub), and **Server-Sent Events (SSE)**.

- **Interactive API Docs (Swagger UI):** `/docs`
- **Health Check:** `/health`
- **Live URL:** _Add your deployed Render URL here after Blueprint deploy (verify it opens in an incognito window)._

---

## Local Setup

### Option A: Docker Compose (Postgres 16 + Redis 7)
```bash
docker compose up -d
cp .env.example .env
npm ci
node --env-file=.env src/server.js
```

### Option B: Local PostgreSQL + Redis (without Docker)
1. Start PostgreSQL (port `5432`) and create a `tomato` database.
2. Start Redis (port `6379`) with `maxmemory-policy noeviction` (required by BullMQ).
3. Copy `.env.example` to `.env`, set `DATABASE_URL`, `REDIS_URL`, and a strong `JWT_SECRET`.
4. Install and start:
   ```powershell
   npm ci
   node --env-file=.env src/server.js
   ```
On startup, `src/server.js` automatically runs idempotent schema migrations, seeds the admin user (when `ADMIN_EMAIL` and `ADMIN_PASSWORD` are set), restores the Redis active-order cache, subscribes to Redis pub/sub, starts the BullMQ dispatch worker, and listens on `PORT` (default `3000`).

---

## Environment Variables (`.env.example`)

Copy [`.env.example`](.env.example) to `.env` (never commit `.env`).

| Variable | Required | Default / Example | Purpose |
| --- | --- | --- | --- |
| `PORT` | No | `3000` | HTTP server port |
| `DATABASE_URL` | Yes | `postgres://tomato:tomato@localhost:5432/tomato` | PostgreSQL connection string |
| `REDIS_URL` | Yes | `redis://localhost:6379` | Redis connection string (`noeviction` policy for BullMQ) |
| `JWT_SECRET` | Yes | `change-me-to-a-long-random-string` | HS256 signing secret for Bearer JWTs (60-day TTL) |
| `WEBHOOK_SECRET` | Yes | `whsec_aiopen_r2_test` | HMAC-SHA256 secret for `POST /api/payments/webhook` |
| `EVAL_ENABLED` | No | `true` | Mounts `POST /api/eval/actors` when set to `true` |
| `ADMIN_EMAIL` | No | `admin@example.com` | Seeds initial `admin` user on boot |
| `ADMIN_PASSWORD` | No | `change-me-please` | Password for seeded `admin` user (change before deploying) |
| `ANTHROPIC_API_KEY` | No | _(empty)_ | Optional; without it, `/api/support/ask` returns a templated answer built from real DB/Redis data |
| `ANTHROPIC_MODEL` | No | `claude-haiku-5-5` | Anthropic model used by `/api/support/ask` |
| `DISPATCH_RADIUS_M` | No | `5000` | Search radius in metres for nearby riders |
| `OFFER_TTL_S` | No | `30` | Seconds before a pending rider offer expires |
| `OFFLINE_AFTER_S` | No | `60` | Seconds without a ping before a rider is treated as offline |

---

## Test Logins & Actors

- **Admin (seeded on startup):** Uses `ADMIN_EMAIL` / `ADMIN_PASSWORD` from `.env` (default example in `.env.example` is `admin@example.com` / `change-me-please`). Log in via `POST /api/auth/login`. **Change the password before public deployment.**
- **Customer / Restaurant / Rider:** Register via `POST /api/auth/register` (passwords must be 8–72 chars; restaurants require `lat` and `lng`):
  ```json
  { "email": "rest@example.com", "password": "password123", "role": "restaurant", "lat": 17.385, "lng": 78.4867 }
  ```
- **Bulk test actors (`EVAL_ENABLED=true`):** `POST /api/eval/actors` generates real `riders`, `restaurants`, and `customers` with JWT tokens:
  ```json
  { "riders": 10, "restaurants": 2, "customers": 5, "near": { "lat": 17.385, "lng": 78.4867 }, "rider_capacity": 2 }
  ```
  *(Disable `EVAL_ENABLED` outside evaluation/testing environments.)*

---

## API Endpoints & AI Tool

| Method & Path | Auth | Description |
| --- | --- | --- |
| `GET /` | Public | Service metadata (`{ service: "tomato-live", docs: "/docs" }`) |
| `GET /health` | Public | Health probe (`{ ok: true }`) |
| `GET /docs` | Public | Swagger UI (OpenAPI 3.0.3) |
| `POST /api/auth/register` | Public | Register `customer`, `restaurant`, or `rider` |
| `POST /api/auth/login` | Public | Log in and receive Bearer JWT |
| `POST /api/orders` | `customer` | Create order (requires `Idempotency-Key` header) |
| `GET /api/orders/:id` | Participant / `admin` | Get order details |
| `POST /api/orders/:id/status` | Role-restricted | Advance order status (`ACCEPTED`, `READY`, `PICKED_UP`, `DELIVERED`, `CANCELLED`) |
| `GET /api/orders/:id/track` | `customer` / `admin` | SSE stream: `snapshot`, `status`, `location` (Bearer or `?token=`) |
| `POST /api/riders/:id/location` | `rider` (self) | Location ping (`204 No Content`) |
| `GET /api/riders/:id/offers` | `rider` (self) | List live pending offers |
| `POST /api/riders/:id/offers/:offerId/accept` | `rider` (self) | Accept offer (order-row lock + capacity check) |
| `POST /api/payments/webhook` | HMAC (`X-Signature`) | Signed raw-body payment webhook (replay-protected) |
| `POST /api/support/ask` | `customer` | Grounded AI support with tool `get_order_status` (or real-data fallback) |
| `GET /api/support/delays` | `admin` | Active order delay reason summary |
| `POST /api/eval/actors` | Public when `EVAL_ENABLED=true` | Create test actors and JWTs |

- **AI Support Tool Name:** `get_order_status` (scoped strictly to the authenticated customer's orders; answers produced without invoking the tool are discarded).

---

## Order Flow & Rules

1. Customer `POST /api/orders` with `Idempotency-Key`:
   `{"restaurant_id":"…","items":[{"name":"Dosa","qty":2,"price":80}],"dropoff":{"lat":17.39,"lng":78.49}}`
   (`items` and `dropoff` are optional; `total` may be sent when there are no items.)
2. Payment provider `POST /api/payments/webhook` (HMAC-SHA256 `X-Signature: t=<unix>,v1=<hex>` over raw body).
3. Restaurant sets `ACCEPTED`, then `READY`.
4. Riders ping location (`POST /api/riders/:id/location`), poll `/offers`, and accept within 30 s.
5. Rider sets `PICKED_UP`, then `DELIVERED`.

- **Tracking (SSE):** `GET /api/orders/:id/track` with `Authorization: Bearer <token>` or `?token=<token>` for browser `EventSource`. Emits `snapshot`, `status`, and `location` (with `eta_seconds`).
- **Cancellation rules:** Customer while `PLACED`; restaurant while `PLACED` or `ACCEPTED`; admin while `PLACED`, `ACCEPTED`, or `READY`. Paid cancelled orders are marked `REFUND_DUE`.

---

## Test and Simulate

```bash
# Tests WIPE Postgres and Redis: use disposable instances and stop the server first
DATABASE_URL=... REDIS_URL=... npm test

# Load simulation (bash)
BASE_URL=http://localhost:3000 ORDERS=200 RIDERS=100 npm run simulate
```

On Windows PowerShell:
```powershell
$env:BASE_URL='http://localhost:3000'; $env:ORDERS='200'; $env:RIDERS='100'; npm run simulate
```

Verified local simulation result (`200` orders, `100` riders, `120s` window):
```text
orders: 200, delivered: 200, accepts: 200, rejected: 0, errors: 0, doubleAssigned: 0, overCapacity: 0
```

---

## Feature Status

| Feature | Status | Notes |
| --- | --- | --- |
| Auth (register, login, RBAC JWT) | Done | `bcryptjs` + HS256 JWT; seeded admin on boot |
| Idempotent order creation & state machine | Done | `UNIQUE (customer_id, idempotency_key)` + payload hash check |
| Payment webhook verification & replay protection | Done | Raw-body HMAC-SHA256, constant-time compare, 5 min window, `payment_events` PK |
| Rider GEO tracking & offline sweep | Done | Redis `GEOADD` / `GEOSEARCH` + `ZSET` heartbeat, 60 s cutoff |
| Automated dispatch with BullMQ & batching | Done | `FOR UPDATE` + `SKIP LOCKED`, partial unique index, 30 s TTL, 2 km batch preference |
| Live SSE tracking (`snapshot`, `status`, `location`) | Done | Redis pub/sub fan-out; Bearer or `?token=` |
| Cancellation & `REFUND_DUE` flagging | Done | Refunds are flagged, not executed externally |
| AI support (`get_order_status`) & delay classifier | Done | Anthropic tool-use with real-data fallback when `ANTHROPIC_API_KEY` is unset |
| Per-user Redis rate limiting | Done | Fixed 1-minute window (`auth`, `orders`, `support`) |
| OpenAPI / Swagger UI docs (`/docs`) | Done | OpenAPI 3.0.3 |
| Load simulation script (`scripts/simulate.js`) | Done | Verified `200/200` delivered, `0` double assignments/over-capacity/errors |
| Menu catalogue & server-side pricing | Not implemented | Item prices are currently supplied by the client |
| Road-routing ETA | Not implemented | Uses haversine straight-line distance × 1.3 at 6 m/s + 60 s pickup handover |
| Automated refund execution & surge pricing | Not implemented | Refunds stay in `REFUND_DUE` |
| Transactional outbox & Prometheus/OTel metrics | Not implemented | Events publish directly after commit |

### Security Note
- `/api/eval/actors` is public while `EVAL_ENABLED=true`. Disable it in production or restrict access.

---

## Deploy (Render + Neon)

1. Create a **Neon** PostgreSQL database and copy its connection string (`DATABASE_URL`).
2. In **Render**: **New → Blueprint**, select this repository ([`render.yaml`](render.yaml)), and fill in `DATABASE_URL`, `ADMIN_EMAIL`, `ADMIN_PASSWORD`, and optionally `ANTHROPIC_API_KEY`.
3. Render provisions a `keyvalue` Redis instance (`maxmemoryPolicy: noeviction`) automatically and wires `REDIS_URL` and a generated `JWT_SECRET`.
4. Point an uptime monitor at `/health` every 10 minutes so the free service does not sleep.
5. Open `<live-url>/health` and `<live-url>/docs` in an **incognito window** to verify.

---

## AI Usage Log

| Date | Area | Tool / Assistant | What Was Done | Human Verification |
| --- | --- | --- | --- | --- |
| 2026-12-25 – 2026-12-26 | Local setup & run | Antigravity (AI assistant) | Installed npm dependencies (`npm ci`), generated `.env` (`JWT_SECRET`), created local PostgreSQL `tomato` database, wired `DATABASE_URL` and `REDIS_URL`, started server, verified `/`, `/health`, `/docs`. | Confirmed `200 OK` on `/`, `/health`, `/docs`. |
| 2026-12-26 | Load simulation | Antigravity (AI assistant) | Executed `scripts/simulate.js` (`200` orders, `100` riders, `120s`) against live server. | Confirmed `delivered: 200`, `doubleAssigned: 0`, `overCapacity: 0`, `errors: 0`. |
| 2026-12-26 | Docs & repo audit | Antigravity (AI assistant) | Audited `src/openapi.js`, `src/routes/*`, `src/db.js`, `src/dispatch.js`, `src/geo.js`, `src/realtime.js`, scanned repo for secrets, expanded `README.md` and `ARCHITECTURE.md` with diagrams, data model, trade-offs, and submission checklist items. | Verified exact endpoint paths, tool name (`get_order_status`), and zero secrets tracked. |

*(Add any earlier prompts/AI assistance used while authoring the core application code.)*

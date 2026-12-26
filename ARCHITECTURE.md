# Architecture

## System Diagram

```mermaid
flowchart LR
  Clients["Clients (Customer, Restaurant, Rider, Admin)"]
  Pay["Payment Provider"]
  LLM["Anthropic API (optional)"]

  subgraph App["Node.js / Express 5 (src/server.js)"]
    API["REST API + Swagger (/docs)"]
    SSE["SSE Streams (/api/orders/:id/track)"]
    Worker["BullMQ Dispatch Worker (concurrency: 8)"]
    Ticker["1s Ticker (sweep + re-enqueue)"]
  end

  PG[("PostgreSQL (source of truth)")]

  subgraph Redis["Redis (noeviction)"]
    GEO["GEO + ZSET (riders:geo, riders:seen)"]
    Cache["Hash (rider:{id}:orders)"]
    Queue["BullMQ Queue (dispatch) + Set (dispatch:pending)"]
    PubSub["Pub/Sub (order-events)"]
    RL["Rate Limit Counters (rl:*)"]
  end

  Clients --> API
  Pay -->|"HMAC raw body"| API
  Clients <-->|"EventSource"| SSE
  API --> PG
  API --> GEO
  API --> RL
  API --> Cache
  API --> PubSub
  API -->|"POST /api/support/ask"| LLM
  API -->|"READY -> enqueue"| Queue
  Ticker --> GEO
  Ticker --> Queue
  Queue --> Worker
  Worker --> GEO
  Worker --> PG
  PubSub --> SSE
```

Modules: `src/routes/` (`auth`, `orders`, `riders`, `payments`, `support`, `eval`), `src/dispatch.js`, `src/geo.js`, `src/realtime.js`, `src/orders.js`, `src/db.js`, `src/redis.js`, `src/ratelimit.js`, `src/auth.js`, `src/errors.js`, `src/openapi.js`.

---

## Data Model

### PostgreSQL (Source of Truth)

```mermaid
erDiagram
  users ||--o{ orders : "customer_id"
  users ||--o{ orders : "restaurant_id"
  users ||--o{ orders : "rider_id (nullable)"
  orders ||--o{ offers : "order_id"
  users ||--o{ offers : "rider_id"
  orders ||--o{ payment_events : "order_id"

  users {
    uuid id PK
    text role "CHECK: customer|restaurant|rider|admin"
    text email UK "nullable (eval actors)"
    text password_hash "nullable (eval actors)"
    double lat
    double lng
    int capacity "DEFAULT 2, CHECK > 0"
    int active_orders "DEFAULT 0, CHECK 0..capacity"
  }

  orders {
    uuid id PK
    uuid customer_id FK
    uuid restaurant_id FK
    uuid rider_id FK "nullable"
    text status "PLACED|ACCEPTED|READY|PICKED_UP|DELIVERED|CANCELLED"
    jsonb items
    numeric total "numeric(12,2)"
    text payment_status "PENDING|PAID|REFUND_DUE"
    double drop_lat
    double drop_lng
    text idempotency_key "UNIQUE(customer_id, idempotency_key)"
    text request_hash "SHA-256 of validated body"
    timestamptz created_at
    timestamptz paid_at
    timestamptz accepted_at
    timestamptz ready_at
    timestamptz assigned_at
    timestamptz picked_up_at
    timestamptz delivered_at
    timestamptz cancelled_at
  }

  offers {
    uuid id PK
    uuid order_id FK
    uuid rider_id FK
    text status "PENDING|ACCEPTED|EXPIRED|WITHDRAWN"
    timestamptz created_at
    timestamptz expires_at
  }

  payment_events {
    text id PK "provider event id"
    uuid order_id FK
    timestamptz received_at
  }
```

Key database constraints & indexes (`src/db.js`):
- `users`: `CHECK (capacity > 0)` and `CHECK (active_orders >= 0 AND active_orders <= capacity)`.
- `orders`: `UNIQUE (customer_id, idempotency_key)` prevents duplicate order creation on retries; partial index `orders_rider_active` on `(rider_id) WHERE status IN ('READY','PICKED_UP')` speeds restart cache rebuild.
- `offers`: Partial unique index `one_live_offer` on `(order_id) WHERE status IN ('PENDING','ACCEPTED')` guarantees at most one live or accepted offer per order; index `offers_rider` on `(rider_id, status)`.
- `payment_events`: Primary key `id` makes webhook processing idempotent inside the same transaction as the order update.

### Redis Key Schema

| Key / Channel | Type | Purpose |
| --- | --- | --- |
| `riders:geo` | GEO (Sorted Set) | Online rider coordinates (`GEOADD` / `GEOSEARCH`) |
| `riders:seen` | Sorted Set | Last-ping timestamp (ms) per rider; swept after `OFFLINE_AFTER_S` (60 s) |
| `rider:{riderId}:orders` | Hash | Active order metadata (`status`, restaurant & drop coords) so pings never touch Postgres |
| `dispatch:pending` | Set | Order IDs in `READY` awaiting rider assignment; rebuilt from Postgres on startup |
| `order-events` | Pub/Sub channel | Broadcasts `status` and `location` events to SSE subscribers across instances |
| `rl:{name}:{userIdOrIp}:{min}` | String (60 s TTL) | Fixed one-minute rate-limit counter (`auth`, `orders`, `support`) |
| BullMQ `dispatch` keys | Queue internals | Deduplicated by `jobId = orderId`; requires `maxmemory-policy noeviction` |

---

## Core Guarantees & Flows

### How double assignment is prevented
1. Dispatch and accept both lock the order row (`FOR UPDATE`), so they run one at a time per order.
2. A partial unique index (`one_live_offer`) allows only one `PENDING` or `ACCEPTED` offer per order.
3. Capacity is reserved with a conditional update (`active_orders < capacity`), backed by a `CHECK` constraint.
4. When offering, the rider row is locked (`SKIP LOCKED`) and live pending offers count against capacity.
5. Lock order is always **order → rider**, which avoids deadlocks between dispatch and accept paths.

Because these guarantees live in PostgreSQL, they hold across multiple app instances.

### Accept after timeout
Accept checks `expires_at > clock_timestamp()` while holding the order lock. A late accept gets `409 OFFER_EXPIRED`, even if the worker has not yet marked the offer expired.

### Dispatch queue
Setting `READY` adds the order to `dispatch:pending` and queues a BullMQ job. A 1 s ticker re-queues everything in the set; `jobId = orderId` removes duplicates. Each job is one idempotent step: expire stale offers, then offer the next nearest eligible rider. Riders tried in the last 90 s are skipped. `dispatch:pending` is rebuilt from PostgreSQL on startup.

### How location writes scale
A ping executes `GEOADD` + `ZADD` and reads the rider's active orders from `rider:{riderId}:orders` in Redis. It never touches PostgreSQL. Riders silent for 60 s are filtered out of `GEOSEARCH` results and swept from the index every second.

### Payments
`POST /api/payments/webhook` mounts `express.raw()` before `express.json()` so HMAC-SHA256 is computed over the exact received bytes. It uses constant-time comparison (`crypto.timingSafeEqual`), a 5-minute timestamp window, exact amount validation, and inserts the event `id` as a primary key inside the same transaction as the order update. Replays return `409 REPLAYED_EVENT`.

### AI support
`POST /api/support/ask` gives the model one tool, `get_order_status`, scoped to the logged-in customer's `customer_id`. Any model answer produced without calling the tool is discarded in favor of a deterministic template. Delay reasons are computed strictly by rules over timestamps (`classify()`), and `GET /api/support/delays` summarizes them for ops. Responses always return raw `data` as authoritative.

### Batching and rate limiting
A rider already assigned a `READY` order from the same restaurant with a drop-off within 2 km is prioritized for the next order if inside `DISPATCH_RADIUS_M` and under capacity. Rate limits are fixed per-user (or per-IP) one-minute windows in Redis.

---

## Trade-offs

| Decision | Benefit | Cost / Limitation | Scale / Next Step |
| --- | --- | --- | --- |
| Single deployable (API + BullMQ worker + 1 s ticker) | Simple ops, fits one Render service | Worker shares CPU/memory with HTTP server; ticker is `O(waiting orders)` per second | Split worker process; replace ticker with per-city delayed jobs |
| Global Redis `riders:geo` key | Zero sharding complexity; ~20 writes/s at 100 riders | Single hot shard at very large fleets (e.g., 50k riders ≈ 10k writes/s) | Shard GEO keys by city or geohash prefix |
| Direct publish to Redis pub/sub after DB commit | Simple, low latency | Crash between commit and publish can drop a live SSE event | Add transactional outbox table |
| Straight-line distance × 1.3 at 6 m/s ETA | No external routing API cost or latency | Ignores traffic, roads, and turn restrictions | Plug in a road-routing engine (OSRM / Google Routes) |
| Client-supplied item prices | Fast MVP without menu CRUD | Not tamper-proof for real billing | Add menu catalogue & server-side price lookup |
| Fixed-window Redis rate limit | 2-command `INCR` + `EXPIRE` | Allows short bursts across minute boundaries | Switch to sliding window or token bucket |
| Rule-based delay classification + constrained tool (`get_order_status`) | Zero hallucinated statuses or cross-user leaks | Limited conversational flexibility | Keep raw `data` authoritative while expanding read-only tools |
| Refund flagging (`REFUND_DUE`) | Safe state tracking without payment side effects | Refunds are not auto-issued | Add refund worker & provider reconciliation |

---

## Next
Menu catalogue, road-distance ETA, automated refunds, transactional outbox for events, metrics.

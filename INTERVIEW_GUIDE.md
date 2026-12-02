# CommerceFlow — Engineering & System Design Interview Guide

This guide documents the architecture, database concurrency design, idempotency, caching strategy, BullMQ background worker + DLQ, WebSocket order tracking, trade-offs, and 26 interview questions with answers grounded in `commerceflow-platform`.

---

## 1. Architecture & Request Lifecycle

### Core Modules
- **API & Auth (`backend/src/app.ts`, `backend/src/middleware/auth.ts`, `backend/src/middleware/rateLimit.ts`)**: Express 4 + Helmet + CORS + Pino structured JSON logging + JWT RBAC (`customer`, `seller`, `admin`) + Redis sliding-window rate limiting.
- **Catalog, Search & Recommendations (`backend/src/routes/products.ts`)**: PostgreSQL generated `tsvector` GIN full-text index (`setweight` on name/category/description), paginated filtering, Redis catalog caching (`X-Cache: HIT|MISS`) with prefix invalidation on mutations, and co-purchase + category similarity SQL recommendations.
- **Transaction-Safe Checkout & Idempotency (`backend/src/services/orderService.ts`)**:
  1. Merges and sorts requested `productId`s lexicographically to guarantee deadlock-free lock acquisition order.
  2. Opens a PostgreSQL transaction (`BEGIN`), locks `idempotency_keys` (`FOR UPDATE`), and returns the stored response immediately if the `Idempotency-Key` matches the SHA-256 request payload hash (or returns `409 Conflict` on hash mismatch).
  3. Locks involved `products` rows (`ORDER BY id ASC FOR UPDATE`), verifies `stock_quantity >= quantity`, atomically decrements stock, creates `orders` + `order_items` + `order_events`, clears purchased cart items, stores the idempotency record, and commits.
- **State Machine & Real-Time WebSockets (`backend/src/services/orderStateMachine.ts`, `backend/src/websocket/wsServer.ts`)**: Enforces valid transitions (`PENDING_PAYMENT -> PAID -> CONFIRMED -> PACKED -> SHIPPED -> DELIVERED`, plus `CANCELLED` restoring stock atomically) and pushes `ORDER_UPDATE` frames to authenticated subscribed sockets.
- **Background Worker & DLQ (`backend/src/workers/orderWorker.ts`, `backend/src/services/queue.ts`)**: BullMQ `order-events` queue with 3 exponential-backoff attempts (`500ms` base); permanently failed jobs persist into `dead_letter_jobs` for admin inspection.

---

## 2. Architectural Trade-Offs

- **Monolithic Modular API + Embedded/Separate Worker vs. Microservices**:
  - *Choice*: One modular Express TypeScript codebase that can run the BullMQ worker either embedded (`EMBEDDED_WORKER=true` for free-tier single-container hosting) or as a standalone worker process (`npm run worker`).
  - *Why*: Avoids distributed-transaction complexity (2PC/Saga across separate product & order DBs) while preserving clean async decoupling for background fulfillment.
- **PostgreSQL Row-Level Locking (`SELECT ... FOR UPDATE`) vs. Redis Distributed Lock (Redlock)**:
  - *Choice*: PostgreSQL pessimistic row locking inside the ACID checkout transaction.
  - *Why*: Inventory is already stored in PostgreSQL; locking inside the same transaction guarantees zero drift between lock state and committed stock without clock-skew or split-brain lease risks.
- **Integer Paise (`price_paise`) vs. Floating-Point Currency**:
  - *Choice*: Store all prices and totals as `INTEGER`/`BIGINT` paise.
  - *Why*: Eliminates IEEE-754 floating-point rounding bugs (`0.1 + 0.2 !== 0.3`) in financial totals.

---

## 3. 26 Technical Interview Questions & Answers

1. **Q: How do you guarantee inventory can never be oversold under concurrent flash-sale traffic?**
   A: `checkoutOrder` runs inside `BEGIN ... COMMIT` and locks the target product rows with `SELECT ... FROM products WHERE id = ANY($1) ORDER BY id ASC FOR UPDATE` before checking `stock_quantity < item.quantity` and executing `UPDATE products SET stock_quantity = stock_quantity - $1 WHERE id = $2 AND stock_quantity >= $1`.
2. **Q: Why sort `productId`s before `SELECT ... FOR UPDATE`?**
   A: If Transaction A buys `[SKU-1, SKU-2]` and Transaction B buys `[SKU-2, SKU-1]`, unsorted locking can cause a cyclic deadlock. Sorting `productId`s ascending enforces a global lock acquisition order, preventing deadlocks.
3. **Q: How does your Idempotent Order API handle retries vs. conflicting payloads?**
   A: The `Idempotency-Key` + `user_id` primary key in `idempotency_keys` is locked (`FOR UPDATE`) inside the checkout transaction. Identical `(key, request_hash)` replays return the saved `201` order JSON without re-running stock updates; reusing a key with a different `request_hash` returns `409 Conflict`.
4. **Q: Why store `idempotency_keys` inside PostgreSQL instead of only Redis?**
   A: Storing the idempotency record inside the same PostgreSQL transaction as the order insert and stock decrement guarantees atomicity—if the checkout rolls back, no stale idempotency record exists; if it commits, the record is durable.
5. **Q: Explain your Redis caching and invalidation strategy for the catalog.**
   A: Catalog queries hash `(q, category, minPrice, maxPrice, inStockOnly, page, limit)` into `cf:catalog:<hash>` with a 45s TTL (`X-Cache: HIT|MISS`). Any checkout commit, order cancellation restock, product creation, or seller inventory update invalidates `cf:catalog:*` immediately.
6. **Q: Why can short-TTL catalog caching tolerate brief staleness while checkout never reads stock from cache?**
   A: Catalog browsing only needs eventual consistency (and is invalidated on writes), whereas checkout always reads and locks authoritative `stock_quantity` inside PostgreSQL.
7. **Q: How does your order status state machine prevent invalid transitions?**
   A: `ALLOWED_TRANSITIONS` defines a strict DAG (`PAID -> CONFIRMED | CANCELLED`, `CONFIRMED -> PACKED | CANCELLED`, `PACKED -> SHIPPED`, `SHIPPED -> DELIVERED`). Attempting to jump or modify terminal states (`DELIVERED`, `CANCELLED`) throws `409 Conflict`.
8. **Q: What happens to inventory when a customer cancels a `PAID` or `CONFIRMED` order?**
   A: Inside `transitionOrderStatus`'s transaction, if `targetStatus === "CANCELLED"`, all `order_items` for that order are read in sorted `product_id` order and `stock_quantity` is incremented atomically before committing and invalidating catalog caches.
9. **Q: How are WebSocket connections authenticated and authorized?**
   A: The `ws` server at `/ws` verifies the JWT query parameter (`?token=...`) on handshake, closing unauthorized sockets with code `4001`. `broadcastOrderUpdate` sends `ORDER_UPDATE` frames only to the owning customer or `admin`/`seller` staff.
10. **Q: Why use BullMQ on top of Redis instead of `setTimeout` or fire-and-forget promises?**
    A: In-process promises are lost if the Node process restarts. BullMQ persists jobs in Redis, retries transient downstream errors with exponential backoff (`attempts: 3`, `delay: 500ms`), and tracks failure state reliably.
11. **Q: How does dead-letter handling work in CommerceFlow?**
    A: When `orderWorker`'s `failed` listener detects `job.attemptsMade >= maxAttempts`, it inserts the job metadata, JSON payload, attempt count, and error message into `dead_letter_jobs` for admin triage via `GET /api/orders/admin/dlq`.
12. **Q: Why store money in `price_paise` integers rather than `FLOAT` or `NUMERIC`?**
    A: Integer paise arithmetic in both PostgreSQL and JavaScript (`Number` safe integers up to `9e15`) avoids floating-point precision drift completely.
13. **Q: How does full-text search work in PostgreSQL without Elasticsearch?**
    A: `products` defines a `GENERATED ALWAYS AS (... setweight(...)) STORED` `tsvector` column indexed with `GIN`, ranking product name matches (`A`) above category (`B`) and description (`C`) via `ts_rank_cd`.
14. **Q: How do product recommendations work without a separate ML service?**
    A: `GET /api/products/:id/recommendations` executes a SQL CTE counting co-occurring `order_items` across past orders (`co_purchase_score`) and falls back to same-category + nearest-price in-stock items.
15. **Q: How do you prevent sellers from modifying another seller's inventory?**
    A: `PATCH /api/products/:id/inventory` verifies `req.user.role === "seller" && existing.seller_id !== req.user.sub` and rejects unauthorized cross-seller updates with `403 Forbidden`.
16. **Q: Why does self-registration (`POST /api/auth/register`) hardcode `role = 'customer'`?**
    A: Accepting a `role` field from public signup payloads is a classic mass-assignment privilege-escalation vulnerability (OWASP API3/API5).
17. **Q: How does sliding-window rate limiting work in Redis?**
    A: A Redis pipeline removes timestamps older than `now - windowSeconds` (`ZREMRANGEBYSCORE`), checks cardinality (`ZCARD`), appends the current timestamp (`ZADD`), and sets TTL (`EXPIRE`).
18. **Q: What happens if Redis is unavailable during local testing or degraded operation?**
    A: `CacheService` gracefully falls back to an in-memory TTL map for caching and rate limiting while `/health` reports `redis: "fallback"`, keeping PostgreSQL transactions operational.
19. **Q: How did you verify the concurrency safety of checkout?**
    A: `tests/commerceflow.test.ts` creates a SKU with `stockQuantity: 5` and launches 25 simultaneous `Promise.all` HTTP checkout requests, verifying exactly 5 HTTP 201s, 20 HTTP 409s, and `stock_quantity === 0`.
20. **Q: Why use `helmet()` and Zod validation on every route?**
    A: `helmet()` enforces baseline HTTP security headers (XSS/MIME/frame protection), and Zod rejects malformed UUIDs, negative prices/quantities, and oversized strings with `400 Bad Request` before touching SQL.
21. **Q: What is the trade-off of `OFFSET`-based pagination on `GET /api/products`?**
    A: Offset pagination is simple for UI page numbers on catalogs under ~100k SKUs, though deep offsets (`OFFSET 50000`) scan skipped rows; keyset/cursor pagination would be the next step for multi-million SKU catalogs.
22. **Q: Why keep `order_events` as an append-only audit table alongside `orders.status`?**
    A: `orders.status` enables fast indexed current-state queries, while `order_events` preserves full transition history (`from_status`, `to_status`, `actor_id`, `note`, `created_at`) for timeline rendering and auditing.
23. **Q: How do you handle `CORS` and WebSocket origin security?**
    A: `cors({ origin: env.corsOrigins })` restricts browser cross-origin API calls to allowlisted frontend origins, and WebSockets require a valid signed JWT.
24. **Q: Why use `pino` structured JSON logging with `X-Request-ID`?**
    A: JSON logs with `requestId`, `method`, `path`, `statusCode`, and `durationMs` can be ingested directly by centralized log analyzers (like SentinelOps or Datadog/ELK) for latency and error tracing.
25. **Q: What would you change first to scale CommerceFlow to 10x traffic?**
    A: Separate read replicas for catalog search, move `EMBEDDED_WORKER` to dedicated horizontally scaled BullMQ worker containers, and add Redis Pub/Sub adapter to `wsServer` so WebSocket broadcasts fan out across multiple API replicas.
26. **Q: How does `load_test.mjs` measure throughput and tail latency?**
    A: It spawns `CONCURRENCY` async workers pulling from a shared `TOTAL_REQUESTS` counter, measures per-request wall latency with `performance.now()`, and computes RPS plus `p50`, `p95`, and `p99` percentiles.

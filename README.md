# CommerceFlow — Real-Time Commerce & Inventory Management Platform

CommerceFlow is a production-style full-stack e-commerce and inventory platform built to demonstrate **ACID concurrency safety**, **idempotent order APIs**, **Redis catalog caching & invalidation**, **BullMQ background workers with dead-letter handling**, and **real-time WebSocket order tracking**.

> **Live Demo Status:** Pending deployment authorization (see [Deployment Instructions](#deployment-instructions) — ready for Vercel + Render deployment).
> **Repository:** [https://github.com/Kushme-1113/commerceflow-platform](https://github.com/Kushme-1113/commerceflow-platform)

---

## Problem Statement

High-concurrency e-commerce checkouts suffer from overselling race conditions, duplicate charges on client retries, stale inventory caches, and synchronous bottlenecks during order fulfillment. CommerceFlow solves these cleanly using PostgreSQL row-level locking (`SELECT ... FOR UPDATE`), transactional idempotency keys, Redis prefix invalidation, BullMQ background retries + DLQ, and WebSocket event pushes.

---

## Key Features

- **Role-Based Access Control:** `customer`, `seller`, and `admin` roles enforced across API endpoints and WebSocket rooms.
- **Indexed Search, Filtering & Pagination:** PostgreSQL generated weighted `tsvector` + GIN index (`A`: name, `B`: category, `C`: description) with price/stock filters.
- **Transaction-Safe Concurrency Control:** `checkoutOrder` sorts SKUs deterministically and executes `SELECT ... FOR UPDATE` inside `BEGIN ... COMMIT` so concurrent flash-sale checkouts never oversell stock or deadlock.
- **Idempotent Checkout API:** `Idempotency-Key` + SHA-256 request hash stored atomically in PostgreSQL `idempotency_keys`; safe replay returns original `201` order while conflicting payloads return `409`.
- **Order Status State Machine:** Enforces `PENDING_PAYMENT -> PAID -> CONFIRMED -> PACKED -> SHIPPED -> DELIVERED` and atomic stock restoration on `CANCELLED`.
- **Real-Time WebSockets (`ws`):** Authenticated `/ws` endpoint streams `ORDER_UPDATE` transitions live to customers and staff.
- **Redis Caching & Sliding-Window Rate Limiting:** Catalog & recommendation responses cached in Redis (`X-Cache: HIT|MISS`) and invalidated on stock mutations; Redis sorted-set sliding-window rate limiter on auth and checkout.
- **BullMQ Worker & Dead-Letter Queue:** Background `order-events` worker retries transient failures (3 exponential-backoff attempts) and persists permanently failed jobs into `dead_letter_jobs`.
- **Co-Purchase Recommendations & Analytics:** SQL co-purchase affinity + category similarity recommendations; seller/admin revenue, order breakdown, and low-stock analytics.

---

## Technology Stack

| Layer | Technologies |
| :--- | :--- |
| **Frontend** | Next.js 15 (App Router), React 19, TypeScript, Tailwind CSS v4 |
| **Backend** | Node.js 22, Express.js, TypeScript, Zod, Pino, Helmet, `ws`, BullMQ |
| **Data & Cache** | PostgreSQL 16 (GIN `tsvector`, row-level locking), Redis 7 (`ioredis`) |
| **Testing & CI** | Jest + Supertest, Playwright E2E, Load test runner, Docker Compose, GitHub Actions |

---

## Architecture Diagram

```mermaid
flowchart LR
    UI[Next.js Storefront & Admin UI] -->|REST + JWT| API[Express API + Zod + Rate Limiter]
    UI <-->|WS /ws?token=...| WS[WebSocket Server]
    API -->|SELECT FOR UPDATE| PG[(PostgreSQL 16)]
    API -->|Cache + Rate Limit| RD[(Redis 7)]
    API -->|Enqueue Job| BQ[BullMQ order-events]
    BQ --> WK[Background Worker]
    WK -->|Max Retries Exceeded| DLQ[(dead_letter_jobs)]
```

## Database ER Diagram

```mermaid
erDiagram
    USERS ||--o{ PRODUCTS : sells
    USERS ||--o{ CART_ITEMS : holds
    USERS ||--o{ ORDERS : places
    ORDERS ||--o{ ORDER_ITEMS : contains
    ORDERS ||--o{ ORDER_EVENTS : logs
    PRODUCTS ||--o{ ORDER_ITEMS : ordered_in
    USERS ||--o{ IDEMPOTENCY_KEYS : scopes
```

---

## Screenshots (Actual Working Application)

| Storefront Catalog & Search | Cart & Idempotent Checkout |
| :---: | :---: |
| ![Catalog](docs/screenshots/01-catalog.png) | ![Cart Checkout](docs/screenshots/02-cart-checkout.png) |

| Real-Time WebSocket Order Tracking | Admin Analytics & Inventory Console |
| :---: | :---: |
| ![Live Orders](docs/screenshots/03-live-orders.png) | ![Admin Console](docs/screenshots/04-admin-analytics.png) |

| Mobile Responsive Storefront (390px) |
| :---: |
| ![Mobile Catalog](docs/screenshots/05-mobile-catalog.png) |

---

## Local Setup Instructions

```bash
git clone https://github.com/Kushme-1113/commerceflow-platform.git
cd commerceflow-platform
cp .env.example .env

# Start PostgreSQL + Redis
docker compose up -d postgres redis

# Backend
cd backend
npm ci
DATABASE_URL="postgresql://commerce:commerce_dev_password@127.0.0.1:55433/commerceflow" \
REDIS_URL="redis://127.0.0.1:56380" \
npm run migrate && npm run seed && EMBEDDED_WORKER=true npm run dev

# Frontend (new terminal)
cd frontend
npm ci
NEXT_PUBLIC_API_URL=http://127.0.0.1:4000 NEXT_PUBLIC_WS_URL=ws://127.0.0.1:4000/ws npm run dev
```

Demo accounts (password `CommerceDemo#2026`):
- Customer: `customer@commerceflow.dev`
- Seller: `seller@commerceflow.dev`
- Admin: `admin@commerceflow.dev`

---

## Environment Variables

| Variable | Description | Default / Example |
| :--- | :--- | :--- |
| `PORT` | Express API & WebSocket port | `4000` |
| `DATABASE_URL` | PostgreSQL connection string | `postgresql://commerce:commerce_dev_password@localhost:5432/commerceflow` |
| `REDIS_URL` | Redis connection string | `redis://localhost:6379` |
| `JWT_SECRET` | JWT signing secret (>= 32 bytes) | Change in production |
| `CORS_ORIGINS` | Allowed frontend origins | `http://localhost:3001` |
| `EMBEDDED_WORKER` | Run BullMQ worker inside API process | `true` |
| `NEXT_PUBLIC_API_URL` | Backend REST URL | `http://localhost:4000` |
| `NEXT_PUBLIC_WS_URL` | Backend WebSocket URL | `ws://localhost:4000/ws` |

---

## API Documentation

Live OpenAPI 3.1 JSON specification is served at `GET /api/docs`, and readiness probe at `GET /health`.
Key endpoints: `POST /api/auth/login`, `GET /api/products`, `GET /api/products/:id/recommendations`, `PATCH /api/products/:id/inventory`, `PUT /api/cart`, `POST /api/orders/checkout` (`Idempotency-Key`), `PATCH /api/orders/:id/status`, `GET /api/orders/admin/dlq`, `GET /api/admin/analytics`.

---

## Testing, Concurrency Verification & Load Benchmark

- **Jest Integration & Concurrency Suite (`npm test`)**: **6 / 6 passed** in 6.07s:
  - RBAC enforcement (`customer` blocked from seller/admin routes with `403`).
  - Redis catalog caching (`X-Cache: MISS -> HIT`) and invalidation (`MISS` after inventory mutation).
  - Idempotent checkout (`replayed: true`, zero duplicate stock deduction, `409` on key/payload conflict).
  - **Concurrency oversell test**: **25 simultaneous `Promise.all` checkout calls against `stockQuantity = 5`** yielded **exactly 5 HTTP 201 successes, 20 HTTP 409 conflicts, and final stock = `0`**.
  - State machine & WebSocket test: verified live `ORDER_UPDATE` pushes, invalid jump rejection (`409`), and stock restoration on `CANCELLED`.
  - BullMQ Dead-Letter Queue test: verified exhausted retries persist into `dead_letter_jobs`.
- **Load Test (`node backend/scripts/load_test.mjs`)**:
  - **Conditions**: Local macOS (Apple Silicon), Node.js compiled `dist/index.js`, Docker PostgreSQL 16 + Redis 7 (`GET /api/products?page=1&limit=12`, Redis warm cache).
  - **Parameters**: `CONCURRENCY=20`, `TOTAL_REQUESTS=400`.
  - **Measured Results**: **2,385.7 RPS**, **0 errors**, **p50 = 3.10 ms**, **p95 = 32.72 ms**, **p99 = 35.12 ms** (`0.17s` total).
- **Frontend & Playwright E2E**: `tsc --noEmit` (0 errors), `eslint` (0 errors), `next build` (passed), Playwright E2E **1 / 1 passed** in 1.8s (including 390px mobile responsiveness).

---

## Deployment Instructions

1. Provision PostgreSQL (Neon/Supabase) and Redis (Upstash).
2. Deploy `backend/` on Render using `render.yaml` (`EMBEDDED_WORKER=true`).
3. Deploy `frontend/` on Vercel (`frontend/vercel.json`) setting `NEXT_PUBLIC_API_URL` and `NEXT_PUBLIC_WS_URL`.

---

## Security Considerations, Limitations & Future Improvements

- **Security**: Helmet headers, Zod input validation, bcrypt password hashing, hardcoded `customer` role on public registration, seller ownership checks, sliding-window Redis rate limiting, and authenticated WebSockets.
- **Limitations & Future Work**: Payment uses a simulated test-mode authorization reference (`TESTPAY_*`); adding Stripe test-mode webhooks and a Redis Pub/Sub adapter for multi-replica WebSocket fan-out are natural next steps.
- **Guides**: See [INTERVIEW_GUIDE.md](INTERVIEW_GUIDE.md) and [LEARNING_CHECKLIST.md](LEARNING_CHECKLIST.md).
- **License**: [MIT](LICENSE)

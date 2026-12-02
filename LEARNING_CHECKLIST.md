# CommerceFlow — Hands-On Learning Checklist

- [ ] Read `backend/src/db/migrations/001_init.sql` and trace `products`, `orders`, `order_items`, `order_events`, `idempotency_keys`, and `dead_letter_jobs`.
- [ ] Step through `checkoutOrder` in `backend/src/services/orderService.ts` and explain why `ORDER BY id ASC FOR UPDATE` prevents deadlocks.
- [ ] Run `npm test` in `backend/` and inspect the 25-concurrent-checkout test logs showing 5 `201`s and 20 `409`s.
- [ ] Curl `GET /api/products?limit=6` twice and verify `X-Cache: MISS` then `X-Cache: HIT`, then update stock and confirm `X-Cache: MISS`.
- [ ] Run `node backend/scripts/load_test.mjs` and inspect how `p50`, `p95`, `p99`, and `RPS` shift with `CONCURRENCY=5` vs `CONCURRENCY=40`.
- [ ] Demo the full UI flow: Browse catalog -> Customer Demo checkout -> Live WebSocket tracking -> Admin Demo advance order status -> Inventory update.

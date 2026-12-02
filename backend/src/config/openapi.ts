export const openApiSpec = {
  openapi: "3.1.0",
  info: {
    title: "CommerceFlow Real-Time Commerce & Inventory API",
    version: "1.0.0",
    description:
      "Transaction-safe checkout with PostgreSQL row-level locking, idempotent orders, Redis caching, BullMQ worker + DLQ, and WebSocket live order tracking.",
  },
  paths: {
    "/health": { get: { summary: "Readiness probe (PostgreSQL + Redis)" } },
    "/api/auth/register": { post: { summary: "Register customer account" } },
    "/api/auth/login": { post: { summary: "Authenticate and issue JWT" } },
    "/api/products": {
      get: { summary: "Paginated indexed product search with Redis cache" },
      post: { summary: "Create SKU (seller/admin)" },
    },
    "/api/products/{id}/recommendations": { get: { summary: "Co-purchase & category recommendations" } },
    "/api/products/{id}/inventory": { patch: { summary: "Update SKU stock & invalidate cache" } },
    "/api/cart": { get: { summary: "Get cart" }, put: { summary: "Upsert cart item" } },
    "/api/orders/checkout": {
      post: { summary: "Idempotent, transaction-safe checkout with SELECT FOR UPDATE reservation" },
    },
    "/api/orders/{id}/status": { patch: { summary: "Order state machine transition + WebSocket broadcast" } },
    "/api/orders/admin/dlq": { get: { summary: "Inspect dead-letter jobs (admin)" } },
    "/api/admin/analytics": { get: { summary: "Sales, status breakdown, and low-stock analytics" } },
  },
};

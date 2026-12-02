import http from "node:http";
import request from "supertest";
import { WebSocket } from "ws";
import { createApp } from "../src/app.js";
import { runMigrations } from "../src/db/migrate.js";
import { seedDatabase } from "../src/db/seed.js";
import { pool } from "../src/db/pool.js";
import { cacheService } from "../src/services/cache.js";
import { closeQueue } from "../src/services/queue.js";
import { attachWebSocketServer } from "../src/websocket/wsServer.js";
import { startOrderWorker } from "../src/workers/orderWorker.js";

let server: http.Server;
let baseUrl: string;
let wsUrl: string;
let worker: ReturnType<typeof startOrderWorker>;

async function loginAs(email: string) {
  const res = await request(baseUrl)
    .post("/api/auth/login")
    .send({ email, password: "CommerceDemo#2026" });
  expect(res.status).toBe(200);
  return res.body.accessToken as string;
}

beforeAll(async () => {
  await runMigrations();
  await seedDatabase();
  const app = createApp();
  server = http.createServer(app);
  attachWebSocketServer(server);
  worker = startOrderWorker();
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", () => resolve());
  });
  const addr = server.address() as { port: number };
  baseUrl = `http://127.0.0.1:${addr.port}`;
  wsUrl = `ws://127.0.0.1:${addr.port}/ws`;
});

afterAll(async () => {
  await worker?.close().catch(() => {});
  await closeQueue();
  await cacheService.close();
  await new Promise<void>((resolve) => server.close(() => resolve()));
  await pool.end();
});

describe("CommerceFlow Platform Integration, Concurrency & State Machine Tests", () => {
  it("enforces RBAC across customer, seller, and admin endpoints", async () => {
    const customerToken = await loginAs("customer@commerceflow.dev");
    const sellerToken = await loginAs("seller@commerceflow.dev");

    const analyticsBlocked = await request(baseUrl)
      .get("/api/admin/analytics")
      .set("Authorization", `Bearer ${customerToken}`);
    expect(analyticsBlocked.status).toBe(403);

    const createBlocked = await request(baseUrl)
      .post("/api/products")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        sku: "UNAUTH-01",
        name: "Unauthorized",
        description: "Should fail",
        category: "Test",
        pricePaise: 1000,
        stockQuantity: 1,
      });
    expect(createBlocked.status).toBe(403);

    const analyticsOk = await request(baseUrl)
      .get("/api/admin/analytics")
      .set("Authorization", `Bearer ${sellerToken}`);
    expect(analyticsOk.status).toBe(200);
  });

  it("caches catalog responses in Redis and invalidates on inventory update", async () => {
    await cacheService.invalidatePrefix("cf:catalog:");
    const sellerToken = await loginAs("seller@commerceflow.dev");

    const first = await request(baseUrl).get("/api/products?limit=6");
    expect(first.status).toBe(200);
    expect(first.headers["x-cache"]).toBe("MISS");

    const second = await request(baseUrl).get("/api/products?limit=6");
    expect(second.status).toBe(200);
    expect(second.headers["x-cache"]).toBe("HIT");

    const prod = first.body.items[0];
    const upd = await request(baseUrl)
      .patch(`/api/products/${prod.id}/inventory`)
      .set("Authorization", `Bearer ${sellerToken}`)
      .send({ stockQuantity: prod.stock_quantity });
    expect(upd.status).toBe(200);

    const third = await request(baseUrl).get("/api/products?limit=6");
    expect(third.headers["x-cache"]).toBe("MISS");
  });

  it("guarantees idempotent checkout and rejects conflicting payload reuse", async () => {
    const customerToken = await loginAs("customer@commerceflow.dev");
    const sellerToken = await loginAs("seller@commerceflow.dev");

    const sku = `IDEM-${Date.now()}`;
    const prodRes = await request(baseUrl)
      .post("/api/products")
      .set("Authorization", `Bearer ${sellerToken}`)
      .send({
        sku,
        name: "Idempotency Test Router",
        description: "Wi-Fi 7 router for idempotency verification",
        category: "Networking",
        pricePaise: 500000,
        stockQuantity: 10,
      });
    expect(prodRes.status).toBe(201);
    const productId = prodRes.body.product.id;

    const idemKey = `key-${Date.now()}`;
    const body = {
      items: [{ productId, quantity: 2 }],
      shippingAddress: "42 NIT Raipur Campus Road, Raipur",
    };

    const r1 = await request(baseUrl)
      .post("/api/orders/checkout")
      .set("Authorization", `Bearer ${customerToken}`)
      .set("Idempotency-Key", idemKey)
      .send(body);
    expect(r1.status).toBe(201);
    expect(r1.body.replayed).toBe(false);

    // Replay returns identical response without decrementing stock again
    const r2 = await request(baseUrl)
      .post("/api/orders/checkout")
      .set("Authorization", `Bearer ${customerToken}`)
      .set("Idempotency-Key", idemKey)
      .send(body);
    expect(r2.status).toBe(201);
    expect(r2.body.replayed).toBe(true);
    expect(r2.body.order.id).toBe(r1.body.order.id);

    const stockRow = await pool.query(`SELECT stock_quantity FROM products WHERE id = $1`, [productId]);
    expect(stockRow.rows[0].stock_quantity).toBe(8);

    // Same key with modified quantity returns 409
    const conflict = await request(baseUrl)
      .post("/api/orders/checkout")
      .set("Authorization", `Bearer ${customerToken}`)
      .set("Idempotency-Key", idemKey)
      .send({ ...body, items: [{ productId, quantity: 3 }] });
    expect(conflict.status).toBe(409);
  });

  it("prevents overselling under 25 concurrent checkout requests against stock=5", async () => {
    const customerToken = await loginAs("customer2@commerceflow.dev");
    const sellerToken = await loginAs("seller@commerceflow.dev");

    const sku = `CONC-${Date.now()}`;
    const created = await request(baseUrl)
      .post("/api/products")
      .set("Authorization", `Bearer ${sellerToken}`)
      .send({
        sku,
        name: "Limited Flash Sale GPU",
        description: "Limited stock concurrency test item",
        category: "Hardware",
        pricePaise: 2999900,
        stockQuantity: 5,
      });
    expect(created.status).toBe(201);
    const productId = created.body.product.id;

    // Fire 25 parallel checkout calls simultaneously
    const responses = await Promise.all(
      Array.from({ length: 25 }, (_, i) =>
        request(baseUrl)
          .post("/api/orders/checkout")
          .set("Authorization", `Bearer ${customerToken}`)
          .set("Idempotency-Key", `conc-${sku}-${i}`)
          .send({
            items: [{ productId, quantity: 1 }],
            shippingAddress: `Sector ${i}, Raipur 492010`,
          })
      )
    );

    const successes = responses.filter((r) => r.status === 201);
    const conflicts = responses.filter((r) => r.status === 409);

    expect(successes).toHaveLength(5);
    expect(conflicts).toHaveLength(20);

    const dbStock = await pool.query(`SELECT stock_quantity FROM products WHERE id = $1`, [productId]);
    expect(dbStock.rows[0].stock_quantity).toBe(0);
  });

  it("enforces order state machine, restores stock on cancel, and pushes WebSocket updates", async () => {
    const customerToken = await loginAs("customer@commerceflow.dev");
    const adminToken = await loginAs("admin@commerceflow.dev");
    const sellerToken = await loginAs("seller@commerceflow.dev");

    const sku = `WS-${Date.now()}`;
    const prod = await request(baseUrl)
      .post("/api/products")
      .set("Authorization", `Bearer ${sellerToken}`)
      .send({
        sku,
        name: "WebSocket Tracked Monitor",
        description: "Order state machine and WS test SKU",
        category: "Displays",
        pricePaise: 1500000,
        stockQuantity: 4,
      });
    const productId = prod.body.product.id;

    const checkout = await request(baseUrl)
      .post("/api/orders/checkout")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        items: [{ productId, quantity: 1 }],
        shippingAddress: "Hostel H, NIT Raipur",
      });
    expect(checkout.status).toBe(201);
    const orderId = checkout.body.order.id;

    const wsEvents: Array<{ type: string; status?: string }> = [];
    const ws = new WebSocket(`${wsUrl}?token=${customerToken}`);
    await new Promise<void>((resolve) => {
      ws.on("open", () => {
        ws.send(JSON.stringify({ type: "SUBSCRIBE_ORDER", orderId }));
        resolve();
      });
    });
    ws.on("message", (buf) => {
      wsEvents.push(JSON.parse(buf.toString()));
    });

    const confirmRes = await request(baseUrl)
      .patch(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "CONFIRMED", note: "Warehouse verified" });
    expect(confirmRes.status).toBe(200);

    // Invalid jump CONFIRMED -> DELIVERED skipped PACKED/SHIPPED
    const badJump = await request(baseUrl)
      .patch(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${adminToken}`)
      .send({ status: "DELIVERED" });
    expect(badJump.status).toBe(409);

    // Customer cancels CONFIRMED order -> stock restored from 3 back to 4
    const cancelRes = await request(baseUrl)
      .patch(`/api/orders/${orderId}/status`)
      .set("Authorization", `Bearer ${customerToken}`)
      .send({ status: "CANCELLED", note: "Changed mind" });
    expect(cancelRes.status).toBe(200);

    await new Promise((r) => setTimeout(r, 150));
    ws.close();

    expect(wsEvents.some((e) => e.type === "ORDER_UPDATE" && e.status === "CONFIRMED")).toBe(true);
    expect(wsEvents.some((e) => e.type === "ORDER_UPDATE" && e.status === "CANCELLED")).toBe(true);

    const stockAfterCancel = await pool.query(`SELECT stock_quantity FROM products WHERE id = $1`, [productId]);
    expect(stockAfterCancel.rows[0].stock_quantity).toBe(4);
  });

  it("moves permanently failing background jobs to dead_letter_jobs after retries", async () => {
    const customerToken = await loginAs("customer@commerceflow.dev");
    const adminToken = await loginAs("admin@commerceflow.dev");
    const productsRes = await request(baseUrl).get("/api/products?inStock=true");
    const product = productsRes.body.items[0];

    const checkout = await request(baseUrl)
      .post("/api/orders/checkout")
      .set("Authorization", `Bearer ${customerToken}`)
      .send({
        items: [{ productId: product.id, quantity: 1 }],
        shippingAddress: "DLQ Test Address",
        simulateWorkerFailure: true,
      });
    expect(checkout.status).toBe(201);

    // Wait for BullMQ 3 exponential backoff attempts (~0.5s + 1s)
    await new Promise((r) => setTimeout(r, 3000));

    const dlq = await request(baseUrl)
      .get("/api/orders/admin/dlq")
      .set("Authorization", `Bearer ${adminToken}`);
    expect(dlq.status).toBe(200);
    expect(dlq.body.deadLetterJobs.length).toBeGreaterThanOrEqual(1);
  });
});

import crypto from "node:crypto";
import { pool, withTransaction } from "../db/pool.js";
import { cacheService } from "./cache.js";
import { isValidTransition, OrderStatus } from "./orderStateMachine.js";
import { enqueueOrderEvent } from "./queue.js";
import { broadcastOrderUpdate } from "../websocket/wsServer.js";

export interface CheckoutItemInput {
  productId: string;
  quantity: number;
}

export interface CheckoutInput {
  customerId: string;
  items: CheckoutItemInput[];
  shippingAddress: string;
  idempotencyKey?: string;
  simulatePaymentFailure?: boolean;
  simulateWorkerFailure?: boolean;
}

export class HttpError extends Error {
  statusCode: number;
  constructor(statusCode: number, message: string) {
    super(message);
    this.statusCode = statusCode;
  }
}

function hashPayload(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex");
}

export async function checkoutOrder(input: CheckoutInput): Promise<{
  statusCode: number;
  replayed: boolean;
  order: Record<string, unknown>;
}> {
  if (input.items.length === 0) {
    throw new HttpError(400, "Checkout requires at least one item.");
  }

  // Merge duplicate productIds and sort deterministically to prevent PostgreSQL deadlocks under concurrency.
  const mergedMap = new Map<string, number>();
  for (const item of input.items) {
    if (!Number.isInteger(item.quantity) || item.quantity <= 0) {
      throw new HttpError(400, "Quantity must be a positive integer.");
    }
    mergedMap.set(item.productId, (mergedMap.get(item.productId) || 0) + item.quantity);
  }
  const sortedItems = Array.from(mergedMap.entries())
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([productId, quantity]) => ({ productId, quantity }));

  const requestHash = hashPayload({
    items: sortedItems,
    shippingAddress: input.shippingAddress,
  });

  if (input.simulatePaymentFailure) {
    throw new HttpError(402, "Simulated test-mode payment declined.");
  }

  const result = await withTransaction(async (client) => {
    if (input.idempotencyKey) {
      const existing = await client.query<{
        request_hash: string;
        status_code: number;
        response_body: Record<string, unknown>;
      }>(
        `SELECT request_hash, status_code, response_body
         FROM idempotency_keys
         WHERE idempotency_key = $1 AND user_id = $2
         FOR UPDATE`,
        [input.idempotencyKey, input.customerId]
      );
      if (existing.rows.length > 0) {
        const rec = existing.rows[0];
        if (rec.request_hash !== requestHash) {
          throw new HttpError(409, "Idempotency-Key reused with different checkout payload.");
        }
        return {
          statusCode: rec.status_code,
          replayed: true,
          order: rec.response_body,
          customerId: input.customerId,
          orderId: String(rec.response_body.id),
        };
      }
    }

    const productIds = sortedItems.map((i) => i.productId);
    // Lock all involved product rows in sorted ID order to guarantee deadlock-free atomic reservation
    const lockedProducts = await client.query<{
      id: string;
      seller_id: string;
      name: string;
      price_paise: number;
      stock_quantity: number;
      is_active: boolean;
    }>(
      `SELECT id, seller_id, name, price_paise, stock_quantity, is_active
       FROM products
       WHERE id = ANY($1::uuid[])
       ORDER BY id ASC
       FOR UPDATE`,
      [productIds]
    );

    const productMap = new Map(lockedProducts.rows.map((r) => [r.id, r]));
    let totalPaise = 0;

    for (const item of sortedItems) {
      const prod = productMap.get(item.productId);
      if (!prod || !prod.is_active) {
        throw new HttpError(404, `Product ${item.productId} not found or inactive.`);
      }
      if (prod.stock_quantity < item.quantity) {
        throw new HttpError(
          409,
          `Insufficient stock for '${prod.name}': requested ${item.quantity}, available ${prod.stock_quantity}.`
        );
      }
      totalPaise += prod.price_paise * item.quantity;
    }

    for (const item of sortedItems) {
      const upd = await client.query(
        `UPDATE products
         SET stock_quantity = stock_quantity - $1, updated_at = NOW()
         WHERE id = $2 AND stock_quantity >= $1
         RETURNING stock_quantity`,
        [item.quantity, item.productId]
      );
      if (upd.rowCount !== 1) {
        throw new HttpError(409, "Concurrent inventory reservation conflict.");
      }
    }

    const paymentRef = `TESTPAY_${crypto.randomBytes(6).toString("hex").toUpperCase()}`;
    const orderRes = await client.query<Record<string, unknown>>(
      `INSERT INTO orders (customer_id, status, total_paise, payment_ref, shipping_address, idempotency_key)
       VALUES ($1, 'PAID', $2, $3, $4, $5)
       RETURNING id, customer_id, status, total_paise, payment_ref, shipping_address, created_at, updated_at`,
      [input.customerId, totalPaise, paymentRef, input.shippingAddress.trim(), input.idempotencyKey || null]
    );
    const order = orderRes.rows[0];

    for (const item of sortedItems) {
      const prod = productMap.get(item.productId)!;
      await client.query(
        `INSERT INTO order_items (order_id, product_id, seller_id, quantity, unit_price_paise)
         VALUES ($1, $2, $3, $4, $5)`,
        [order.id, item.productId, prod.seller_id, item.quantity, prod.price_paise]
      );
    }

    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, note)
       VALUES ($1, 'PENDING_PAYMENT', 'PAID', $2, $3)`,
      [order.id, input.customerId, `Test-mode payment authorized (${paymentRef})`]
    );

    // Clear customer cart items included in checkout
    await client.query(`DELETE FROM cart_items WHERE user_id = $1 AND product_id = ANY($2::uuid[])`, [
      input.customerId,
      productIds,
    ]);

    const responseBody = { ...order, items: sortedItems };
    if (input.idempotencyKey) {
      await client.query(
        `INSERT INTO idempotency_keys (idempotency_key, user_id, request_hash, status_code, response_body)
         VALUES ($1, $2, $3, 201, $4::jsonb)`,
        [input.idempotencyKey, input.customerId, requestHash, JSON.stringify(responseBody)]
      );
    }

    return {
      statusCode: 201,
      replayed: false,
      order: responseBody,
      customerId: input.customerId,
      orderId: String(order.id),
    };
  });

  if (!result.replayed) {
    await cacheService.invalidatePrefix("cf:catalog:");
    await cacheService.invalidatePrefix("cf:product:");
    await enqueueOrderEvent({
      orderId: result.orderId,
      customerId: result.customerId,
      eventType: "ORDER_CREATED",
      status: "PAID",
      totalPaise: Number((result.order as Record<string, unknown>).total_paise),
      simulateFailure: input.simulateWorkerFailure,
    });
    broadcastOrderUpdate({
      orderId: result.orderId,
      customerId: result.customerId,
      status: "PAID",
      note: "Payment authorized in test mode",
      updatedAt: new Date().toISOString(),
    });
  }

  return {
    statusCode: result.statusCode,
    replayed: result.replayed,
    order: result.order,
  };
}

export async function transitionOrderStatus(params: {
  orderId: string;
  targetStatus: OrderStatus;
  actorId: string;
  actorRole: string;
  note?: string;
}): Promise<Record<string, unknown>> {
  const updated = await withTransaction(async (client) => {
    const orderRes = await client.query<{
      id: string;
      customer_id: string;
      status: OrderStatus;
    }>(`SELECT id, customer_id, status FROM orders WHERE id = $1 FOR UPDATE`, [params.orderId]);

    if (orderRes.rows.length === 0) {
      throw new HttpError(404, "Order not found.");
    }
    const order = orderRes.rows[0];

    if (params.actorRole === "customer") {
      if (order.customer_id !== params.actorId || params.targetStatus !== "CANCELLED") {
        throw new HttpError(403, "Customers may only cancel their own eligible orders.");
      }
    }

    if (!isValidTransition(order.status, params.targetStatus)) {
      throw new HttpError(
        409,
        `Invalid state transition from ${order.status} to ${params.targetStatus}.`
      );
    }

    // If cancelling, atomically restore reserved product stock
    if (params.targetStatus === "CANCELLED") {
      const itemsRes = await client.query<{ product_id: string; quantity: number }>(
        `SELECT product_id, quantity FROM order_items WHERE order_id = $1 ORDER BY product_id ASC`,
        [params.orderId]
      );
      for (const item of itemsRes.rows) {
        await client.query(
          `UPDATE products SET stock_quantity = stock_quantity + $1, updated_at = NOW() WHERE id = $2`,
          [item.quantity, item.product_id]
        );
      }
    }

    const upd = await client.query<Record<string, unknown>>(
      `UPDATE orders SET status = $1, updated_at = NOW() WHERE id = $2 RETURNING *`,
      [params.targetStatus, params.orderId]
    );
    await client.query(
      `INSERT INTO order_events (order_id, from_status, to_status, actor_id, note)
       VALUES ($1, $2, $3, $4, $5)`,
      [params.orderId, order.status, params.targetStatus, params.actorId, params.note || ""]
    );

    return { row: upd.rows[0], customerId: order.customer_id };
  });

  await cacheService.invalidatePrefix("cf:catalog:");
  await cacheService.invalidatePrefix("cf:product:");
  await enqueueOrderEvent({
    orderId: params.orderId,
    customerId: updated.customerId,
    eventType: "STATUS_CHANGED",
    status: params.targetStatus,
  });
  broadcastOrderUpdate({
    orderId: params.orderId,
    customerId: updated.customerId,
    status: params.targetStatus,
    note: params.note,
    updatedAt: new Date().toISOString(),
  });

  return updated.row;
}

export async function getOrderWithTimeline(orderId: string, actorId: string, actorRole: string) {
  const orderRes = await pool.query<Record<string, unknown>>(`SELECT * FROM orders WHERE id = $1`, [orderId]);
  if (orderRes.rows.length === 0) throw new HttpError(404, "Order not found.");
  const order = orderRes.rows[0];
  if (actorRole === "customer" && order.customer_id !== actorId) {
    throw new HttpError(403, "Access denied.");
  }

  const [itemsRes, eventsRes] = await Promise.all([
    pool.query(
      `SELECT oi.*, p.name AS product_name, p.sku
       FROM order_items oi JOIN products p ON p.id = oi.product_id
       WHERE oi.order_id = $1`,
      [orderId]
    ),
    pool.query(`SELECT * FROM order_events WHERE order_id = $1 ORDER BY created_at ASC`, [orderId]),
  ]);

  return {
    ...order,
    items: itemsRes.rows,
    events: eventsRes.rows,
  };
}

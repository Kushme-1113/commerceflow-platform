import { Router } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { AuthenticatedRequest, requireAuth, requireRole } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rateLimit.js";
import { checkoutOrder, getOrderWithTimeline, HttpError, transitionOrderStatus } from "../services/orderService.js";
import type { OrderStatus } from "../services/orderStateMachine.js";

const router = Router();

const checkoutSchema = z.object({
  items: z
    .array(
      z.object({
        productId: z.string().uuid(),
        quantity: z.number().int().min(1).max(100),
      })
    )
    .min(1),
  shippingAddress: z.string().min(5).max(300),
  simulatePaymentFailure: z.boolean().optional(),
  simulateWorkerFailure: z.boolean().optional(),
});

const statusSchema = z.object({
  status: z.enum(["PENDING_PAYMENT", "PAID", "CONFIRMED", "PACKED", "SHIPPED", "DELIVERED", "CANCELLED"]),
  note: z.string().max(250).optional(),
});

router.get("/", requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const isStaff = req.user!.role === "admin" || req.user!.role === "seller";
    const rows = isStaff
      ? await pool.query(
          `SELECT o.*, u.email AS customer_email
           FROM orders o JOIN users u ON u.id = o.customer_id
           ORDER BY o.created_at DESC LIMIT 50`
        )
      : await pool.query(
          `SELECT * FROM orders WHERE customer_id = $1 ORDER BY created_at DESC LIMIT 50`,
          [req.user!.sub]
        );
    res.json({ orders: rows.rows });
  } catch (err) {
    next(err);
  }
});

router.get("/:id", requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const detail = await getOrderWithTimeline(String(req.params.id), req.user!.sub, req.user!.role);
    res.json({ order: detail });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.post("/checkout", requireAuth, rateLimit("checkout", 60, 60), async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = checkoutSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid checkout payload" });
      return;
    }
    const idempotencyKey = req.header("Idempotency-Key")?.trim() || undefined;
    const result = await checkoutOrder({
      customerId: req.user!.sub,
      items: parsed.data.items,
      shippingAddress: parsed.data.shippingAddress,
      idempotencyKey,
      simulatePaymentFailure: parsed.data.simulatePaymentFailure,
      simulateWorkerFailure: parsed.data.simulateWorkerFailure,
    });
    res.status(result.statusCode).json({
      replayed: result.replayed,
      order: result.order,
    });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.patch("/:id/status", requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = statusSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid order status payload" });
      return;
    }
    const updated = await transitionOrderStatus({
      orderId: String(req.params.id),
      targetStatus: parsed.data.status as OrderStatus,
      actorId: req.user!.sub,
      actorRole: req.user!.role,
      note: parsed.data.note,
    });
    res.json({ order: updated });
  } catch (err) {
    if (err instanceof HttpError) {
      res.status(err.statusCode).json({ error: err.message });
      return;
    }
    next(err);
  }
});

router.get("/admin/dlq", requireAuth, requireRole("admin"), async (_req, res, next) => {
  try {
    const rows = await pool.query(`SELECT * FROM dead_letter_jobs ORDER BY created_at DESC LIMIT 50`);
    res.json({ deadLetterJobs: rows.rows });
  } catch (err) {
    next(err);
  }
});

export default router;

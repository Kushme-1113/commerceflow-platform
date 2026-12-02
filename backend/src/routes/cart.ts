import { Router } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { AuthenticatedRequest, requireAuth } from "../middleware/auth.js";

const router = Router();

const upsertCartSchema = z.object({
  productId: z.string().uuid(),
  quantity: z.number().int().min(1).max(100),
});

router.get("/", requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const rows = await pool.query(
      `SELECT ci.product_id, ci.quantity, p.name, p.sku, p.price_paise, p.stock_quantity, p.category
       FROM cart_items ci
       JOIN products p ON p.id = ci.product_id
       WHERE ci.user_id = $1
       ORDER BY ci.updated_at DESC`,
      [req.user!.sub]
    );
    res.json({ items: rows.rows });
  } catch (err) {
    next(err);
  }
});

router.put("/", requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = upsertCartSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid cart payload" });
      return;
    }
    const prod = await pool.query<{ stock_quantity: number }>(
      `SELECT stock_quantity FROM products WHERE id = $1 AND is_active = TRUE`,
      [parsed.data.productId]
    );
    if (prod.rows.length === 0) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
    if (prod.rows[0].stock_quantity < parsed.data.quantity) {
      res.status(409).json({ error: "Requested quantity exceeds available stock" });
      return;
    }

    await pool.query(
      `INSERT INTO cart_items (user_id, product_id, quantity, updated_at)
       VALUES ($1, $2, $3, NOW())
       ON CONFLICT (user_id, product_id)
       DO UPDATE SET quantity = EXCLUDED.quantity, updated_at = NOW()`,
      [req.user!.sub, parsed.data.productId, parsed.data.quantity]
    );
    res.json({ updated: true });
  } catch (err) {
    next(err);
  }
});

router.delete("/:productId", requireAuth, async (req: AuthenticatedRequest, res, next) => {
  try {
    await pool.query(`DELETE FROM cart_items WHERE user_id = $1 AND product_id = $2`, [
      req.user!.sub,
      req.params.productId,
    ]);
    res.json({ removed: true });
  } catch (err) {
    next(err);
  }
});

export default router;

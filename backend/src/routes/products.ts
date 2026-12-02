import crypto from "node:crypto";
import { Router } from "express";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { AuthenticatedRequest, requireAuth, requireRole } from "../middleware/auth.js";
import { cacheService } from "../services/cache.js";

const router = Router();

const createProductSchema = z.object({
  sku: z.string().min(2).max(40),
  name: z.string().min(2).max(160),
  description: z.string().min(5).max(1500),
  category: z.string().min(2).max(80),
  pricePaise: z.number().int().positive(),
  stockQuantity: z.number().int().min(0),
});

const updateStockSchema = z.object({
  stockQuantity: z.number().int().min(0),
  pricePaise: z.number().int().positive().optional(),
});

router.get("/", async (req, res, next) => {
  try {
    const q = String(req.query.q || "").trim();
    const category = String(req.query.category || "").trim();
    const minPrice = Number(req.query.minPrice || 0);
    const maxPrice = Number(req.query.maxPrice || 100_000_000);
    const inStockOnly = req.query.inStock === "true";
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(50, Math.max(1, Number(req.query.limit || 12)));
    const offset = (page - 1) * limit;

    const cacheKey = `cf:catalog:${crypto
      .createHash("sha256")
      .update(JSON.stringify({ q, category, minPrice, maxPrice, inStockOnly, page, limit }))
      .digest("hex")
      .slice(0, 16)}`;

    const cached = await cacheService.getJson<Record<string, unknown>>(cacheKey);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      res.json(cached);
      return;
    }

    const conditions: string[] = ["is_active = TRUE", "price_paise >= $1", "price_paise <= $2"];
    const params: unknown[] = [minPrice, maxPrice];

    if (category) {
      params.push(category);
      conditions.push(`category = $${params.length}`);
    }
    if (inStockOnly) {
      conditions.push("stock_quantity > 0");
    }
    if (q) {
      params.push(q);
      conditions.push(`(tsv @@ websearch_to_tsquery('english', $${params.length}) OR name ILIKE '%' || $${params.length} || '%')`);
    }

    const whereSql = conditions.join(" AND ");
    const countRes = await pool.query<{ total: string }>(`SELECT COUNT(*)::text AS total FROM products WHERE ${whereSql}`, params);
    const total = Number(countRes.rows[0]?.total || 0);

    const listParams = [...params, limit, offset];
    const orderBy = q
      ? `ts_rank_cd(tsv, websearch_to_tsquery('english', $${params.length})) DESC, created_at DESC`
      : `created_at DESC`;

    const itemsRes = await pool.query(
      `SELECT id, seller_id, sku, name, description, category, price_paise, stock_quantity, created_at
       FROM products
       WHERE ${whereSql}
       ORDER BY ${orderBy}
       LIMIT $${listParams.length - 1} OFFSET $${listParams.length}`,
      listParams
    );

    const payload = {
      items: itemsRes.rows,
      pagination: { page, limit, total, totalPages: Math.max(1, Math.ceil(total / limit)) },
    };
    await cacheService.setJson(cacheKey, payload, 45);
    res.setHeader("X-Cache", "MISS");
    res.json(payload);
  } catch (err) {
    next(err);
  }
});

router.get("/:id/recommendations", async (req, res, next) => {
  try {
    const productId = req.params.id;
    const cacheKey = `cf:product:rec:${productId}`;
    const cached = await cacheService.getJson<unknown[]>(cacheKey);
    if (cached) {
      res.json({ recommendations: cached });
      return;
    }

    // Co-purchase affinity first, then same-category similarity fallback
    const recRes = await pool.query(
      `WITH target AS (
         SELECT id, category, price_paise FROM products WHERE id = $1
       ),
       copurchase AS (
         SELECT oi2.product_id, COUNT(*)::int AS co_count
         FROM order_items oi1
         JOIN order_items oi2 ON oi1.order_id = oi2.order_id AND oi1.product_id <> oi2.product_id
         WHERE oi1.product_id = $1
         GROUP BY oi2.product_id
       )
       SELECT p.id, p.sku, p.name, p.category, p.price_paise, p.stock_quantity,
              COALESCE(cp.co_count, 0) AS co_purchase_score
       FROM products p
       CROSS JOIN target t
       LEFT JOIN copurchase cp ON cp.product_id = p.id
       WHERE p.id <> t.id AND p.is_active = TRUE AND p.stock_quantity > 0
       ORDER BY COALESCE(cp.co_count, 0) DESC,
                (CASE WHEN p.category = t.category THEN 0 ELSE 1 END) ASC,
                ABS(p.price_paise - t.price_paise) ASC
       LIMIT 4`,
      [productId]
    );

    await cacheService.setJson(cacheKey, recRes.rows, 60);
    res.json({ recommendations: recRes.rows });
  } catch (err) {
    next(err);
  }
});

router.post("/", requireAuth, requireRole("seller", "admin"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = createProductSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid product payload" });
      return;
    }
    const d = parsed.data;
    const inserted = await pool.query(
      `INSERT INTO products (seller_id, sku, name, description, category, price_paise, stock_quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       RETURNING *`,
      [req.user!.sub, d.sku.trim(), d.name.trim(), d.description.trim(), d.category.trim(), d.pricePaise, d.stockQuantity]
    );
    await cacheService.invalidatePrefix("cf:catalog:");
    res.status(201).json({ product: inserted.rows[0] });
  } catch (err) {
    next(err);
  }
});

router.patch("/:id/inventory", requireAuth, requireRole("seller", "admin"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const parsed = updateStockSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid inventory update" });
      return;
    }

    const existing = await pool.query<{ seller_id: string }>(`SELECT seller_id FROM products WHERE id = $1`, [req.params.id]);
    if (existing.rows.length === 0) {
      res.status(404).json({ error: "Product not found" });
      return;
    }
    if (req.user!.role === "seller" && existing.rows[0].seller_id !== req.user!.sub) {
      res.status(403).json({ error: "Sellers can only update their own products" });
      return;
    }

    const updated = await pool.query(
      `UPDATE products
       SET stock_quantity = $1,
           price_paise = COALESCE($2, price_paise),
           updated_at = NOW()
       WHERE id = $3
       RETURNING *`,
      [parsed.data.stockQuantity, parsed.data.pricePaise ?? null, req.params.id]
    );
    await cacheService.invalidatePrefix("cf:catalog:");
    await cacheService.invalidatePrefix("cf:product:");
    res.json({ product: updated.rows[0] });
  } catch (err) {
    next(err);
  }
});

export default router;

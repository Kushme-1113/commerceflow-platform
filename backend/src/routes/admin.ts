import { Router } from "express";
import { pool } from "../db/pool.js";
import { AuthenticatedRequest, requireAuth, requireRole } from "../middleware/auth.js";

const router = Router();

router.get("/analytics", requireAuth, requireRole("seller", "admin"), async (req: AuthenticatedRequest, res, next) => {
  try {
    const isSeller = req.user!.role === "seller";
    const summaryRes = await pool.query(
      `SELECT
         COUNT(*) FILTER (WHERE status <> 'CANCELLED')::int AS active_orders,
         COUNT(*) FILTER (WHERE status = 'CANCELLED')::int AS cancelled_orders,
         COALESCE(SUM(total_paise) FILTER (WHERE status <> 'CANCELLED'), 0)::bigint AS gross_revenue_paise
       FROM orders`
    );

    const statusBreakdown = await pool.query(
      `SELECT status, COUNT(*)::int AS count
       FROM orders
       GROUP BY status
       ORDER BY count DESC`
    );

    const lowStockQuery = isSeller
      ? pool.query(
          `SELECT id, sku, name, category, stock_quantity, price_paise
           FROM products
           WHERE seller_id = $1 AND stock_quantity <= 10 AND is_active = TRUE
           ORDER BY stock_quantity ASC`,
          [req.user!.sub]
        )
      : pool.query(
          `SELECT id, sku, name, category, stock_quantity, price_paise
           FROM products
           WHERE stock_quantity <= 10 AND is_active = TRUE
           ORDER BY stock_quantity ASC`
        );

    const topProductsQuery = pool.query(
      `SELECT p.id, p.sku, p.name, p.category,
              COALESCE(SUM(oi.quantity), 0)::int AS units_sold,
              COALESCE(SUM(oi.quantity * oi.unit_price_paise), 0)::bigint AS revenue_paise
       FROM products p
       LEFT JOIN order_items oi ON oi.product_id = p.id
       LEFT JOIN orders o ON o.id = oi.order_id AND o.status <> 'CANCELLED'
       GROUP BY p.id
       ORDER BY units_sold DESC, revenue_paise DESC
       LIMIT 6`
    );

    const [lowStock, topProducts] = await Promise.all([lowStockQuery, topProductsQuery]);

    res.json({
      summary: summaryRes.rows[0],
      statusBreakdown: statusBreakdown.rows,
      lowStockProducts: lowStock.rows,
      topProducts: topProducts.rows,
    });
  } catch (err) {
    next(err);
  }
});

export default router;

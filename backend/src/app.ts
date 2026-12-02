import express, { NextFunction, Request, Response } from "express";
import cors from "cors";
import helmet from "helmet";
import crypto from "node:crypto";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { openApiSpec } from "./config/openapi.js";
import { pool } from "./db/pool.js";
import { cacheService } from "./services/cache.js";
import authRoutes from "./routes/auth.js";
import productRoutes from "./routes/products.js";
import cartRoutes from "./routes/cart.js";
import orderRoutes from "./routes/orders.js";
import adminRoutes from "./routes/admin.js";

export function createApp() {
  const app = express();
  app.use(helmet());
  app.use(
    cors({
      origin: env.corsOrigins,
      credentials: true,
    })
  );
  app.use(express.json({ limit: "1mb" }));

  app.use((req, res, next) => {
    const requestId = crypto.randomUUID().slice(0, 8);
    const start = Date.now();
    res.setHeader("X-Request-ID", requestId);
    res.on("finish", () => {
      logger.info({
        requestId,
        method: req.method,
        path: req.path,
        statusCode: res.statusCode,
        durationMs: Date.now() - start,
      });
    });
    next();
  });

  app.get("/health", async (_req, res) => {
    let dbOk = false;
    try {
      await pool.query("SELECT 1");
      dbOk = true;
    } catch {
      dbOk = false;
    }
    const redisOk = await cacheService.ping();
    res.status(dbOk ? 200 : 503).json({
      status: dbOk ? "healthy" : "degraded",
      service: "commerceflow-backend",
      database: dbOk ? "connected" : "unreachable",
      redis: redisOk ? "connected" : "fallback",
    });
  });

  app.get("/api/docs", (_req, res) => {
    res.json(openApiSpec);
  });

  app.use("/api/auth", authRoutes);
  app.use("/api/products", productRoutes);
  app.use("/api/cart", cartRoutes);
  app.use("/api/orders", orderRoutes);
  app.use("/api/admin", adminRoutes);

  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    logger.error({ err: err.message, stack: err.stack }, "Unhandled error");
    res.status(500).json({ error: "Internal server error" });
  });

  return app;
}

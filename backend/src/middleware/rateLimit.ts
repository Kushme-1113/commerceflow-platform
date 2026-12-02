import { NextFunction, Request, Response } from "express";
import { cacheService } from "../services/cache.js";

export function rateLimit(bucket: string, maxRequests: number, windowSeconds: number) {
  return async (req: Request, res: Response, next: NextFunction): Promise<void> => {
    const ip = req.ip || req.socket.remoteAddress || "unknown";
    const allowed = await cacheService.checkRateLimit(`cf:rl:${bucket}:${ip}`, maxRequests, windowSeconds);
    if (!allowed) {
      res.status(429).json({ error: "Rate limit exceeded. Please retry later." });
      return;
    }
    next();
  };
}

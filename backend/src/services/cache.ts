import { Redis } from "ioredis";
import { env } from "../config/env.js";
import { logger } from "../config/logger.js";

class CacheService {
  private redis: Redis | null = null;
  private mem = new Map<string, { val: string; exp: number }>();

  private getClient(): Redis | null {
    if (this.redis) return this.redis;
    try {
      const client = new Redis(env.redisUrl, {
        maxRetriesPerRequest: 1,
        connectTimeout: 1500,
        lazyConnect: true,
      });
      client.on("error", (err) => {
        logger.debug({ err: err.message }, "Redis client error (falling back)");
      });
      this.redis = client;
      return client;
    } catch {
      return null;
    }
  }

  async ping(): Promise<boolean> {
    const client = this.getClient();
    if (!client) return false;
    try {
      const pong = await client.ping();
      return pong === "PONG";
    } catch {
      return false;
    }
  }

  async getJson<T>(key: string): Promise<T | null> {
    const client = this.getClient();
    if (client) {
      try {
        const raw = await client.get(key);
        if (raw) return JSON.parse(raw) as T;
      } catch {
        // Fallback to memory
      }
    }
    const entry = this.mem.get(key);
    if (!entry) return null;
    if (Date.now() > entry.exp) {
      this.mem.delete(key);
      return null;
    }
    return JSON.parse(entry.val) as T;
  }

  async setJson(key: string, value: unknown, ttlSeconds = 60): Promise<void> {
    const serialized = JSON.stringify(value);
    const client = this.getClient();
    if (client) {
      try {
        await client.setex(key, ttlSeconds, serialized);
        return;
      } catch {
        // Fallback to memory
      }
    }
    this.mem.set(key, { val: serialized, exp: Date.now() + ttlSeconds * 1000 });
  }

  async invalidatePrefix(prefix: string): Promise<void> {
    const client = this.getClient();
    if (client) {
      try {
        const keys = await client.keys(`${prefix}*`);
        if (keys.length > 0) await client.del(...keys);
      } catch {
        // Fallback
      }
    }
    for (const k of Array.from(this.mem.keys())) {
      if (k.startsWith(prefix)) this.mem.delete(k);
    }
  }

  async checkRateLimit(key: string, maxRequests: number, windowSeconds: number): Promise<boolean> {
    const now = Date.now();
    const windowStart = now - windowSeconds * 1000;
    const client = this.getClient();
    if (client) {
      try {
        const pipeline = client.pipeline();
        pipeline.zremrangebyscore(key, 0, windowStart);
        pipeline.zcard(key);
        pipeline.zadd(key, now, `${now}-${Math.random()}`);
        pipeline.expire(key, windowSeconds);
        const res = await pipeline.exec();
        const count = Number(res?.[1]?.[1] ?? 0);
        return count < maxRequests;
      } catch {
        // Fallback
      }
    }
    const existing = this.mem.get(key);
    const hits: number[] = existing ? JSON.parse(existing.val) : [];
    const recent = hits.filter((ts) => ts > windowStart);
    if (recent.length >= maxRequests) return false;
    recent.push(now);
    this.mem.set(key, { val: JSON.stringify(recent), exp: now + windowSeconds * 1000 });
    return true;
  }

  async close(): Promise<void> {
    if (this.redis) {
      await this.redis.quit().catch(() => {});
      this.redis = null;
    }
  }
}

export const cacheService = new CacheService();

import { Router } from "express";
import bcrypt from "bcryptjs";
import { z } from "zod";
import { pool } from "../db/pool.js";
import { AuthenticatedRequest, requireAuth, signToken } from "../middleware/auth.js";
import { rateLimit } from "../middleware/rateLimit.js";

const router = Router();

const registerSchema = z.object({
  email: z.string().email(),
  fullName: z.string().min(2).max(120),
  password: z.string().min(8).max(128),
});

const loginSchema = z.object({
  email: z.string().email(),
  password: z.string().min(1).max(128),
});

router.post("/register", rateLimit("auth_register", 20, 60), async (req, res, next) => {
  try {
    const parsed = registerSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: parsed.error.issues[0]?.message || "Invalid input" });
      return;
    }
    const email = parsed.data.email.toLowerCase().trim();
    const existing = await pool.query(`SELECT id FROM users WHERE email = $1`, [email]);
    if (existing.rows.length > 0) {
      res.status(409).json({ error: "Email already registered" });
      return;
    }

    const passwordHash = await bcrypt.hash(parsed.data.password, 10);
    // Self-registration always defaults to 'customer' to prevent privilege escalation
    const inserted = await pool.query<{ id: string; email: string; full_name: string; role: "customer" }>(
      `INSERT INTO users (email, full_name, password_hash, role)
       VALUES ($1, $2, $3, 'customer')
       RETURNING id, email, full_name, role`,
      [email, parsed.data.fullName.trim(), passwordHash]
    );
    const u = inserted.rows[0];
    const token = signToken({ sub: u.id, email: u.email, role: u.role, fullName: u.full_name });
    res.status(201).json({ accessToken: token, user: u });
  } catch (err) {
    next(err);
  }
});

router.post("/login", rateLimit("auth_login", 30, 60), async (req, res, next) => {
  try {
    const parsed = loginSchema.safeParse(req.body);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid email or password format" });
      return;
    }
    const email = parsed.data.email.toLowerCase().trim();
    const found = await pool.query<{
      id: string;
      email: string;
      full_name: string;
      password_hash: string;
      role: "customer" | "seller" | "admin";
    }>(`SELECT id, email, full_name, password_hash, role FROM users WHERE email = $1`, [email]);

    if (found.rows.length === 0) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }
    const u = found.rows[0];
    const ok = await bcrypt.compare(parsed.data.password, u.password_hash);
    if (!ok) {
      res.status(401).json({ error: "Invalid email or password" });
      return;
    }

    const token = signToken({ sub: u.id, email: u.email, role: u.role, fullName: u.full_name });
    res.json({
      accessToken: token,
      user: { id: u.id, email: u.email, full_name: u.full_name, role: u.role },
    });
  } catch (err) {
    next(err);
  }
});

router.get("/me", requireAuth, (req: AuthenticatedRequest, res) => {
  res.json({ user: req.user });
});

export default router;

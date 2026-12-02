import bcrypt from "bcryptjs";
import { pool } from "./pool.js";
import { logger } from "../config/logger.js";

const DEMO_USERS = [
  { email: "admin@commerceflow.dev", name: "Ananya Rao (Platform Admin)", role: "admin" },
  { email: "seller@commerceflow.dev", name: "Vikram Mehta (TechGear Seller)", role: "seller" },
  { email: "customer@commerceflow.dev", name: "Kabir Singh (Customer)", role: "customer" },
  { email: "customer2@commerceflow.dev", name: "Neha Gupta (Customer)", role: "customer" },
];

const DEMO_PRODUCTS = [
  {
    sku: "CF-MECH-001",
    name: "Keychron K2 Pro Mechanical Keyboard",
    description: "Hot-swappable wireless mechanical keyboard with QMK/VIA support and PBT keycaps.",
    category: "Peripherals",
    pricePaise: 899900,
    stockQuantity: 25,
  },
  {
    sku: "CF-MON-002",
    name: "UltraSharp 27-inch 4K USB-C Monitor",
    description: "IPS Black 4K productivity monitor with 90W USB-C power delivery and ergonomic stand.",
    category: "Displays",
    pricePaise: 3899900,
    stockQuantity: 12,
  },
  {
    sku: "CF-DOCK-003",
    name: "Thunderbolt 4 Pro Docking Station",
    description: "12-port Thunderbolt 4 hub with dual 4K display output, 2.5GbE Ethernet, and 96W charging.",
    category: "Accessories",
    pricePaise: 1799900,
    stockQuantity: 8,
  },
  {
    sku: "CF-MOU-004",
    name: "Precision Ergo Wireless Mouse",
    description: "8000 DPI optical sensor wireless mouse with electromagnetic scroll wheel and USB-C fast charge.",
    category: "Peripherals",
    pricePaise: 649900,
    stockQuantity: 40,
  },
  {
    sku: "CF-SSD-005",
    name: "NVMe Gen4 2TB Portable SSD",
    description: "2000 MB/s rugged USB 3.2 Gen 2x2 external NVMe solid state drive for engineering workflows.",
    category: "Storage",
    pricePaise: 1499900,
    stockQuantity: 6,
  },
  {
    sku: "CF-AUD-006",
    name: "Studio ANC Wireless Headphones",
    description: "Multipoint Bluetooth 5.3 active noise-canceling headphones with 40-hour battery life.",
    category: "Audio",
    pricePaise: 1299900,
    stockQuantity: 18,
  },
];

export async function seedDatabase(): Promise<Record<string, string>> {
  const passwordHash = await bcrypt.hash("CommerceDemo#2026", 10);
  const userIds: Record<string, string> = {};

  for (const u of DEMO_USERS) {
    const existing = await pool.query<{ id: string }>(`SELECT id FROM users WHERE email = $1`, [u.email]);
    if (existing.rows.length > 0) {
      userIds[u.email] = existing.rows[0].id;
    } else {
      const ins = await pool.query<{ id: string }>(
        `INSERT INTO users (email, full_name, password_hash, role) VALUES ($1, $2, $3, $4) RETURNING id`,
        [u.email, u.name, passwordHash, u.role]
      );
      userIds[u.email] = ins.rows[0].id;
    }
  }

  const sellerId = userIds["seller@commerceflow.dev"];
  for (const p of DEMO_PRODUCTS) {
    await pool.query(
      `INSERT INTO products (seller_id, sku, name, description, category, price_paise, stock_quantity)
       VALUES ($1, $2, $3, $4, $5, $6, $7)
       ON CONFLICT (sku) DO NOTHING`,
      [sellerId, p.sku, p.name, p.description, p.category, p.pricePaise, p.stockQuantity]
    );
  }

  logger.info("CommerceFlow seed complete");
  return userIds;
}

if (process.argv[1]?.endsWith("seed.ts") || process.argv[1]?.endsWith("seed.js")) {
  seedDatabase()
    .then(() => process.exit(0))
    .catch((err) => {
      console.error("Seed failed:", err);
      process.exit(1);
    });
}

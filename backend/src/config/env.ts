import dotenv from "dotenv";

dotenv.config();

export const env = {
  nodeEnv: process.env.NODE_ENV || "development",
  port: Number(process.env.PORT || 4000),
  jwtSecret:
    process.env.JWT_SECRET ||
    "dev-only-change-in-production-commerceflow-secret-key-32bytes",
  jwtExpiresIn: process.env.JWT_EXPIRES_IN || "2h",
  corsOrigins: (process.env.CORS_ORIGINS || "http://localhost:3001,http://127.0.0.1:3001")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean),
  databaseUrl:
    process.env.DATABASE_URL ||
    "postgresql://commerce:commerce_dev_password@localhost:5432/commerceflow",
  redisUrl: process.env.REDIS_URL || "redis://localhost:6379",
};

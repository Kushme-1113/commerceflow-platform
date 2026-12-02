import pino from "pino";

export const logger = pino({
  level: process.env.LOG_LEVEL || "info",
  base: { service: "commerceflow-backend" },
  timestamp: pino.stdTimeFunctions.isoTime,
});

import http from "node:http";
import { createApp } from "./app.js";
import { env } from "./config/env.js";
import { logger } from "./config/logger.js";
import { runMigrations } from "./db/migrate.js";
import { seedDatabase } from "./db/seed.js";
import { attachWebSocketServer } from "./websocket/wsServer.js";
import { startOrderWorker } from "./workers/orderWorker.js";

async function bootstrap() {
  await runMigrations();
  await seedDatabase();

  const app = createApp();
  const server = http.createServer(app);
  attachWebSocketServer(server);

  if (process.env.EMBEDDED_WORKER === "true") {
    startOrderWorker();
  }

  server.listen(env.port, () => {
    logger.info({ port: env.port }, "CommerceFlow API & WebSocket server listening");
  });
}

bootstrap().catch((err) => {
  logger.error({ err }, "Failed to start CommerceFlow server");
  process.exit(1);
});

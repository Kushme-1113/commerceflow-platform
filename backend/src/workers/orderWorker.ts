import { Worker } from "bullmq";
import { logger } from "../config/logger.js";
import { bullConnection, OrderEventJob, recordDeadLetterJob } from "../services/queue.js";

export function startOrderWorker(): Worker<OrderEventJob> {
  const worker = new Worker<OrderEventJob>(
    "order-events",
    async (job) => {
      if (job.data.simulateFailure) {
        throw new Error("Simulated downstream fulfillment webhook timeout");
      }
      logger.info(
        {
          jobId: job.id,
          orderId: job.data.orderId,
          eventType: job.data.eventType,
          status: job.data.status,
        },
        "Processed background order event"
      );
      return { processedAt: new Date().toISOString() };
    },
    { connection: bullConnection, concurrency: 5 }
  );

  worker.on("failed", async (job, err) => {
    if (!job) return;
    const maxAttempts = job.opts.attempts || 3;
    if (job.attemptsMade >= maxAttempts) {
      await recordDeadLetterJob(
        "order-events",
        String(job.id || "unknown"),
        job.name,
        job.data,
        err.message,
        job.attemptsMade
      ).catch((dbErr) => logger.error({ dbErr }, "Failed to persist DLQ record"));
      logger.error({ jobId: job.id, err: err.message }, "Job moved to dead_letter_jobs");
    }
  });

  logger.info("BullMQ order-events worker started");
  return worker;
}

if (process.argv[1]?.endsWith("orderWorker.ts") || process.argv[1]?.endsWith("orderWorker.js")) {
  const worker = startOrderWorker();
  process.on("SIGINT", async () => {
    await worker.close();
    process.exit(0);
  });
}

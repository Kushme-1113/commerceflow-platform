import { Queue } from "bullmq";
import { env } from "../config/env.js";
import { pool } from "../db/pool.js";
import { logger } from "../config/logger.js";

export interface OrderEventJob {
  orderId: string;
  customerId: string;
  eventType: "ORDER_CREATED" | "STATUS_CHANGED";
  status: string;
  totalPaise?: number;
  simulateFailure?: boolean;
}

const redisUrl = new URL(env.redisUrl);
export const bullConnection = {
  host: redisUrl.hostname,
  port: Number(redisUrl.port || 6379),
  password: redisUrl.password || undefined,
  maxRetriesPerRequest: null,
};

let orderQueue: Queue<OrderEventJob> | null = null;

function getOrderQueue(): Queue<OrderEventJob> | null {
  if (orderQueue) return orderQueue;
  try {
    orderQueue = new Queue<OrderEventJob>("order-events", {
      connection: bullConnection,
      defaultJobOptions: {
        attempts: 3,
        backoff: { type: "exponential", delay: 500 },
        removeOnComplete: 200,
        removeOnFail: false,
      },
    });
    return orderQueue;
  } catch (err) {
    logger.warn({ err }, "Failed to initialize BullMQ queue");
    return null;
  }
}

export async function enqueueOrderEvent(job: OrderEventJob): Promise<void> {
  const q = getOrderQueue();
  if (!q) return;
  try {
    await q.add(job.eventType, job);
  } catch (err) {
    logger.warn({ err, orderId: job.orderId }, "Failed to enqueue BullMQ job; continuing safely");
  }
}

export async function recordDeadLetterJob(
  queueName: string,
  jobId: string,
  jobName: string,
  payload: unknown,
  errorMessage: string,
  attempts: number
): Promise<void> {
  await pool.query(
    `INSERT INTO dead_letter_jobs (queue_name, job_id, job_name, payload, error_message, attempts)
     VALUES ($1, $2, $3, $4::jsonb, $5, $6)`,
    [queueName, jobId, jobName, JSON.stringify(payload), errorMessage, attempts]
  );
}

export async function closeQueue(): Promise<void> {
  if (orderQueue) {
    await orderQueue.close().catch(() => {});
    orderQueue = null;
  }
}

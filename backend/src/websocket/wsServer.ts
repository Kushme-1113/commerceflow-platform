import { WebSocketServer, WebSocket } from "ws";
import type { Server } from "node:http";
import jwt from "jsonwebtoken";
import { env } from "../config/env.js";
import type { AuthPayload } from "../middleware/auth.js";
import { logger } from "../config/logger.js";

interface TrackedSocket {
  ws: WebSocket;
  user: AuthPayload;
  subscribedOrders: Set<string>;
}

const clients = new Set<TrackedSocket>();

export function attachWebSocketServer(server: Server): WebSocketServer {
  const wss = new WebSocketServer({ server, path: "/ws" });

  wss.on("connection", (ws, req) => {
    const url = new URL(req.url || "/ws", "http://localhost");
    const token = url.searchParams.get("token");
    if (!token) {
      ws.close(4001, "Authentication token required");
      return;
    }

    let user: AuthPayload;
    try {
      user = jwt.verify(token, env.jwtSecret) as AuthPayload;
    } catch {
      ws.close(4001, "Invalid token");
      return;
    }

    const tracked: TrackedSocket = {
      ws,
      user,
      subscribedOrders: new Set<string>(),
    };
    clients.add(tracked);

    ws.send(JSON.stringify({ type: "CONNECTED", userId: user.sub, role: user.role }));

    ws.on("message", (raw) => {
      try {
        const msg = JSON.parse(raw.toString()) as { type?: string; orderId?: string };
        if (msg.type === "SUBSCRIBE_ORDER" && msg.orderId) {
          tracked.subscribedOrders.add(msg.orderId);
          ws.send(JSON.stringify({ type: "SUBSCRIBED", orderId: msg.orderId }));
        }
      } catch {
        // Ignore malformed client frames
      }
    });

    ws.on("close", () => {
      clients.delete(tracked);
    });
  });

  logger.info("WebSocket order tracking server attached at /ws");
  return wss;
}

export function broadcastOrderUpdate(event: {
  orderId: string;
  customerId: string;
  status: string;
  note?: string;
  updatedAt: string;
}): void {
  const frame = JSON.stringify({ type: "ORDER_UPDATE", ...event });
  for (const client of clients) {
    if (client.ws.readyState !== WebSocket.OPEN) continue;
    const isOwner = client.user.sub === event.customerId;
    const isStaff = client.user.role === "admin" || client.user.role === "seller";
    const isSubscribed = client.subscribedOrders.has(event.orderId);
    if ((isOwner || isStaff) && (isSubscribed || isStaff || isOwner)) {
      client.ws.send(frame);
    }
  }
}

import type { Metadata } from "next";
import "./globals.css";

export const metadata: Metadata = {
  title: "CommerceFlow — Real-Time Commerce & Inventory Platform",
  description:
    "Transaction-safe checkout, idempotent orders, Redis caching, BullMQ workers, and live WebSocket order tracking.",
};

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body className="min-h-screen antialiased">{children}</body>
    </html>
  );
}

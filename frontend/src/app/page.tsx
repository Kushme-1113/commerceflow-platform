"use client";

import { useCallback, useEffect, useMemo, useState } from "react";
import { cfFetch, formatINR, WS_BASE } from "@/lib/api";

type Role = "customer" | "seller" | "admin";
type Tab = "catalog" | "orders" | "admin";

interface User {
  id: string;
  email: string;
  full_name: string;
  role: Role;
}

interface Product {
  id: string;
  sku: string;
  name: string;
  description: string;
  category: string;
  price_paise: number;
  stock_quantity: number;
}

interface CartItem {
  product_id: string;
  quantity: number;
  name: string;
  sku: string;
  price_paise: number;
  stock_quantity: number;
}

interface Order {
  id: string;
  customer_id: string;
  status: string;
  total_paise: number;
  payment_ref: string;
  shipping_address: string;
  created_at: string;
}

interface Analytics {
  summary: {
    active_orders: number;
    cancelled_orders: number;
    gross_revenue_paise: string | number;
  };
  statusBreakdown: Array<{ status: string; count: number }>;
  lowStockProducts: Product[];
  topProducts: Array<{ id: string; name: string; sku: string; units_sold: number; revenue_paise: string | number }>;
}

const DEMO_USERS = [
  { label: "Customer Demo", email: "customer@commerceflow.dev", role: "customer" },
  { label: "Seller Demo", email: "seller@commerceflow.dev", role: "seller" },
  { label: "Admin Demo", email: "admin@commerceflow.dev", role: "admin" },
];

const NEXT_STATUS: Record<string, string | null> = {
  PAID: "CONFIRMED",
  CONFIRMED: "PACKED",
  PACKED: "SHIPPED",
  SHIPPED: "DELIVERED",
  DELIVERED: null,
  CANCELLED: null,
};

export default function CommerceFlowPage() {
  const [token, setToken] = useState("");
  const [user, setUser] = useState<User | null>(null);
  const [activeTab, setActiveTab] = useState<Tab>("catalog");

  const [products, setProducts] = useState<Product[]>([]);
  const [searchQ, setSearchQ] = useState("");
  const [category, setCategory] = useState("");
  const [selectedRecs, setSelectedRecs] = useState<{ productName: string; items: Product[] } | null>(null);

  const [cart, setCart] = useState<CartItem[]>([]);
  const [shippingAddress, setShippingAddress] = useState("Hostel H, NIT Raipur, Chhattisgarh 492010");
  const [checkoutMsg, setCheckoutMsg] = useState("");
  const [checkingOut, setCheckingOut] = useState(false);

  const [orders, setOrders] = useState<Order[]>([]);
  const [wsConnected, setWsConnected] = useState(false);
  const [lastWsEvent, setLastWsEvent] = useState("");

  const [analytics, setAnalytics] = useState<Analytics | null>(null);
  const [dlqJobs, setDlqJobs] = useState<Array<Record<string, unknown>>>([]);
  const [stockDraft, setStockDraft] = useState<Record<string, number>>({});

  const loadProducts = useCallback(async (q = searchQ, cat = category) => {
    const params = new URLSearchParams();
    if (q) params.set("q", q);
    if (cat) params.set("category", cat);
    params.set("limit", "12");
    const res = await cfFetch<{ items: Product[] }>(`/api/products?${params.toString()}`);
    setProducts(res.items);
  }, [searchQ, category]);

  const loadAuthedData = useCallback(async (authToken: string, role: Role) => {
    const [cartRes, ordersRes] = await Promise.all([
      cfFetch<{ items: CartItem[] }>("/api/cart", { token: authToken }),
      cfFetch<{ orders: Order[] }>("/api/orders", { token: authToken }),
    ]);
    setCart(cartRes.items);
    setOrders(ordersRes.orders);

    if (role === "seller" || role === "admin") {
      const anaRes = await cfFetch<Analytics>("/api/admin/analytics", { token: authToken });
      setAnalytics(anaRes);
      if (role === "admin") {
        const dlqRes = await cfFetch<{ deadLetterJobs: Array<Record<string, unknown>> }>(
          "/api/orders/admin/dlq",
          { token: authToken }
        );
        setDlqJobs(dlqRes.deadLetterJobs);
      }
    }
  }, []);

  useEffect(() => {
    loadProducts("", "");
  }, [loadProducts]);

  // Real-time WebSocket order tracking listener
  useEffect(() => {
    if (!token) {
      setWsConnected(false);
      return;
    }
    const ws = new WebSocket(`${WS_BASE}?token=${encodeURIComponent(token)}`);
    ws.onopen = () => setWsConnected(true);
    ws.onclose = () => setWsConnected(false);
    ws.onmessage = (evt) => {
      try {
        const msg = JSON.parse(evt.data);
        if (msg.type === "ORDER_UPDATE") {
          setLastWsEvent(`Order ${String(msg.orderId).slice(0, 8)} -> ${msg.status}`);
          setOrders((prev) =>
            prev.map((o) => (o.id === msg.orderId ? { ...o, status: msg.status } : o))
          );
        }
      } catch {
        // Ignore malformed WS message
      }
    };
    return () => ws.close();
  }, [token]);

  const demoLogin = async (email: string) => {
    const res = await cfFetch<{ accessToken: string; user: User }>("/api/auth/login", {
      method: "POST",
      body: JSON.stringify({ email, password: "CommerceDemo#2026" }),
    });
    setToken(res.accessToken);
    setUser(res.user);
    await loadAuthedData(res.accessToken, res.user.role);
    if (res.user.role === "admin" || res.user.role === "seller") {
      setActiveTab("admin");
    } else {
      setActiveTab("catalog");
    }
  };

  const addToCart = async (product: Product) => {
    if (!token) {
      setCheckoutMsg("Sign in with Customer Demo first to add items and place an idempotent order.");
      return;
    }
    const existing = cart.find((c) => c.product_id === product.id);
    const nextQty = Math.min(product.stock_quantity, (existing?.quantity || 0) + 1);
    await cfFetch("/api/cart", {
      method: "PUT",
      token,
      body: JSON.stringify({ productId: product.id, quantity: nextQty }),
    });
    const cartRes = await cfFetch<{ items: CartItem[] }>("/api/cart", { token });
    setCart(cartRes.items);
  };

  const handleCheckout = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!token || cart.length === 0) return;
    setCheckingOut(true);
    setCheckoutMsg("");
    const idempotencyKey = `ui-${crypto.randomUUID()}`;
    try {
      const res = await cfFetch<{ order: Order }>("/api/orders/checkout", {
        method: "POST",
        token,
        headers: { "Idempotency-Key": idempotencyKey },
        body: JSON.stringify({
          items: cart.map((c) => ({ productId: c.product_id, quantity: c.quantity })),
          shippingAddress,
        }),
      });
      setCheckoutMsg(`Order ${res.order.id.slice(0, 8)} paid (${res.order.payment_ref}) via ${idempotencyKey.slice(0, 14)}.`);
      await Promise.all([loadProducts(), loadAuthedData(token, user!.role)]);
      setActiveTab("orders");
    } catch (err) {
      setCheckoutMsg(err instanceof Error ? err.message : "Checkout failed");
    } finally {
      setCheckingOut(false);
    }
  };

  const handleAdvanceStatus = async (orderId: string, nextStatus: string) => {
    if (!token || !user) return;
    await cfFetch(`/api/orders/${orderId}/status`, {
      method: "PATCH",
      token,
      body: JSON.stringify({ status: nextStatus, note: `Updated by ${user.role}` }),
    });
    await loadAuthedData(token, user.role);
  };

  const handleStockUpdate = async (productId: string, stockQuantity: number) => {
    if (!token || !user) return;
    await cfFetch(`/api/products/${productId}/inventory`, {
      method: "PATCH",
      token,
      body: JSON.stringify({ stockQuantity }),
    });
    await Promise.all([loadProducts(), loadAuthedData(token, user.role)]);
  };

  const cartTotalPaise = useMemo(
    () => cart.reduce((sum, item) => sum + item.price_paise * item.quantity, 0),
    [cart]
  );

  return (
    <div className="min-h-screen bg-slate-50">
      <header className="border-b border-slate-200 bg-white">
        <div className="mx-auto flex max-w-7xl flex-wrap items-center justify-between gap-4 px-4 py-3.5 sm:px-6">
          <div className="flex items-center gap-3">
            <span className="flex h-9 w-9 items-center justify-center rounded-lg bg-emerald-700 text-sm font-bold text-white">
              CF
            </span>
            <div>
              <h1 className="text-base font-bold text-slate-900">CommerceFlow</h1>
              <p className="text-xs text-slate-500">
                ACID Inventory Locking · Redis Cache · WebSocket Order Tracking
              </p>
            </div>
          </div>

          <nav aria-label="Primary" className="flex flex-wrap items-center gap-2">
            <button
              type="button"
              aria-current={activeTab === "catalog" ? "page" : undefined}
              onClick={() => setActiveTab("catalog")}
              className={`rounded-lg px-3 py-2 text-sm font-medium ${
                activeTab === "catalog" ? "bg-emerald-700 text-white" : "text-slate-700 hover:bg-slate-100"
              }`}
            >
              Catalog &amp; Cart ({cart.reduce((s, c) => s + c.quantity, 0)})
            </button>
            <button
              type="button"
              aria-current={activeTab === "orders" ? "page" : undefined}
              onClick={() => setActiveTab("orders")}
              className={`rounded-lg px-3 py-2 text-sm font-medium ${
                activeTab === "orders" ? "bg-emerald-700 text-white" : "text-slate-700 hover:bg-slate-100"
              }`}
            >
              Live Orders ({orders.length})
            </button>
            {(user?.role === "seller" || user?.role === "admin") && (
              <button
                type="button"
                aria-current={activeTab === "admin" ? "page" : undefined}
                onClick={() => setActiveTab("admin")}
                className={`rounded-lg px-3 py-2 text-sm font-medium ${
                  activeTab === "admin" ? "bg-emerald-700 text-white" : "text-slate-700 hover:bg-slate-100"
                }`}
              >
                Seller &amp; Admin Console
              </button>
            )}
          </nav>

          <div className="flex flex-wrap items-center gap-2">
            {DEMO_USERS.map((d) => (
              <button
                key={d.email}
                type="button"
                onClick={() => demoLogin(d.email)}
                className={`rounded-lg border px-2.5 py-1.5 text-xs font-semibold ${
                  user?.email === d.email
                    ? "border-emerald-700 bg-emerald-50 text-emerald-900"
                    : "border-slate-300 bg-white text-slate-700 hover:bg-slate-50"
                }`}
              >
                {d.label}
              </button>
            ))}
          </div>
        </div>
      </header>

      <main className="mx-auto max-w-7xl px-4 py-6 sm:px-6">
        {wsConnected && (
          <div className="mb-4 flex flex-wrap items-center justify-between rounded-xl border border-emerald-200 bg-emerald-50 px-4 py-2 text-xs text-emerald-900">
            <span>
              <strong>WebSocket Connected:</strong> Real-time order tracking active for {user?.full_name} ({user?.role})
            </span>
            {lastWsEvent && <span className="font-mono font-semibold">Latest push: {lastWsEvent}</span>}
          </div>
        )}

        {activeTab === "catalog" && (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            <section className="space-y-4 lg:col-span-8">
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-200 bg-white p-4">
                <search className="flex-1">
                  <form
                    onSubmit={(e) => {
                      e.preventDefault();
                      loadProducts(searchQ, category);
                    }}
                    className="flex gap-2"
                  >
                    <label htmlFor="catalog-search" className="sr-only">
                      Search catalog
                    </label>
                    <input
                      id="catalog-search"
                      type="search"
                      value={searchQ}
                      onChange={(e) => setSearchQ(e.target.value)}
                      placeholder="Search hardware, monitors, SSDs..."
                      className="flex-1 rounded-lg border border-slate-300 px-3 py-2 text-sm"
                    />
                    <button
                      type="submit"
                      className="rounded-lg bg-slate-900 px-4 py-2 text-sm font-medium text-white hover:bg-slate-800"
                    >
                      Search
                    </button>
                  </form>
                </search>

                <div className="flex flex-wrap gap-1.5">
                  {["", "Peripherals", "Displays", "Storage", "Audio", "Accessories"].map((cat) => (
                    <button
                      key={cat || "All"}
                      type="button"
                      onClick={() => {
                        setCategory(cat);
                        loadProducts(searchQ, cat);
                      }}
                      className={`rounded-full px-3 py-1 text-xs font-medium ${
                        category === cat
                          ? "bg-emerald-700 text-white"
                          : "bg-slate-100 text-slate-700 hover:bg-slate-200"
                      }`}
                    >
                      {cat || "All"}
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {products.map((p) => (
                  <article key={p.id} className="flex flex-col justify-between rounded-xl border border-slate-200 bg-white p-5 shadow-xs">
                    <div>
                      <div className="flex items-center justify-between text-xs text-slate-500">
                        <span className="font-mono">{p.sku}</span>
                        <span className="rounded bg-slate-100 px-2 py-0.5 font-medium text-slate-700">
                          {p.category}
                        </span>
                      </div>
                      <h2 className="mt-2 text-base font-bold text-slate-900">{p.name}</h2>
                      <p className="mt-1 text-xs text-slate-600">{p.description}</p>
                    </div>

                    <div className="mt-4 flex items-center justify-between border-t border-slate-100 pt-3">
                      <div>
                        <p className="text-lg font-bold text-emerald-800">{formatINR(p.price_paise)}</p>
                        <p className="text-xs text-slate-500">
                          {p.stock_quantity > 0 ? `${p.stock_quantity} in stock` : "Out of stock"}
                        </p>
                      </div>
                      <div className="flex gap-2">
                        <button
                          type="button"
                          onClick={async () => {
                            const r = await cfFetch<{ recommendations: Product[] }>(
                              `/api/products/${p.id}/recommendations`
                            );
                            setSelectedRecs({ productName: p.name, items: r.recommendations });
                          }}
                          className="rounded-lg border border-slate-300 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50"
                        >
                          Similar
                        </button>
                        <button
                          type="button"
                          disabled={p.stock_quantity <= 0}
                          onClick={() => addToCart(p)}
                          className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800 disabled:opacity-40"
                        >
                          Add to Cart
                        </button>
                      </div>
                    </div>
                  </article>
                ))}
              </div>

              {selectedRecs && (
                <section className="rounded-xl border border-emerald-200 bg-white p-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-sm font-bold text-slate-900">
                      Recommended with {selectedRecs.productName}
                    </h3>
                    <button
                      type="button"
                      onClick={() => setSelectedRecs(null)}
                      className="text-xs text-slate-500 hover:text-slate-900"
                    >
                      Dismiss
                    </button>
                  </div>
                  <div className="mt-3 grid grid-cols-1 gap-3 sm:grid-cols-2">
                    {selectedRecs.items.map((rec) => (
                      <div key={rec.id} className="flex items-center justify-between rounded-lg bg-slate-50 p-3 text-xs">
                        <div>
                          <div className="font-semibold text-slate-900">{rec.name}</div>
                          <div className="text-emerald-800">{formatINR(rec.price_paise)}</div>
                        </div>
                        <button
                          type="button"
                          onClick={() => addToCart(rec)}
                          className="rounded bg-emerald-700 px-2.5 py-1 font-semibold text-white"
                        >
                          + Add
                        </button>
                      </div>
                    ))}
                  </div>
                </section>
              )}
            </section>

            <aside className="h-fit rounded-xl border border-slate-200 bg-white p-5 shadow-xs lg:col-span-4">
              <h2 className="text-base font-bold text-slate-900">Transaction-Safe Cart</h2>
              <p className="mt-1 text-xs text-slate-500">
                Uses <code className="font-mono">SELECT ... FOR UPDATE</code> + <code className="font-mono">Idempotency-Key</code>.
              </p>

              {cart.length === 0 ? (
                <p className="mt-4 text-sm text-slate-500">Your cart is empty.</p>
              ) : (
                <ul className="mt-4 space-y-2.5">
                  {cart.map((item) => (
                    <li key={item.product_id} className="flex items-center justify-between rounded-lg bg-slate-50 p-3 text-xs">
                      <div>
                        <div className="font-semibold text-slate-900">{item.name}</div>
                        <div className="text-slate-500">
                          Qty: {item.quantity} · {formatINR(item.price_paise * item.quantity)}
                        </div>
                      </div>
                      <button
                        type="button"
                        onClick={async () => {
                          await cfFetch(`/api/cart/${item.product_id}`, { method: "DELETE", token });
                          setCart((prev) => prev.filter((c) => c.product_id !== item.product_id));
                        }}
                        className="text-rose-700 hover:underline"
                      >
                        Remove
                      </button>
                    </li>
                  ))}
                </ul>
              )}

              <form onSubmit={handleCheckout} className="mt-5 space-y-3 border-t border-slate-200 pt-4">
                <div>
                  <label htmlFor="ship-addr" className="block text-xs font-semibold text-slate-700">
                    Shipping Address
                  </label>
                  <textarea
                    id="ship-addr"
                    rows={2}
                    required
                    value={shippingAddress}
                    onChange={(e) => setShippingAddress(e.target.value)}
                    className="mt-1 w-full rounded-lg border border-slate-300 px-3 py-2 text-xs"
                  />
                </div>
                <div className="flex items-center justify-between text-sm font-bold">
                  <span>Total</span>
                  <span className="text-emerald-800">{formatINR(cartTotalPaise)}</span>
                </div>
                <button
                  type="submit"
                  disabled={!token || cart.length === 0 || checkingOut}
                  className="w-full rounded-lg bg-emerald-700 px-4 py-2.5 text-sm font-semibold text-white hover:bg-emerald-800 disabled:opacity-50"
                >
                  {checkingOut ? "Reserving Stock & Paying..." : "Checkout (Test-Mode Pay)"}
                </button>
                {checkoutMsg && (
                  <p role="status" className="rounded-lg bg-slate-100 p-2.5 text-xs text-slate-800">
                    {checkoutMsg}
                  </p>
                )}
              </form>
            </aside>
          </div>
        )}

        {activeTab === "orders" && (
          <section className="rounded-xl border border-slate-200 bg-white p-6 shadow-xs">
            <h2 className="text-lg font-bold text-slate-900">Real-Time Order Tracking</h2>
            <p className="mt-1 text-sm text-slate-600">
              State machine transitions (<code className="font-mono">PAID -&gt; CONFIRMED -&gt; PACKED -&gt; SHIPPED -&gt; DELIVERED</code>) broadcast live over WebSockets.
            </p>
            <div className="mt-4 space-y-3">
              {orders.length === 0 && (
                <p className="text-sm text-slate-500">Sign in and place an order to see live state updates.</p>
              )}
              {orders.map((o) => {
                const nextStatus = NEXT_STATUS[o.status];
                const canAdvance = (user?.role === "admin" || user?.role === "seller") && nextStatus;
                const canCancel =
                  (o.status === "PAID" || o.status === "CONFIRMED") &&
                  (user?.role === "customer" || user?.role === "admin");

                return (
                  <div key={o.id} className="flex flex-wrap items-center justify-between gap-4 rounded-xl border border-slate-200 p-4">
                    <div>
                      <div className="flex items-center gap-2">
                        <span className="font-mono text-xs font-bold text-slate-700">#{o.id.slice(0, 8)}</span>
                        <span className="rounded-full bg-emerald-100 px-2.5 py-0.5 text-xs font-semibold text-emerald-900">
                          {o.status}
                        </span>
                        <span className="text-sm font-bold text-slate-900">{formatINR(o.total_paise)}</span>
                      </div>
                      <p className="mt-1 text-xs text-slate-500">
                        Ref: {o.payment_ref} · Ship to: {o.shipping_address}
                      </p>
                    </div>
                    <div className="flex gap-2">
                      {canAdvance && (
                        <button
                          type="button"
                          onClick={() => handleAdvanceStatus(o.id, nextStatus)}
                          className="rounded-lg bg-emerald-700 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-800"
                        >
                          Advance -&gt; {nextStatus}
                        </button>
                      )}
                      {canCancel && (
                        <button
                          type="button"
                          onClick={() => handleAdvanceStatus(o.id, "CANCELLED")}
                          className="rounded-lg border border-rose-300 px-3 py-1.5 text-xs font-semibold text-rose-700 hover:bg-rose-50"
                        >
                          Cancel &amp; Restock
                        </button>
                      )}
                    </div>
                  </div>
                );
              })}
            </div>
          </section>
        )}

        {activeTab === "admin" && analytics && (
          <div className="space-y-6">
            <div className="grid grid-cols-1 gap-4 sm:grid-cols-3">
              <div className="rounded-xl border border-slate-200 bg-white p-5">
                <p className="text-xs font-semibold uppercase text-slate-500">Gross Revenue</p>
                <p className="mt-1 text-2xl font-bold text-emerald-800">
                  {formatINR(Number(analytics.summary.gross_revenue_paise))}
                </p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-5">
                <p className="text-xs font-semibold uppercase text-slate-500">Active Orders</p>
                <p className="mt-1 text-2xl font-bold text-slate-900">{analytics.summary.active_orders}</p>
              </div>
              <div className="rounded-xl border border-slate-200 bg-white p-5">
                <p className="text-xs font-semibold uppercase text-slate-500">Dead-Letter Queue</p>
                <p className="mt-1 text-2xl font-bold text-slate-900">{dlqJobs.length}</p>
              </div>
            </div>

            <div className="rounded-xl border border-slate-200 bg-white p-5">
              <h2 id="inv-table-caption" className="mb-3 text-base font-bold text-slate-900">
                Inventory Management &amp; Cache Invalidation
              </h2>
              <div tabIndex={0} role="region" aria-labelledby="inv-table-caption" className="table-wrapper">
                <table className="w-full border-collapse text-left text-sm">
                  <thead>
                    <tr className="border-b border-slate-200 text-xs uppercase text-slate-500">
                      <th className="py-2 pr-3">SKU</th>
                      <th className="py-2 pr-3">Product</th>
                      <th className="py-2 pr-3">Price</th>
                      <th className="py-2 pr-3">Stock</th>
                      <th className="py-2">Update</th>
                    </tr>
                  </thead>
                  <tbody>
                    {products.map((p) => (
                      <tr key={p.id} className="border-b border-slate-100">
                        <td className="py-2 pr-3 font-mono text-xs">{p.sku}</td>
                        <th scope="row" className="py-2 pr-3 font-medium">{p.name}</th>
                        <td className="py-2 pr-3">{formatINR(p.price_paise)}</td>
                        <td className="py-2 pr-3">{p.stock_quantity}</td>
                        <td className="flex items-center gap-2 py-2">
                          <input
                            type="number"
                            min={0}
                            aria-label={`Stock for ${p.name}`}
                            value={stockDraft[p.id] ?? p.stock_quantity}
                            onChange={(e) =>
                              setStockDraft((prev) => ({ ...prev, [p.id]: Number(e.target.value) }))
                            }
                            className="w-20 rounded border border-slate-300 px-2 py-1 text-xs"
                          />
                          <button
                            type="button"
                            onClick={() => handleStockUpdate(p.id, stockDraft[p.id] ?? p.stock_quantity)}
                            className="rounded bg-slate-900 px-2.5 py-1 text-xs font-medium text-white"
                          >
                            Save
                          </button>
                        </td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
            </div>
          </div>
        )}
      </main>
    </div>
  );
}

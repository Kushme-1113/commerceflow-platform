const BASE_URL = process.env.LOAD_TEST_URL || "http://127.0.0.1:4000";
const CONCURRENCY = Number(process.env.CONCURRENCY || 20);
const TOTAL_REQUESTS = Number(process.env.TOTAL_REQUESTS || 200);

async function main() {
  const latencies = [];
  let errors = 0;

  const startAll = performance.now();
  let nextIdx = 0;

  async function worker() {
    while (true) {
      const idx = nextIdx++;
      if (idx >= TOTAL_REQUESTS) break;
      const t0 = performance.now();
      try {
        const res = await fetch(`${BASE_URL}/api/products?page=1&limit=12`);
        if (!res.ok) errors++;
        await res.arrayBuffer();
      } catch {
        errors++;
      }
      latencies.push(performance.now() - t0);
    }
  }

  await Promise.all(Array.from({ length: CONCURRENCY }, () => worker()));
  const totalSec = (performance.now() - startAll) / 1000;
  latencies.sort((a, b) => a - b);
  const pct = (p) => latencies[Math.min(latencies.length - 1, Math.floor((p / 100) * latencies.length))] || 0;

  console.log(
    JSON.stringify(
      {
        target: `${BASE_URL}/api/products?page=1&limit=12`,
        concurrency: CONCURRENCY,
        totalRequests: TOTAL_REQUESTS,
        durationSeconds: Number(totalSec.toFixed(2)),
        rps: Number((TOTAL_REQUESTS / totalSec).toFixed(1)),
        errors,
        p50Ms: Number(pct(50).toFixed(2)),
        p95Ms: Number(pct(95).toFixed(2)),
        p99Ms: Number(pct(99).toFixed(2)),
      },
      null,
      2
    )
  );
}

main();

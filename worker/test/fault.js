// Test-only entry point: the real relay with upstream failures injected, to exercise the stale/backoff paths.
//   npx wrangler@4 dev test/fault.js --port 8787
// fleet_ld: first request succeeds, every later one fails (network error)
// alerts:   always answers 429 with Retry-After: 120
import relay from "../src/index.js";

const realFetch = globalThis.fetch;
let flota = 0;
globalThis.fetch = async (input, init) => {
  const url = typeof input === "string" ? input : input.url;
  if (url.includes("flotaLD")) {
    flota++;
    console.log(`[fault] upstream flotaLD attempt ${flota}`);
    if (flota > 1) throw new TypeError("simulated network failure");
  }
  if (url.includes("alerts.json")) {
    console.log("[fault] upstream alerts attempt -> 429");
    return new Response("slow down", { status: 429, headers: { "Retry-After": "120" } });
  }
  return realFetch(input, init);
};
export default relay;

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import assert from "node:assert/strict";
const base = new URL(process.argv[2]);
if (base.protocol !== "https:" && base.hostname !== "127.0.0.1")
  throw Error("Expected HTTPS or loopback");
const start = performance.now();
async function timed(label, fn) {
  const t = performance.now();
  try {
    return await fn();
  } finally {
    console.log(label, Math.round(performance.now() - t), "ms");
  }
}
const client = new Client({
  name: "twiggy-production-check",
  version: "1.0.0",
});
try {
  const token = await timed("eval token", async () => {
    const r = await fetch(new URL("/api/eval/token", base), {
      method: "POST",
      redirect: "error",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        city: "Bengaluru",
        diet: "veg",
        allergens: [],
        budget: 500,
      }),
    });
    assert.equal(r.status, 200);
    const { token } = await r.json();
    assert.ok(token);
    return token;
  });
  await timed("connect", () =>
    client.connect(
      new StreamableHTTPClientTransport(new URL("/mcp", base), {
        requestInit: {
          headers: { authorization: "Bearer " + token },
          redirect: "error",
        },
      }),
    ),
  );
  const { tools } = await timed("list", () => client.listTools());
  assert.equal(tools.length, 8);
  async function call(name, args = {}) {
    const r = await timed(name, () =>
      client.callTool({ name, arguments: args }),
    );
    if (r.isError || !r.structuredContent) throw Error(name + " failed");
    return r.structuredContent;
  }
  const results = await call("search_restaurants", { q: "Mysore Masala Dosa" });
  assert.ok(results.restaurants.some((r) => r.id === "R001" && r.is_open));
  const menu = await call("get_menu", { restaurantId: "R001" });
  assert.ok(menu.dishes.some((d) => d.id === "D0001" && d.price === 343));
  await call("add_to_cart", { dishId: "D0001", quantity: 1 });
  assert.equal((await call("view_cart")).total, 343);
  const preview = await call("preview_order");
  assert.equal(preview.total, 343);
  assert.equal(preview.needsAcknowledgement, false);
  const { orderId } = await call("place_order", {
    confirmationId: preview.confirmationId,
  });
  try {
    assert.equal((await call("track_order", { orderId })).orderId, orderId);
  } finally {
    assert.equal((await call("cancel_order", { orderId })).status, "CANCELLED");
  }
  console.log(
    "PASS: order placed, tracked and cancelled in",
    Math.round(performance.now() - start),
    "ms",
  );
} finally {
  await client.close();
}

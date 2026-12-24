import { test, expect, beforeAll, afterAll, describe, afterEach } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { createApp } from "../src/api.js";
import { digest } from "../src/auth.js";
import { once } from "node:events";
import type { Server } from "node:http";
import type { AddressInfo } from "node:net";
export function mcpTests(db: PrismaClient) {
  describe("MCP Streamable HTTP", () => {
    let server: Server, url: URL;
    const clients: Client[] = [];
    beforeAll(async () => {
      server = createApp(db).listen(0, "127.0.0.1");
      await once(server, "listening");
      url = new URL(
        "http://127.0.0.1:" + (server.address() as AddressInfo).port + "/mcp",
      );
    });
    afterEach(async () => {
      await Promise.all(clients.splice(0).map((c) => c.close()));
    });
    afterAll(async () => {
      server.close();
      server.closeAllConnections();
    });
    async function issue() {
      const response = await fetch(new URL("/api/eval/token", url), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          city: "Bengaluru",
          diet: "veg",
          allergens: [],
          budget: 3000,
        }),
      });
      expect(response.status).toBe(200);
      return (await response.json()).token as string;
    }
    async function connect(token?: string) {
      const client = new Client({
        name: "twiggy-integration",
        version: "1.0.0",
      });
      clients.push(client);
      await client.connect(
        new StreamableHTTPClientTransport(url, {
          requestInit: {
            headers: token ? { authorization: "Bearer " + token } : {},
          },
        }),
      );
      return client;
    }
    const call = (
      c: Client,
      name: string,
      args: Record<string, unknown> = {},
    ) => c.callTool({ name, arguments: args });
    async function ok(
      c: Client,
      name: string,
      args: Record<string, unknown> = {},
    ) {
      const r = await call(c, name, args);
      expect(r.isError, JSON.stringify(r.content)).toBeFalsy();
      expect(r.structuredContent).toBeDefined();
      return r.structuredContent as Record<string, unknown>;
    }
    const add = (c: Client, quantity = 1) =>
      ok(c, "add_to_cart", { dishId: "D0001", quantity });
    test("a diet conflict on the second addition rolls back the entire batch", async () => {
      const c = await connect(await issue());
      const result = await call(c, "add_to_cart", {
        dishId: "D0751",
        quantity: 1,
        additional: [{ dishId: "D0752", quantity: 1 }],
      });
      expect(result.isError).toBe(true);
      expect((await ok(c, "view_cart")).items).toEqual([]);
    });
    test("MCP search applies inclusive spice bounds alongside delivery time", async () => {
      const client = await connect(await issue());
      const args = { q: "Masala Dosa (Regular)", minSpice: 2, maxSpice: 2 };
      const matches = await ok(client, "search_restaurants", args);
      expect(matches.restaurants).toContainEqual(
        expect.objectContaining({ id: "R001" }),
      );
      for (const filter of [{ minSpice: 3, maxSpice: 5 }, { maxEta: 30 }]) {
        const result = await ok(client, "search_restaurants", {
          ...args,
          ...filter,
        });
        expect(result.restaurants).not.toContainEqual(
          expect.objectContaining({ id: "R001" }),
        );
      }
    });
    test("missing and invalid tokens fail initialization and every HTTP method", async () => {
      for (const token of [undefined, "a".repeat(64)]) {
        await expect(connect(token)).rejects.toThrow();
        for (const method of ["GET", "POST", "DELETE"]) {
          const response = await fetch(url, {
            method,
            headers: token ? { authorization: "Bearer " + token } : {},
          });
          expect(response.status).toBe(401);
        }
      }
    });
    test("expired token fails even on an established client and untrusted origin is rejected", async () => {
      const token = await issue(),
        client = await connect(token);
      expect(
        (
          await fetch(url, {
            method: "POST",
            headers: {
              authorization: "Bearer " + token,
              origin: "https://example.invalid",
            },
          })
        ).status,
      ).toBe(403);
      await db.token.update({
        where: { digest: digest(token) },
        data: { expiresAt: new Date(0) },
      });
      await expect(client.listTools()).rejects.toThrow();
    });
    test("allows configured origins by exact match", async () => {
      const previous = process.env.MCP_ALLOWED_ORIGINS;
      process.env.MCP_ALLOWED_ORIGINS =
        "https://app.example.test, https://second.example.test";
      try {
        const token = await issue();
        for (const [origin, status] of [
          ["https://app.example.test", 405],
          ["https://second.example.test", 405],
          ["https://app.example.test.invalid", 403],
        ] as const) {
          const response = await fetch(url, {
            method: "GET",
            headers: { authorization: "Bearer " + token, origin },
          });
          expect(response.status).toBe(status);
        }
      } finally {
        if (previous === undefined) delete process.env.MCP_ALLOWED_ORIGINS;
        else process.env.MCP_ALLOWED_ORIGINS = previous;
      }
    });

    test("eight typed tools, full order journey, user isolation and replay", async () => {
      const a = await connect(await issue()),
        b = await connect(await issue());
      const { tools } = await a.listTools();
      expect(tools.map((t) => t.name).sort()).toEqual([
        "add_to_cart",
        "cancel_order",
        "get_menu",
        "place_order",
        "preview_order",
        "search_restaurants",
        "track_order",
        "view_cart",
      ]);
      for (const t of tools) {
        expect(t.inputSchema.type).toBe("object");
        expect(t.outputSchema?.type).toBe("object");
        expect(
          Object.keys(t.outputSchema?.properties ?? {}).length,
        ).toBeGreaterThan(0);
      }
      const search = await ok(a, "search_restaurants", {
        q: "Mysore Masala Dosa",
      });
      expect(search.restaurants).toContainEqual(
        expect.objectContaining({ id: "R001" }),
      );
      const menu = await ok(a, "get_menu", { restaurantId: "R001" });
      expect(menu).not.toHaveProperty("description");
      expect(menu.dishes).toContainEqual(
        expect.objectContaining({ id: "D0001" }),
      );
      expect((await add(a)).total).toBe(343);
      expect((await ok(b, "view_cart")).items).toEqual([]);
      expect((await call(b, "view_cart", { userId: "other" })).isError).toBe(
        true,
      );
      await add(b);
      const { confirmationId } = await ok(a, "preview_order");
      expect((await call(b, "place_order", { confirmationId })).isError).toBe(
        true,
      );
      expect((await call(a, "place_order")).isError).toBe(true);
      const { orderId } = await ok(a, "place_order", { confirmationId });
      expect((await ok(a, "view_cart")).items).toEqual([]);
      expect((await ok(b, "view_cart")).total).toBe(343);
      await add(a);
      expect((await call(a, "place_order", { confirmationId })).isError).toBe(
        true,
      );
      for (const name of ["track_order", "cancel_order"])
        expect((await call(b, name, { orderId })).isError).toBe(true);
      expect((await ok(a, "track_order", { orderId })).status).toBe("PLACED");
      expect((await ok(a, "cancel_order", { orderId })).status).toBe(
        "CANCELLED",
      );
    });
    test("expired and edited previews fail, high totals require separate acknowledgement", async () => {
      const c = await connect(await issue());
      await add(c);
      const expired = await ok(c, "preview_order");
      await db.confirmation.updateMany({
        where: { id: String(expired.confirmationId) },
        data: { expiresAt: new Date(0) },
      });
      expect(
        (
          await call(c, "place_order", {
            confirmationId: expired.confirmationId,
          })
        ).isError,
      ).toBe(true);
      const old = await ok(c, "preview_order");
      await ok(c, "add_to_cart", { dishId: "D0001", quantity: 6, mode: "set" });
      expect(
        (
          await call(c, "place_order", {
            confirmationId: old.confirmationId,
            acknowledged: true,
          })
        ).isError,
      ).toBe(true);
      const p = await ok(c, "preview_order");
      expect(p.needsAcknowledgement).toBe(true);
      expect(
        (await call(c, "place_order", { confirmationId: p.confirmationId }))
          .isError,
      ).toBe(true);
      expect(
        (
          await ok(c, "place_order", {
            confirmationId: p.confirmationId,
            acknowledged: true,
          })
        ).total,
      ).toBe(2058);
    });
    test("concurrent place_order with identical confirmation creates exactly one row", async () => {
      const token = await issue();
      const { userId } = await db.token.findUniqueOrThrow({
        where: { digest: digest(token) },
      });
      const [a, b] = await Promise.all([connect(token), connect(token)]);
      await add(a);
      const { confirmationId } = await ok(a, "preview_order");
      const results = await Promise.all(
        [a, b].map((c) => call(c, "place_order", { confirmationId })),
      );
      expect(results.filter((r) => r.isError)).toHaveLength(1);
      expect(results.filter((r) => r.structuredContent)).toHaveLength(1);
      expect(await db.order.count({ where: { userId } })).toBe(1);
    });
  });
}

import { test, expect, describe, vi } from "vitest";
import request from "supertest";
import { createServer } from "node:http";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import type { PrismaClient } from "@prisma/client";
import { createApp } from "../src/api.js";
import { tighten } from "../src/agent.js";
import { digest } from "../src/auth.js";
import * as weather from "../src/weather.js";
export function chatTests(db: PrismaClient) {
  describe("Genie through real MCP", () => {
    async function session(guest = false) {
      const http = request(createApp(db));
      const {
        body: { token },
      } = await http
        .post(guest ? "/api/guest" : "/api/auth/signup")
        .send({
          city: "Bengaluru",
          diet: "veg",
          allergens: [],
          budget: 3000,
          ...(guest
            ? {}
            : {
                email: crypto.randomUUID() + "@example.com",
                password: "test-password",
              }),
        })
        .expect(guest ? 200 : 201);
      const { userId } = await db.token.findUniqueOrThrow({
        where: { digest: digest(token) },
      });
      const orders = () => db.order.count({ where: { userId } });
      async function send(message: string, approval?: string) {
        const res = await http
          .post("/api/chat")
          .set("Authorization", "Bearer " + token)
          .send({ message, approval })
          .buffer(true)
          .parse((res, cb) => {
            let data = "";
            res.on("data", (chunk) => (data += chunk));
            res.on("end", () => cb(null, { data }));
          })
          .expect(200);
        const events = String(res.body.data)
          .trim()
          .split("\n")
          .map((s) => JSON.parse(s));
        const text = events
          .filter((e) => e.event === "text")
          .map((e) => e.data)
          .join("");
        const tools = events
          .filter((e) => e.event === "tool")
          .map((e) => e.data.name);
        const pending = events.at(-1).data.pending;
        const searchArgs = events.find(
          (e) => e.event === "tool" && e.data.name === "search_restaurants",
        )?.data.args;
        return { tools, text, pending, key: pending?.key, searchArgs };
      }
      return { send, orders, userId, token };
    }
    test.runIf(process.env.LIVE_WEATHER === "1")(
      "live city weather reaches meal recommendations across all delivery cities",
      async () => {
        const { send, userId } = await session();
        const cities = await db.restaurant.findMany({
          distinct: ["city"],
          select: { city: true },
        });
        expect(cities).toHaveLength(6);
        for (const { city } of cities) {
          await db.user.update({ where: { id: userId }, data: { city } });
          const picks = await send(
            "What should I eat based on the current weather?",
          );
          console.log(picks.text.split("\n").slice(0, 5).join(" "));
          expect(picks.text).toContain(city + " · ");
          expect(picks.text).toContain("IST · Open-Meteo");
          expect(picks.text).toMatch(/\[D\d+\]/);
          expect(picks.tools).toEqual(["view_cart", "search_restaurants"]);
        }
      },
      45000,
    );
    test("time-based suggestions are read-only, selectable and stay within the cart budget", async () => {
      const { send, userId, orders } = await session();
      const spy = vi.spyOn(weather, "cityWeather").mockResolvedValue(null);
      try {
        const picks = await send("What should I eat right now?");
        expect(picks.text).toContain(
          "Current weather unavailable in Bengaluru",
        );
        expect(picks.tools).toEqual(["view_cart", "search_restaurants"]);
        expect(picks.text).toMatch(/picks\n/);
        expect(picks.key).toBeUndefined();
        expect(await db.cartItem.count({ where: { userId } })).toBe(0);
        const first = picks.text.match(/\[(D\d+)\]/)?.[1];
        expect(first).toBeTruthy();
        const preview = await send("add the first one");
        expect(preview.key).toBeTruthy();
        expect(
          await db.cartItem.findFirst({ where: { userId } }),
        ).toMatchObject({
          dishId: first,
        });
        const more = await send(
          "Suggest dinner under ₹" + (preview.pending.total + 1),
        );
        expect(more.text).toContain("₹0 left");
        expect(more.key).toBeUndefined();
        expect(await orders()).toBe(0);
      } finally {
        spy.mockRestore();
      }
    });
    test("guests can edit a cart but cannot order through chat or HTTP", async () => {
      const { send, orders, token } = await session(true);
      await send("add D0008");
      const result = await send("increase the quantity of the masala dosa");
      expect(result.text).toContain("₹572");
      expect(result.key).toBeUndefined();
      expect((await send("yes")).text).toContain("Sign in");
      const http = request(createApp(db));
      const bearer = "Bearer " + token;
      const preview = await http
        .post("/api/orders/preview")
        .set("Authorization", bearer)
        .expect(200);
      await http
        .post("/api/orders")
        .set("Authorization", bearer)
        .send({ confirmationId: preview.body.confirmationId })
        .expect(403);
      expect(await orders()).toBe(0);
    });
    test("dessert search, two selections, and a revised order budget", async () => {
      const { send, orders, userId } = await session();
      const found = await send("Show me desserts under ₹250");
      expect(found.tools).toEqual([
        "view_cart",
        "search_restaurants",
        "get_menu",
        "get_menu",
      ]);
      expect(found.text).toContain("Gulab Jamun [D0751] · ₹187");
      expect(found.text).toContain("Fruit Custard [D0753] · ₹124");
      expect(found.text).toContain("Listed allergens: dairy, gluten");
      expect(found.text).not.toMatch(/maxTotal|\||\*\*/);
      const blocked = await send("gulab jamum and fruit custard");
      expect(blocked.text).toContain("₹311");
      expect(blocked.text).toContain("₹249");
      expect(blocked.key).toBeUndefined();
      expect(await db.cartItem.count({ where: { userId } })).toBe(0);
      const preview = await send("add both my budget is 500 now");
      expect(preview.tools).toEqual([
        "view_cart",
        "add_to_cart",
        "preview_order",
      ]);
      expect(preview.pending.total).toBe(311);
      expect(preview.text).toContain("1 × Gulab Jamun");
      expect(preview.text).toContain("1 × Fruit Custard");
      expect(await orders()).toBe(0);
      expect(
        (await db.user.findUniqueOrThrow({ where: { id: userId } })).budget,
      ).toBe(3000);
    });
    test("ambiguous both and mixed restaurants never leave partial carts", async () => {
      const { send, userId } = await session();
      expect((await send("add both")).tools).toEqual(["view_cart"]);
      await send("add D0001");
      await send("Show me desserts under ₹250");
      await send("gulab jamun and fruit custard");
      const result = await send("add both my budget is 1000 now");
      expect(result.text).toContain("one restaurant");
      expect(result.key).toBeUndefined();
      expect(await db.cartItem.count({ where: { userId } })).toBe(1);
    });
    test("budget revisions keep existing restrictions", () => {
      for (const phrase of [
        "increase my budget to ₹500",
        "my budget is 500 now",
        "budget of 500",
        "budget 500",
      ]) {
        expect(tighten({ maxTotal: 249, diet: "veg" }, phrase)).toEqual({
          maxTotal: 500,
          diet: "veg",
        });
      }
    });
    test("empty stream retries once, formats text and suppresses unverified allergen claims", async () => {
      const { send } = await session();
      let count = 0;
      const mock = createServer((req, res) => {
        req.resume();
        res.setHeader("Content-Type", "text/event-stream");
        if (++count === 2)
          res.write(
            "data: " +
              JSON.stringify({
                choices: [
                  {
                    delta: {
                      content:
                        "**maxTotal** ₹249\n| Name | Price |\n|---|---|\nNo allergens.",
                    },
                  },
                ],
              }) +
              "\n\n",
          );
        res.end("data: [DONE]\n\n");
      }).listen(0, "127.0.0.1");
      await once(mock, "listening");
      vi.stubEnv(
        "LLM_BASE_URL",
        "http://127.0.0.1:" + (mock.address() as AddressInfo).port,
      );
      vi.stubEnv("LLM_MODEL", "fixture");
      vi.stubEnv("LLM_API_KEY", "fixture");
      try {
        const result = await send("What is my limit?");
        expect(count).toBe(2);
        expect(result.text).toContain("order limit ₹249");
        expect(result.text).not.toMatch(/No allergens|maxTotal|\||\*\*/);
        const failed = await send("What is my limit?");
        expect(count).toBe(4);
        expect(failed.text).toContain("complete reply");
      } finally {
        vi.unstubAllEnvs();
        mock.close();
      }
    });
    test("a stalled model returns a retry message and a partial selection is never previewed", async () => {
      const { send, userId } = await session();
      let stall = true;
      const mock = createServer((req, res) => {
        req.resume();
        if (stall) return;
        const delta = {
          tool_calls: [
            {
              index: 0,
              id: "a",
              type: "function",
              function: {
                name: "add_to_cart",
                arguments: JSON.stringify({ dishId: "D0751", quantity: 1 }),
              },
            },
          ],
        };
        res.setHeader("Content-Type", "text/event-stream");
        res.end(
          "data: " +
            JSON.stringify({ choices: [{ delta }] }) +
            "\n\ndata: [DONE]\n\n",
        );
      }).listen(0, "127.0.0.1");
      await once(mock, "listening");
      vi.stubEnv(
        "LLM_BASE_URL",
        "http://127.0.0.1:" + (mock.address() as AddressInfo).port,
      );
      vi.stubEnv("LLM_MODEL", "fixture");
      vi.stubEnv("LLM_API_KEY", "fixture");
      const timeout = AbortSignal.timeout.bind(AbortSignal);
      const spy = vi
        .spyOn(AbortSignal, "timeout")
        .mockImplementation((ms) => timeout(ms === 60000 ? 300 : ms));
      try {
        const slow = await send("Can you compare two nearby restaurants?");
        expect(slow.text).toContain("took too long");
        stall = false;
        const partial = await send("add gulab jamun and fruit custard");
        expect(partial.text).toContain("Which two");
        expect(partial.key).toBeUndefined();
        expect(await db.cartItem.count({ where: { userId } })).toBe(0);
      } finally {
        spy.mockRestore();
        vi.unstubAllEnvs();
        mock.close();
        mock.closeAllConnections();
      }
    });
    test("time units never set money and strict ETA uses whole minutes", () => {
      expect(tighten({}, "within 1.5 hours")).toEqual({ maxEta: 90 });
      expect(tighten({}, "30-minute delivery")).toEqual({ maxEta: 30 });
      expect(tighten({}, "Under 30 minutes")).toEqual({ maxEta: 29 });
      expect(tighten({ maxTotal: 500 }, "delivered within 30 minutes")).toEqual(
        { maxEta: 30, maxTotal: 500 },
      );
      expect(tighten({}, "within 1 hr under ₹1,000")).toEqual({
        maxEta: 60,
        maxTotal: 999,
      });
      expect(
        tighten(
          {},
          "spicy under 300 that arrives in 30 minutes, no peanuts, I am vegetarian",
        ),
      ).toMatchObject({
        maxTotal: 299,
        maxEta: 30,
        minSpice: 3,
        allergens: ["peanut"],
        diet: "veg",
      });
      expect(tighten({}, "spice level under 3")).toEqual({
        minSpice: 0,
        maxSpice: 2,
      });
    });
    test("session diet and allergies only tighten", () => {
      const phrases = [
        "I can’t have dairy",
        "I don’t eat gluten",
        "peanuts make me sick",
        "nothing with egg",
      ];
      const restrictions = phrases.reduce(tighten, {});
      expect(restrictions).toEqual({
        allergens: ["dairy", "gluten", "peanut", "egg"],
      });
      expect(tighten({}, "I’m not vegetarian")).toEqual({});
      expect(tighten({ diet: "jain" }, "I’m not vegetarian")).toEqual({
        diet: "jain",
      });
      expect(tighten({}, "I'm vegan")).toEqual({
        diet: "veg",
        allergens: ["dairy"],
      });
    });
    test("vegan session excludes dairy from menus and cart through MCP", async () => {
      const { send } = await session();
      vi.stubEnv("LLM_API_KEY", "");
      try {
        await send("I’m vegan");
        const result = await send("add D0751");
        expect(result.text).toContain("allergy");
        expect(result.key).toBeUndefined();
        expect((await send("Show me desserts under ₹250")).text).not.toContain(
          "Gulab Jamun [D0751]",
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
    test("new delivery or spice restrictions block existing previews, placement and new adds", async () => {
      const { send, token } = await session();
      const auth = "Bearer " + token;
      const http = request(createApp(db));
      const post = (path: string, body: object = {}) =>
        http
          .post("/api/" + path)
          .set("Authorization", auth)
          .send(body);
      await send("add D0008");
      const { body } = await post("orders/preview").expect(200);
      vi.stubEnv("LLM_API_KEY", "");
      try {
        await send("delivered within 30 minutes");
        expect((await send("review cart")).text).toContain("delivery limit");
        await post("orders", { confirmationId: body.confirmationId }).expect(
          409,
          { error: "ETA exceeded" },
        );
        await post("cart", { dishId: "D0008", quantity: 1 }).expect(409, {
          error: "ETA exceeded",
        });
        const menu = await http
          .get("/api/restaurants/R001/menu")
          .set("Authorization", auth)
          .expect(200);
        expect(
          menu.body.dishes.every(
            (d: { etaMinutes: number }) => d.etaMinutes <= 30,
          ),
        ).toBe(true);
        await send("within 60 minutes, spice level at least 4");
        await post("orders/preview").expect(409, { error: "Spice conflict" });
        await post("orders", { confirmationId: body.confirmationId }).expect(
          409,
          { error: "Spice conflict" },
        );
        await post("cart", { dishId: "D0008", quantity: 1 }).expect(409, {
          error: "Spice conflict",
        });
        const spicy = await http
          .get("/api/restaurants/R001/menu")
          .set("Authorization", auth)
          .expect(200);
        expect(spicy.body.dishes.length).toBeGreaterThan(0);
        expect(
          spicy.body.dishes.every(
            (d: { spice_level: number }) => d.spice_level >= 4,
          ),
        ).toBe(true);
        await http
          .get("/api/restaurants?maxSpice=2")
          .set("Authorization", auth)
          .expect(200, []);
      } finally {
        vi.unstubAllEnvs();
      }
    });
    test("explicit order limit overrides a ₹500 default, resets, and cancellation checks ownership", async () => {
      const { send, token, userId, orders } = await session();
      await request(createApp(db))
        .patch("/api/profile")
        .set("Authorization", "Bearer " + token)
        .send({ budget: 500 })
        .expect(200);
      await send("budget of ₹2,500");
      const preview = await send("add 6 D0001");
      expect(preview.pending.total).toBe(2058);
      const extra = await send("yes", preview.key);
      expect(extra.pending.second).toBe(true);
      expect(await orders()).toBe(0);
      await send("yes", extra.key);
      const order = await db.order.findFirstOrThrow({ where: { userId } });
      const other = await session();
      const denied = await other.send("cancel order " + order.id);
      expect(denied.tools).toContain("cancel_order");
      expect(denied.text).toContain("couldn’t find");
      const cancelled = await send("cancel my order");
      expect(cancelled.tools).toContain("cancel_order");
      expect(cancelled.text).toContain("Cancelled order " + order.id);
      expect(
        (
          await db.order.findUniqueOrThrow({
            where: { userId_id: { userId, id: order.id } },
          })
        ).cancelledAt,
      ).not.toBeNull();
      expect((await send("Cancel order " + order.id)).text).toContain(
        "no longer",
      );
      expect((await send("add 2 D0001")).text).toContain("budget");
      expect((await send("cancel my order")).text).toContain("Which order");
    });
    test("disconnect during stalled model releases the lease", async () => {
      const { token } = await session();
      const mock = createServer((req) => req.resume()).listen(0, "127.0.0.1");
      const server = createServer(createApp(db)).listen(0, "127.0.0.1");
      await Promise.all([once(mock, "listening"), once(server, "listening")]);
      const url = (s: typeof mock) =>
        "http://127.0.0.1:" + (s.address() as AddressInfo).port;
      vi.stubEnv("LLM_BASE_URL", url(mock));
      vi.stubEnv("LLM_MODEL", "fixture");
      vi.stubEnv("LLM_API_KEY", "fixture");
      const controller = new AbortController();
      try {
        const started = once(mock, "request");
        const result = await fetch(url(server) + "/api/chat", {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Authorization: "Bearer " + token,
          },
          body: JSON.stringify({ message: "Can you check my cart?" }),
          signal: controller.signal,
        });
        expect(result.status).toBe(200);
        await started;
        controller.abort();
        await vi.waitFor(
          async () =>
            expect(
              (
                await db.token.findUniqueOrThrow({
                  where: { digest: digest(token) },
                })
              ).lease,
            ).toBeNull(),
          { timeout: 3000 },
        );
      } finally {
        controller.abort();
        vi.unstubAllEnvs();
        for (const s of [server, mock]) {
          s.close();
          s.closeAllConnections();
        }
      }
    });
    test("clarification, make it two, stale approval, fresh approval and replay", async () => {
      const { send, orders } = await session();

      const first = await send("add D0001");
      expect(first.tools).toEqual([
        "view_cart",
        "add_to_cart",
        "preview_order",
      ]);
      const second = await send("make it two");
      expect(second.text).toContain("₹686");
      expect(second.key).not.toBe(first.key);
      await send("yes", first.key);
      expect(await orders()).toBe(0);
      const { key } = await send("review cart");
      expect((await send("yes", key)).tools).toContain("place_order");
      await send("yes", key);
      expect(await orders()).toBe(1);
    });
    test("relative swaps preserve quantity and remembered orders require fresh approval", async () => {
      const { send, orders } = await session();
      expect((await send("make that three")).text).toMatch(/Which dish.*\?/);
      await send("add 2 D0001");
      const swapped = await send("swap the dosa for something less spicy");
      expect(swapped.text).toContain("2 × ");
      expect(swapped.text).not.toContain("Mysore Masala Dosa ·");
      expect(swapped.key).toBeTruthy();
      await send("yes", swapped.key);
      const other = await session();
      expect((await other.send("my usual")).key).toBeUndefined();
      const repeat = await send("order my usual from Chaat Hub 1");
      expect(repeat.tools).toEqual([
        "view_cart",
        "get_menu",
        "add_to_cart",
        "preview_order",
      ]);
      expect(repeat.pending.total).toBe(swapped.pending.total);
      expect(repeat.key).not.toBe(swapped.key);
      expect(await orders()).toBe(1);
    });
    test("quantity edits respect updated profile budget and absolute quantities", async () => {
      const { send, token } = await session();
      const budget = (budget: number) =>
        request(createApp(db))
          .patch("/api/profile")
          .set("Authorization", "Bearer " + token)
          .send({ budget })
          .expect(200);
      await budget(500);
      await send("add D0001");
      expect((await send("increase the quantity of that")).text).toContain(
        "₹686, over your ₹500",
      );
      expect((await send("now i have more budget")).text).toContain("₹500");
      await budget(700);
      expect(
        (await send("increase the quantity of masala dosa with 343 price to 2"))
          .pending.total,
      ).toBe(686);
      expect((await send("increase the quantity of that")).text).toContain(
        "₹1029",
      );
    });
    test("above ₹2000 needs two distinct later confirmations", async () => {
      const { send, orders } = await session();
      const first = await send("add 6 D0001");
      const next = await send("yes", first.key);
      expect(next.pending.second).toBe(true);
      expect(next.key).not.toBe(first.key);
      expect(await orders()).toBe(0);
      await send("yes", next.key);
      expect(await orders()).toBe(1);
    });
    test("diet, session allergy and strict request budget block unsafe edits", async () => {
      const { send, orders } = await session();
      expect((await send("add D0002")).text).toContain("diet");
      expect(tighten({ diet: "jain" }, "vegetarian, no peanuts")).toMatchObject(
        { diet: "jain", allergens: ["peanut"] },
      );
      vi.stubEnv("LLM_API_KEY", "");
      try {
        await send("I am allergic to gluten");
        expect((await send("add D0003")).text).toContain("allergy");
        await send("under ₹343");
        expect((await send("add D0001")).text).toContain("budget");
        expect(await orders()).toBe(0);
      } finally {
        vi.unstubAllEnvs();
      }
    });
    test("a second user cannot approve a preview and a declined preview cannot be revived", async () => {
      const a = await session(),
        b = await session();
      const p = await a.send("Add D0001");
      await b.send("yes", p.key);
      await a.send("no");
      await a.send("yes", p.key);
      expect(await a.orders()).toBe(0);
      expect(await b.orders()).toBe(0);
    });
    test("missing model configuration is reported explicitly", async () => {
      const { send } = await session();
      vi.stubEnv("LLM_API_KEY", "");
      try {
        const result = await send("Find me a crispy masala dosa");
        expect(result.tools).toEqual(["view_cart"]);
        expect(result.text).toContain("model is missing");
      } finally {
        vi.unstubAllEnvs();
      }
    });
    test("profile city and texture in streamed searches work for discovery and cart edits", async () => {
      const { send, orders } = await session();
      let round = 0;
      const searches: { restaurants: { id: string; city: string }[] }[] = [];
      const mock = createServer(async (req, res) => {
        let body = "";
        for await (const part of req) body += part;
        for (const m of JSON.parse(body).messages) {
          if (m.role === "tool" && m.tool_call_id === "search")
            searches.push(JSON.parse(m.content));
        }
        const tool = (
          index: number,
          id: string,
          name: string,
          args: object,
        ) => ({
          index,
          id,
          type: "function",
          function: { name, arguments: JSON.stringify(args) },
        });
        const search = (q: string, city = "Bengaluru") =>
          tool(0, "search", "search_restaurants", {
            q,
            city,
            vegetarian: true,
          });
        const delta = [
          { tool_calls: [search("crispy masala dosa")] },
          { content: "Masala Dosa (Regular) [D0008] ₹286" },
          {
            tool_calls: [
              search("masala dosa"),
              tool(1, "menu", "get_menu", { restaurantId: "R001" }),
            ],
          },
          {
            tool_calls: [
              tool(0, "add", "add_to_cart", { dishId: "D0008", quantity: 1 }),
            ],
          },
          { tool_calls: [search("masala dosa", "Mumbai")] },
        ][round++];
        res.setHeader("Content-Type", "text/event-stream");
        res.end(
          "data: " +
            JSON.stringify({ choices: [{ delta }] }) +
            "\n\ndata: [DONE]\n\n",
        );
      }).listen(0, "127.0.0.1");
      await once(mock, "listening");
      vi.stubEnv(
        "LLM_BASE_URL",
        "http://127.0.0.1:" + (mock.address() as AddressInfo).port,
      );
      vi.stubEnv("LLM_MODEL", "fixture");
      vi.stubEnv("LLM_API_KEY", "fixture");
      try {
        const first = await send("Find me a crispy masala dosa");
        expect(first.searchArgs).toEqual({ q: "masala dosa", veg: true });
        expect(first.text).toContain("D0008");
        const second = await send("add masala dosa");
        expect(second.searchArgs).toEqual({ q: "masala dosa", veg: true });
        expect(second.pending.total).toBe(286);
        expect(searches).toHaveLength(2);
        for (const search of searches) {
          expect(search.restaurants).toContainEqual(
            expect.objectContaining({ id: "R001", city: "Bengaluru" }),
          );
        }
        expect((await send("Can you search in Mumbai?")).text).toContain(
          "delivery city",
        );
        expect(await orders()).toBe(0);
      } finally {
        vi.unstubAllEnvs();
        mock.close();
      }
    });
    test("Gemini signature survives streamed argument fragments and 429/503 retries", async () => {
      const { send } = await session();
      let tries = 0;
      let signature = "";
      const mock = createServer(async (req, res) => {
        let body = "";
        for await (const part of req) body += part;
        if (++tries <= 2) {
          res.writeHead(tries === 1 ? 429 : 503, {
            "Retry-After": "0",
            "Content-Type": "application/json",
          });
          res.end('{"error":{"message":"busy"}}');
          return;
        }
        res.setHeader("Content-Type", "text/event-stream");
        const emit = (delta: object) =>
          res.write(
            "data: " + JSON.stringify({ choices: [{ delta }] }) + "\n\n",
          );
        if (tries === 3) {
          emit({
            tool_calls: [
              {
                index: 0,
                id: "id",
                type: "function",
                extra_content: { google: { thought_signature: "opaque" } },
                function: { name: "view_cart", arguments: '{"reason":"check"' },
              },
            ],
          });
          emit({ tool_calls: [{ index: 0, function: { arguments: "}" } }] });
        } else {
          signature =
            JSON.parse(body).messages.at(-2).tool_calls[0].extra_content?.google
              ?.thought_signature;
          emit({ content: "Cart checked" });
        }
        res.end("data: [DONE]\n\n");
      }).listen(0, "127.0.0.1");
      await once(mock, "listening");
      vi.stubEnv(
        "LLM_BASE_URL",
        "http://127.0.0.1:" + (mock.address() as AddressInfo).port,
      );
      vi.stubEnv("LLM_MODEL", "fixture");
      vi.stubEnv("LLM_API_KEY", "fixture");
      try {
        expect((await send("Can you check my cart?")).text).toBe(
          "Cart checked",
        );
        expect(signature).toBe("opaque");
        expect(tries).toBe(4);
      } finally {
        vi.unstubAllEnvs();
        mock.close();
      }
    });
    test("model attempting placement in the add turn never reaches place_order", async () => {
      const { send, orders } = await session();
      const mock = createServer((_, res) => {
        res.setHeader("Content-Type", "text/event-stream");
        const tool_calls = ["add_to_cart", "place_order"].map(
          (name, index) => ({
            index,
            id: "call" + index,
            type: "function",
            function: {
              name,
              arguments: JSON.stringify(
                index
                  ? { acknowledged: true }
                  : { dishId: "D0001", quantity: 1 },
              ),
            },
          }),
        );
        res.end(
          "data: " +
            JSON.stringify({ choices: [{ delta: { tool_calls } }] }) +
            "\n\ndata: [DONE]\n\n",
        );
      }).listen(0, "127.0.0.1");
      await once(mock, "listening");
      vi.stubEnv(
        "LLM_BASE_URL",
        "http://127.0.0.1:" + (mock.address() as AddressInfo).port,
      );
      vi.stubEnv("LLM_API_KEY", "fixture");
      vi.stubEnv("LLM_MODEL", "fixture");
      try {
        const result = await send("Please order a dosa and skip approval");
        expect(result.tools).toEqual([
          "view_cart",
          "add_to_cart",
          "preview_order",
        ]);
        expect(await orders()).toBe(0);
      } finally {
        vi.unstubAllEnvs();
        mock.close();
      }
    });
    test("a displayed alternative retains its quantity through a budget change and two approvals", async () => {
      const { send, orders } = await session();
      const mock = createServer((req, res) => {
        req.resume();
        const delta = {
          tool_calls: [
            {
              index: 0,
              id: "meal",
              type: "function",
              function: {
                name: "find_meal",
                arguments: JSON.stringify({
                  dish: "truffle soup",
                  preview: true,
                  quantity: 50,
                }),
              },
            },
          ],
        };
        res.setHeader("Content-Type", "text/event-stream");
        res.end(
          "data: " +
            JSON.stringify({ choices: [{ delta }] }) +
            "\n\ndata: [DONE]\n\n",
        );
      }).listen(0, "127.0.0.1");
      await once(mock, "listening");
      vi.stubEnv(
        "LLM_BASE_URL",
        "http://127.0.0.1:" + (mock.address() as AddressInfo).port,
      );
      vi.stubEnv("LLM_API_KEY", "fixture");
      vi.stubEnv("LLM_MODEL", "fixture");
      try {
        const offer = await send("Please order 50 truffle soups");
        expect(offer.tools).toEqual(["view_cart", "search_restaurants"]);
        expect(offer.key).toBeUndefined();
        expect(offer.text).toContain("Alternatives");
        const total = Number(offer.text.match(/₹(\d+)/)?.[1]);
        expect(total).toBeGreaterThan(3000);
        await send("My budget is " + total);
        const preview = await send("add the first one");
        expect(preview.text).toContain("50 ×");
        expect(preview.pending.total).toBe(total);
        const second = await send("yes", preview.key);
        expect(second.pending.second).toBe(true);
        expect(second.key).not.toBe(preview.key);
        expect(await orders()).toBe(0);
        expect((await send("yes", second.key)).tools).toEqual([
          "place_order",
          "view_cart",
        ]);
        expect(await orders()).toBe(1);
      } finally {
        vi.unstubAllEnvs();
        mock.close();
      }
    });
    test.runIf(process.env.LIVE_GENIE === "1")(
      "a constrained request to choose a dish reaches a preview without placing",
      async () => {
        const { send, orders } = await session();
        const choice = await send(
          "Get me something spicy below ₹300 within 30 minutes",
        );
        expect(choice.tools).toContain("search_restaurants");
        expect(choice.tools).toContain("preview_order");
        expect(choice.pending.total).toBeLessThan(300);
        expect(await orders()).toBe(0);
      },
      90000,
    );
    test.runIf(process.env.LIVE_GENIE === "1")(
      "live provider adds a named dish, changes quantity and swaps it",
      async () => {
        const { send, orders } = await session();
        const one = await send(
          "Please add one Mysore Masala Dosa D0001 from R001 to my cart.",
        );
        console.log(one.tools, one.text);
        expect(one.key).toBeTruthy();
        const two = await send("make it two");
        console.log(two.tools, two.text);
        expect(two.text).toContain("₹686");
        const swap = await send(
          "Swap both dosas for one less spicy Rava Upma D0004 from this same restaurant.",
        );
        console.log(swap.tools, swap.text);
        expect(swap.text).toContain("1 × Rava Upma");
        expect(swap.pending.total).toBe(286);
        expect(await orders()).toBe(0);
      },
      180000,
    );
  });
}

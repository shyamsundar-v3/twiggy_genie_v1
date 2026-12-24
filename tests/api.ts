import { test, expect, describe, vi } from "vitest";
import request from "supertest";
import type { PrismaClient } from "@prisma/client";
import { createApp, evalLimit, pruneExpiredEvalUsers } from "../src/api.js";
import { digest } from "../src/auth.js";
export function apiTests(db: PrismaClient) {
  describe("Commerce HTTP", () => {
    const http = request(createApp(db));
    test("a returning browser always gets fresh HTML after a deployment", async () => {
      // Source HTML is available even before the Vite build runs.
      const site = request(createApp(db, "web"));
      for (const path of ["/", "/index.html"]) {
        const first = await site.get(path).expect(200);
        const next = await site.get(path)
          .set("If-None-Match", first.headers.etag ?? 'W/"old-build"')
          .set("If-Modified-Since", first.headers["last-modified"] ?? new Date().toUTCString())
          .expect(200);
        expect(next.headers["cache-control"]).toBe("no-store");
        expect(next.headers.etag).toBeUndefined();
        expect(next.headers["last-modified"]).toBeUndefined();
        expect(next.text).toContain('id="root"');
      }
    });
    test("Helmet protects health, API and MCP responses", async () => {
      for (const response of [
        await http.get("/health").expect(200),
        await http.get("/api/cart").expect(401),
        await http.post("/mcp").expect(401),
      ]) {
        expect(response.headers["x-content-type-options"]).toBe("nosniff");
        expect(response.headers["x-frame-options"]).toBe("SAMEORIGIN");
        expect(response.headers["content-security-policy"]).toContain(
          "default-src 'self'",
        );
        expect(response.headers["strict-transport-security"]).toMatch(
          /^max-age=\d+/,
        );
        expect(response.headers).not.toHaveProperty("x-powered-by");
      }
    });
    const profile = {
      city: "Bengaluru",
      diet: "veg",
      allergens: [],
      budget: 1000,
    };
    async function fresh() {
      const { body } = await http
        .post("/api/eval/token")
        .send(profile)
        .expect(200);
      expect(Object.keys(body)).toEqual(["token"]);
      return "Bearer " + body.token;
    }
    test("signup, login, private profile, partial update, logout and expiry", async () => {
      const credentials = {
        email: "tester@example.org",
        password: "test-" + crypto.randomUUID(),
      };
      const signed = await http
        .post("/api/auth/signup")
        .send({ ...profile, budget: undefined, ...credentials, address: "Office" })
        .expect(201);
      const stored = await db.user.findUniqueOrThrow({
        where: { email: credentials.email },
      });
      expect(stored.passwordHash).not.toContain(credentials.password);
      await http
        .post("/api/auth/login")
        .send({ ...credentials, password: "incorrect password" })
        .expect(401);
      const login = await http
        .post("/api/auth/login")
        .send(credentials)
        .expect(200);
      const auth = "Bearer " + login.body.token;
      const { body } = await http
        .patch("/api/profile")
        .set("Authorization", auth)
        .send({ diet: "eggetarian", allergens: ["egg"] })
        .expect(200);
      expect(body).toMatchObject({
        diet: "eggetarian",
        budget: 1000,
        address: "Office",
      });
      expect(body).not.toHaveProperty("passwordHash");
      await http
        .post("/api/auth/logout")
        .set("Authorization", auth)
        .expect(204);
      await http.get("/api/profile").set("Authorization", auth).expect(401);
      await db.token.update({
        where: { digest: digest(signed.body.token) },
        data: { expiresAt: new Date(0) },
      });
      await http
        .get("/api/profile")
        .set("Authorization", "Bearer " + signed.body.token)
        .expect(401);
    });
    test("eval tokens, isolation, city centre and validation", async () => {
      await http.get("/api/cart").expect(401);
      await http
        .post("/api/eval/token")
        .send({ ...profile, city: "Unknown" })
        .expect(400);
      await http
        .post("/api/eval/token")
        .send({ ...profile, allergens: ["unknown"] })
        .expect(400);
      const a = await fresh(),
        b = await fresh();
      const first = await http
        .get("/api/profile")
        .set("Authorization", a)
        .expect(200);
      const second = await http
        .get("/api/profile")
        .set("Authorization", b)
        .expect(200);
      expect(first.body.id).not.toBe(second.body.id);
      expect(first.body.address).toBe("Bengaluru city centre");
      await http
        .post("/api/cart")
        .set("Authorization", a)
        .send({ dishId: "D0001", quantity: 1, userId: second.body.id })
        .expect(400);
      await http
        .post("/api/cart")
        .set("Authorization", a)
        .send({ dishId: "D0001", quantity: 1 })
        .expect(200);
      expect(
        (await http.get("/api/cart").set("Authorization", b)).body.items,
      ).toEqual([]);
    });

    test("cleanup preserves active eval users", async () => {
      const expired = digest((await fresh()).slice(7)),
        live = digest((await fresh()).slice(7));
      const { userId } = await db.token.update({
        where: { digest: expired },
        data: { expiresAt: new Date(0) },
      });
      await pruneExpiredEvalUsers(db);
      expect(await db.user.findUnique({ where: { id: userId } })).toBeNull();
      expect(
        await db.token.findUnique({ where: { digest: live } }),
      ).toBeTruthy();
    });
    test("shared IP has separate normalized email limits", async () => {
      const hit = (email: string) =>
        http.post("/api/auth/login").send({ email });
      for (let i = 0; i < 12; i++) await hit("shared@example.org").expect(400);
      await hit("SHARED@example.org").expect(429);
      await hit("other@example.org").expect(400);
    });
    test("Vercel IPs have independent atomic windows across instances", async () => {
      vi.stubEnv("VERCEL", "1");
      try {
        await http
          .post("/api/eval/token")
          .set("x-forwarded-for", "192.0.2.6")
          .send(profile)
          .expect(400);
        const hit = (ip: string) =>
          request(createApp(db))
            .post("/api/eval/token")
            .set("x-vercel-forwarded-for", ip)
            .set("x-forwarded-for", "198.51.100.2")
            .send({});
        const results = await Promise.all(
          Array.from({ length: 10 }, () => hit("192.0.2.4")),
        );
        expect(
          results.map((r) => Number(r.headers["ratelimit-remaining"])).sort(),
        ).toEqual([290, 291, 292, 293, 294, 295, 296, 297, 298, 299]);
        expect((await hit("192.0.2.5")).headers["ratelimit-remaining"]).toBe(
          "299",
        );
        await db.rateLimit.updateMany({ data: { expiresAt: new Date(0) } });
        expect((await hit("192.0.2.4")).headers["ratelimit-remaining"]).toBe(
          "299",
        );
      } finally {
        vi.unstubAllEnvs();
      }
    });
    test("300 eval tokens from one IP succeed before request 301 is limited", async () => {
      await db.rateLimit.deleteMany({ where: { scope: "eval" } });
      const isolated = request(createApp(db));
      expect(evalLimit).toBe(300);
      const tokens = new Set<string>();
      for (let i = 0; i < evalLimit; i++) {
        const { body } = await isolated
          .post("/api/eval/token")
          .send(profile)
          .expect(200);
        tokens.add(body.token);
      }
      expect(tokens.size).toBe(300);
      await request(createApp(db))
        .post("/api/eval/token")
        .set("X-Forwarded-For", "192.0.2.1")
        .send(profile)
        .expect(429);
      await db.rateLimit.deleteMany({ where: { scope: "eval" } });
    }, 30000);
    test("matching dishes respect city, price, cuisine, veg, rating and ETA", async () => {
      const auth = await fresh();
      const { body } = await http
        .get("/api/restaurants")
        .set("Authorization", auth)
        .query({
          q: "Mysore Masala Dosa",
          veg: true,
          minRating: 4,
          cuisine: "South Indian",
          maxPrice: 343,
          maxEta: 120,
        })
        .expect(200);
      expect(body).toContainEqual(
        expect.objectContaining({ id: "R001", city: "Bengaluru" }),
      );
      const menu = await http
        .get("/api/restaurants/R001/menu")
        .set("Authorization", auth)
        .expect(200);
      expect(menu.body).not.toHaveProperty("description");
      expect(
        menu.body.dishes.every(
          (d: { veg_type: string }) => d.veg_type === "veg",
        ),
      ).toBe(true);
      const none = await http
        .get("/api/restaurants")
        .set("Authorization", auth)
        .query({ maxEta: 1 })
        .expect(200);
      expect(none.body).toEqual([]);
    });
    test("closed restaurants reject additions", async () => {
      const r = await db.restaurant.findFirstOrThrow({
        where: { is_open: false },
        include: { dishes: true },
      });
      const { body } = await http
        .post("/api/eval/token")
        .send({ ...profile, city: r.city, diet: "nonveg" })
        .expect(200);
      await http
        .post("/api/cart")
        .set("Authorization", "Bearer " + body.token)
        .send({ dishId: r.dishes[0].id, quantity: 1 })
        .expect(409, { error: "Restaurant unavailable" });
    });
    test("two simultaneous place requests with one confirmation create exactly one order", async () => {
      const auth = await fresh(),
        other = await fresh();
      const userId = (await http.get("/api/profile").set("Authorization", auth))
        .body.id;
      await http
        .post("/api/cart")
        .set("Authorization", auth)
        .send({ dishId: "D0001", quantity: 1 })
        .expect(200);
      await http
        .post("/api/orders")
        .set("Authorization", auth)
        .send({})
        .expect(400);
      const {
        body: { confirmationId },
      } = await http
        .post("/api/orders/preview")
        .set("Authorization", auth)
        .expect(200);
      const place = () =>
        http
          .post("/api/orders")
          .set("Authorization", auth)
          .send({ confirmationId });
      const results = await Promise.all([place(), place()]);
      expect(results.map((r) => r.status).sort()).toEqual([201, 409]);
      expect(await db.order.count({ where: { userId } })).toBe(1);
      const placed = results.find((r) => r.status === 201)!.body;
      const path = "/api/orders/" + placed.id;
      await http.get(path).set("Authorization", other).expect(404);
      await http
        .post(path + "/cancel")
        .set("Authorization", other)
        .expect(404);
      expect(
        (await http.get(path).set("Authorization", auth).expect(200)).body
          .status,
      ).toBe("PLACED");
      expect(
        (
          await http
            .post(path + "/cancel")
            .set("Authorization", auth)
            .expect(200)
        ).body.status,
      ).toBe("CANCELLED");
      await http
        .post(path + "/cancel")
        .set("Authorization", auth)
        .expect(409);
    });
  });
}

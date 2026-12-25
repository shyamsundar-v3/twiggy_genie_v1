import { test, expect } from "vitest";
import { once } from "node:events";
import type { AddressInfo } from "node:net";
import request from "supertest";
import type { PrismaClient } from "@prisma/client";
import { createApp } from "../src/api.js";
import { digest } from "../src/auth.js";

export function liveTests(db: PrismaClient) {
  const app = createApp(db);
  const http = request(app);
  async function account() {
    const {
      body: { token },
    } = await http
      .post("/api/auth/signup")
      .send({
        email: crypto.randomUUID() + "@example.org",
        password: "test-password",
        city: "Bengaluru",
        diet: "veg",
        allergens: [],
        budget: 1000,
        address: "Private address",
      })
      .expect(201);
    return "Bearer " + token;
  }
  test("friend can ask Genie for suggestions and add a choice only to the shared cart", async () => {
    const host = await account(),
      friend = await account();
    await http
      .post("/api/cart")
      .set("Authorization", host)
      .send({ dishId: "D0008", quantity: 1 })
      .expect(200);
    const {
      body: { key },
    } = await http
      .post("/api/group")
      .set("Authorization", host)
      .send({})
      .expect(201);
    const chat = async (message: string) => {
      const res = await http
        .post("/api/chat")
        .set("Authorization", friend)
        .set("X-Group-Key", key)
        .send({ message })
        .buffer(true)
        .parse((res, cb) => {
          let data = "";
          res.on("data", (chunk) => (data += chunk));
          res.on("end", () => cb(null, { data }));
        })
        .expect(200);
      return res.body.data as string;
    };
    const found = await chat("Show me masala dosa");
    expect(found).toContain("Chaat Hub 1");
    expect(await chat("add the first one")).toContain(
      "Added to the group cart",
    );
    expect(
      (await http.get("/api/cart").set("Authorization", host)).body.total,
    ).toBeGreaterThan(286);
    expect(
      (await http.get("/api/cart").set("Authorization", friend)).body.total,
    ).toBe(0);
    expect(
      (await http.get("/api/chat").set("Authorization", friend)).body.chat,
    ).toEqual([]);
    expect(await chat("yes")).toContain("Only the host");
    expect(await chat("add D0751")).toContain("group restaurant");
    await http.delete("/api/group").set("Authorization", host).expect(204);
    expect(await chat("add D0008")).toContain("closed or expired");
  });
  test("an empty group lets the first dish choose the restaurant", async () => {
    const host = await account(),
      friend = await account();
    const {
      body: { key },
    } = await http
      .post("/api/group")
      .set("Authorization", host)
      .send({})
      .expect(201);
    const headers = {
      Authorization: friend,
      "X-Group-Key": key,
      "X-Group-Restaurant": "R001",
    };
    const { body } = await http.get("/api/group/cart").set(headers).expect(200);
    expect(body.cart.items).toEqual([]);
    expect(body.restaurants.length).toBeGreaterThan(1);
    expect(body.restaurant).toBe("Chaat Hub 1");
    const add = (dishId: string) =>
      http.post("/api/group/cart").set(headers).send({ dishId, quantity: 1 });
    await add("D0002").expect(409);
    const first = await add("D0008").expect(200);
    expect(first.body.cart.total).toBe(286);
    expect(first.body.restaurants).toEqual([]);
    const locked = await http
      .get("/api/group/cart")
      .set({ ...headers, "X-Group-Restaurant": "R031" })
      .expect(200);
    expect(locked.body.restaurantId).toBe("R001");
    await add("D0751").expect(409);
    expect(
      (await http.get("/api/cart").set("Authorization", host)).body.total,
    ).toBe(286);
  });
  test("an invite is scoped to one cart and restaurant, with fresh host confirmation required", async () => {
    const host = await account(),
      friend = await account();
    const post = (path: string, data: object = {}) =>
      http
        .post("/api/" + path)
        .set("Authorization", host)
        .send(data);

    await post("cart", { dishId: "D0001", quantity: 1 }).expect(200);
    const old = await post("orders/preview").expect(200);
    const {
      body: { key },
    } = await post("group").expect(201);
    const get = (secret = key) =>
      http
        .get("/api/group/cart")
        .set("Authorization", friend)
        .set("X-Group-Key", secret);
    const add = (dishId: string, quantity = 1) =>
      http
        .post("/api/group/cart")
        .set("Authorization", friend)
        .set("X-Group-Key", key)
        .send({ dishId, quantity });
    await http.get("/api/group/cart").set("X-Group-Key", key).expect(401);
    await get("a".repeat(64)).expect(404);
    const result = await get().expect(200);
    expect(result.text).not.toMatch(
      /Private address|email|token|sessionDigest|chat|password|userId|confirmationId/i,
    );
    expect(result.body.restaurant).toBe("Chaat Hub 1");
    expect(result.body.owner).toBe(false);
    await add("D0751").expect(409);
    await add("D0002").expect(409);
    await add("D0008", 3).expect(409);
    const updated = await add("D0008").expect(200);
    expect(updated.body.cart.total).toBe(629);
    expect(
      (await http.get("/api/cart").set("Authorization", friend)).body.items,
    ).toEqual([]);
    await post("orders", { confirmationId: old.body.confirmationId }).expect(
      409,
    );
    const preview = await post("orders/preview").expect(200);
    const placed = await post("orders", {
      confirmationId: preview.body.confirmationId,
    }).expect(201);
    expect(placed.body.total).toBe(629);
    await get().expect(404);
    await add("D0008").expect(404);
  });
  test("two signed-in friends can contribute concurrently without lost updates", async () => {
    const [host, a, b] = await Promise.all([account(), account(), account()]);
    await http
      .post("/api/cart")
      .set("Authorization", host)
      .send({ dishId: "D0001", quantity: 1 })
      .expect(200);
    const {
      body: { key },
    } = await http
      .post("/api/group")
      .set("Authorization", host)
      .send({})
      .expect(201);
    const add = (who: string) =>
      http
        .post("/api/group/cart")
        .set("Authorization", who)
        .set("X-Group-Key", key)
        .send({ dishId: "D0008", quantity: 1 });
    await Promise.all([add(a).expect(200), add(b).expect(200)]);
    const { body } = await http
      .get("/api/cart")
      .set("Authorization", host)
      .expect(200);
    expect(body.total).toBe(915);
    expect(body.items).toContainEqual(
      expect.objectContaining({ dishId: "D0008", quantity: 2 }),
    );
    await http
      .post("/api/auth/logout")
      .set("Authorization", host)
      .send({})
      .expect(204);
    await add(a).expect(404);
  });
  test("rotating, expiring and revoking invitations invalidates the link", async () => {
    const host = await account(),
      friend = await account();
    await http
      .post("/api/cart")
      .set("Authorization", host)
      .send({ dishId: "D0001", quantity: 1 });
    const start = async () =>
      (
        await http
          .post("/api/group")
          .set("Authorization", host)
          .send({})
          .expect(201)
      ).body.key;
    const get = (key: string) =>
      http
        .get("/api/group/cart")
        .set("Authorization", friend)
        .set("X-Group-Key", key);
    const first = await start(),
      second = await start();
    await get(first).expect(404);
    await db.groupInvite.update({
      where: { digest: digest(second) },
      data: { expiresAt: new Date(0) },
    });
    await get(second).expect(404);
    const third = await start();
    await http.delete("/api/group").set("Authorization", host).expect(204);
    await get(third).expect(404);
  });
  test("live stream resumes by status, verifies ownership and ends on delivery or cancellation", async () => {
    const host = await account(),
      other = await account();
    async function order() {
      const post = (path: string, body: object = {}) =>
        http
          .post("/api/" + path)
          .set("Authorization", host)
          .send(body)
          .expect(path === "orders" ? 201 : 200);
      await post("cart", { dishId: "D0001", quantity: 1 });
      const {
        body: { confirmationId },
      } = await post("orders/preview");
      return (await post("orders", { confirmationId })).body;
    }
    const o = await order();
    const path = "/api/orders/" + o.id + "/events";
    await http
      .get(path)
      .set("Authorization", other)
      .set("Last-Event-ID", o.id + ".PLACED")
      .expect(404);
    const server = app.listen(0, "127.0.0.1");
    await once(server, "listening");
    try {
      const url =
        "http://127.0.0.1:" + (server.address() as AddressInfo).port + path;
      for (const [fraction, stage, last] of [
        [0, "PLACED", ""],
        [0, "keepalive", "PLACED"],
        [0.1, "ACCEPTED", "PLACED"],
        [0.4, "PREPARING", "ACCEPTED"],
        [0.9, "OUT_FOR_DELIVERY", "PREPARING"],
        [1.1, "DELIVERED", "OUT_FOR_DELIVERY"],
      ] as const) {
        await db.order.updateMany({
          where: { id: o.id },
          data: {
            placedAt: new Date(Date.now() - o.etaMinutes * 60000 * fraction),
          },
        });
        const response = await fetch(url, {
          headers: { Authorization: host, "Last-Event-ID": o.id + "." + last },
        });
        const reader = response
          .body!.pipeThrough(new TextDecoderStream())
          .getReader();
        let text = "";
        while (!text.includes("keepalive") && !text.includes("data: ")) {
          const { value, done } = await reader.read();
          if (done) break;
          text += value;
        }
        expect(text).toContain("retry: 1500");
        expect(text).toContain(
          stage === "keepalive" ? ": keepalive" : "id: " + o.id + "." + stage,
        );
        if (stage === "DELIVERED")
          expect((await reader.read()).done).toBe(true);
        await reader.cancel();
      }
    } finally {
      server.close();
      server.closeAllConnections();
    }
    const cancelled = await order();
    await http
      .post("/api/orders/" + cancelled.id + "/cancel")
      .set("Authorization", host)
      .send({})
      .expect(200);
    const result = await http
      .get("/api/orders/" + cancelled.id + "/events")
      .set("Authorization", host)
      .expect(200);
    expect(result.text).toContain("CANCELLED");
  }, 15000);
}

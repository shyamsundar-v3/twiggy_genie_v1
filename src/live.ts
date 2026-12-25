import { randomBytes } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import type { Router } from "express";
import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import { digest } from "./auth.js";
import { catalogue, reads, type Profile } from "./commerce.js";
import { allows, editCart, type Limits } from "./domain.js";

// Retry only a confirmed transaction rollback. Each attempt checks the link,
// both profiles and the latest cart again before making any changes.
async function onConflict<T>(run: () => Promise<T>) {
  for (let attempt = 0; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      if (
        attempt >= 3 ||
        !(error instanceof Error) ||
        !("code" in error) ||
        error.code !== "P2034"
      )
        throw error;
      await delay(30 * (attempt + 1) + Math.random() * 40);
    }
  }
}

export function registerLive(api: Router, db: PrismaClient) {
  api.get("/orders/:id/events", async (req, res) => {
    const { user, constraints } = res.locals.auth;
    const id = z.uuid().parse(req.params.id);
    const view = reads(db, user, constraints);
    // The platform deadline is 120 seconds. Re-authenticate on every reconnect.
    const stop = Date.now() + 90000;
    const controller = new AbortController();
    res.once("close", () => controller.abort());
    let last = req.get("Last-Event-ID");
    let current = await view.track(id);
    res.set({
      "Content-Type": "text/event-stream",
      "Cache-Control": "no-store, no-transform",
      "X-Accel-Buffering": "no",
    });
    res.write("retry: 1500\n\n");
    while (!res.destroyed) {
      const { status, placedAt, etaMinutes, total } = current;
      const eventId = id + "." + status;
      const terminal = status === "CANCELLED" || status === "DELIVERED";
      if (last !== eventId || terminal) {
        res.write(
          "id: " +
            eventId +
            "\ndata: " +
            JSON.stringify({ id, status, placedAt, etaMinutes, total }) +
            "\n\n",
        );
        last = eventId;
      } else res.write(": keepalive\n\n");
      if (terminal || Date.now() + 5000 >= stop) break;
      await delay(5000, undefined, { signal: controller.signal }).catch(
        () => {},
      );
      if (controller.signal.aborted) return;
      current = await view.track(id);
    }
    res.end();
  });

  api.use("/group", (_, res, next) => {
    if (!res.locals.auth.user.email)
      return void res
        .status(403)
        .json({ error: "Sign in to join a group order." });
    next();
  });
  api.post("/group", async (_, res) => {
    const { user, digest: sessionDigest } = res.locals.auth;
    const key = randomBytes(32).toString("hex");
    const expiresAt = new Date(Date.now() + 30 * 60000);
    await db.$transaction(
      async (tx) => {
        const { restaurantId } = await catalogue(tx, user, {}).cart();
        if (!restaurantId) {
          await tx.cart.upsert({
            where: { userId: user.id },
            create: { userId: user.id },
            update: {},
          });
        }
        const data = {
          sessionDigest,
          digest: digest(key),
          restaurantId,
          expiresAt,
        };
        await tx.groupInvite.upsert({
          where: { userId: user.id },
          create: { userId: user.id, ...data },
          update: data,
        });
      },
      { isolationLevel: "Serializable" },
    );
    res.status(201).json({ key, expiresAt });
  });
  api.delete("/group", async (_, res) => {
    await db.groupInvite.deleteMany({
      where: { userId: res.locals.auth.user.id },
    });
    res.sendStatus(204);
  });
  const input = z.strictObject({
    dishId: z.string().min(1).max(64),
    quantity: z.int().min(1).max(20),
  });
  api.route("/group/cart").get(shared).post(shared);
  async function shared(
    req: import("express").Request,
    res: import("express").Response,
  ) {
    const key = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .parse(req.get("X-Group-Key"));
    const friend: Profile = res.locals.auth.user;
    const limits: Limits = res.locals.auth.constraints ?? {};
    const addition = req.method === "POST" ? input.parse(req.body) : null;
    const result = await groupAccess(
      db,
      key,
      friend,
      limits,
      async ({ cart, owner, invite, view, add }) => {
        // Only cart lines and public menu fields cross this boundary.
        const shared = { cart, expiresAt: invite.expiresAt, owner };
        if (req.get("X-Cart-Only") === "1" && !addition) return shared;
        // No restaurant is reserved until the first successful cart edit.
        const restaurants = cart.restaurantId
          ? []
          : (await view.search({}))
              .filter((r) => r.is_open)
              .map(({ id, name, cuisine }) => ({ id, name, cuisine }));
        const requested = req.get("X-Group-Restaurant");
        const restaurantId =
          cart.restaurantId ??
          restaurants.find((r) => r.id === requested)?.id ??
          restaurants[0]?.id;
        if (!restaurantId) {
          if (addition) throw Error("Dish unavailable");
          return {
            ...shared,
            restaurants,
            restaurant: "No open restaurants",
            restaurantId: null,
            dishes: [],
          };
        }
        const menu = await view.menu(restaurantId);
        if (!menu?.is_open) throw Error("Restaurant unavailable");
        const dishes = menu.dishes;
        if (addition) shared.cart = await add([addition], restaurantId);
        return {
          ...shared,
          restaurants: shared.cart.restaurantId ? [] : restaurants,
          restaurantId,
          restaurant: menu.name,
          dishes: dishes.map(
            ({ id, name, price, allergens, veg_type, spice_level }) => ({
              id,
              name,
              price,
              allergens,
              veg_type,
              spice_level,
            }),
          ),
        };
      },
    ).catch((e) => {
      if (e.message === "Group unavailable") return null;
      throw e;
    });
    if (!result)
      return void res
        .status(404)
        .json({ error: "This group link is closed or expired." });
    res.json(result);
  }
}

type Line = { dishId: string; quantity: number };
type Catalogue = ReturnType<typeof catalogue>;
type Group = {
  cart: Awaited<ReturnType<Catalogue["cart"]>>;
  view: Catalogue;
  owner: boolean;
  invite: { expiresAt: Date };
  add: (lines: Line[], restaurantId?: string) => ReturnType<Catalogue["cart"]>;
};
export async function groupAccess<T>(
  db: PrismaClient,
  key: string,
  friend: Profile,
  limits: Limits,
  run: (group: Group) => Promise<T>,
) {
  if (!friend.email) throw Error("Group unavailable");
  return onConflict(() =>
    db.$transaction(
      async (tx) => {
        const invite = await tx.groupInvite.findUnique({
          where: { digest: digest(key) },
          include: {
            session: {
              select: {
                expiresAt: true,
                constraints: true,
                user: { omit: { passwordHash: true } },
              },
            },
          },
        });
        if (
          !invite ||
          invite.expiresAt.getTime() <= Date.now() ||
          invite.session.expiresAt.getTime() <= Date.now()
        )
          throw Error("Group unavailable");
        const { user: host, constraints } = invite.session;
        if (host.id !== invite.userId) throw Error("Group unavailable");
        const hostLimits = (constraints ?? {}) as Limits;
        const rank = ["nonveg", "eggetarian", "veg", "jain"] as const;
        const diet =
          rank[
            Math.max(
              ...[friend.diet, limits.diet, hostLimits.diet].map((d) =>
                rank.indexOf(d ?? "nonveg"),
              ),
            )
          ];
        const view = catalogue(tx, host, {
          ...hostLimits,
          diet,
          allergens: [
            ...friend.allergens,
            ...(limits.allergens ?? []),
            ...(hostLimits.allergens ?? []),
          ],
        });
        const cart = await view.cart();
        if (invite.restaurantId && cart.restaurantId !== invite.restaurantId)
          throw Error("Group unavailable");
        const owner = host.id === friend.id;

        async function add(lines: Line[], restaurantId?: string) {
          if (
            owner ||
            !lines.length ||
            lines.some((l) => l.quantity < 1 || l.quantity > 20)
          )
            throw Error("Dish unavailable");
          const [first, ...rest] = lines;
          const id =
            cart.restaurantId ??
            restaurantId ??
            (
              await tx.dish.findUnique({
                where: { id: first.dishId },
                select: { restaurant_id: true },
              })
            )?.restaurant_id;
          const menu = id ? await view.menu(id) : null;
          if (
            !menu?.is_open ||
            lines.some((l) => !menu.dishes.some((d) => d.id === l.dishId))
          )
            throw Error("Dish unavailable");
          await editCart(
            tx,
            host.id,
            hostLimits,
            first.dishId,
            first.quantity,
            "add",
            undefined,
            rest,
          );
          return view.cart();
        }
        return run({ cart, owner, invite, view, add });
      },
      { isolationLevel: "Serializable", timeout: 15000 },
    ),
  );
}

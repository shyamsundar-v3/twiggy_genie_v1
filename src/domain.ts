import { createHash } from "node:crypto";
import type {
  Prisma,
  PrismaClient,
  Allergen,
  Diet,
  Dish,
  Restaurant,
  User,
  Order,
} from "@prisma/client";
export type Limits = {
  diet?: Diet;
  allergens?: Allergen[];
  maxTotal?: number;
  maxEta?: number;
  minSpice?: number;
  maxSpice?: number;
};
type Point = { lat: number; lng: number };
type Line = { dish: Dish & { restaurant: Restaurant }; quantity: number };
export function allows(
  diet: Diet,
  dish: Pick<Dish, "veg_type" | "jain_friendly">,
) {
  switch (diet) {
    case "veg":
      return dish.veg_type === "veg";
    case "jain":
      return dish.veg_type === "veg" && dish.jain_friendly;
    case "eggetarian":
      return dish.veg_type === "egg" || dish.veg_type === "veg";
    case "nonveg":
      return true;
    default:
      return false;
  }
}
export function travel(a: Point, b: Point) {
  const rad = Math.PI / 180;
  const h =
    Math.sin(((a.lat - b.lat) * rad) / 2) ** 2 +
    Math.cos(a.lat * rad) *
      Math.cos(b.lat * rad) *
      Math.sin(((a.lng - b.lng) * rad) / 2) ** 2;
  return (2 * 6371 * Math.asin(Math.sqrt(Math.min(1, h))) * 60) / 25;
}
export function quote(user: User, lines: Line[], limits: Limits = {}) {
  if (!lines.length) throw Error("Empty cart");
  const restaurantId = lines[0].dish.restaurant_id;
  const allergens = new Set([...user.allergens, ...(limits.allergens ?? [])]);
  let total = 0,
    prep = 0;
  const items = lines.map(({ dish, quantity }) => {
    const r = dish.restaurant;
    if (!r.is_open || r.city !== user.city)
      throw Error("Restaurant unavailable");
    if (r.id !== restaurantId) throw Error("Mixed restaurants");
    if (!allows(user.diet, dish) || (limits.diet && !allows(limits.diet, dish)))
      throw Error("Diet conflict");
    if (dish.allergens.some((a) => allergens.has(a)))
      throw Error("Allergen conflict");
    if (!Number.isSafeInteger(quantity) || quantity < 1)
      throw Error("Invalid quantity");
    total += quantity * dish.price;
    if (
      dish.spice_level < (limits.minSpice ?? 0) ||
      dish.spice_level > (limits.maxSpice ?? 5)
    )
      throw Error("Spice conflict");
    prep = Math.max(prep, dish.prep_minutes);
    return { dishId: dish.id, name: dish.name, price: dish.price, quantity };
  });
  // An explicit order budget replaces the default. Strict "under N" maps to N-1 rupees.
  const limit = limits.maxTotal ?? user.budget;
  if (!Number.isSafeInteger(limit) || total > limit || total > 2147483647)
    throw Error("Budget exceeded");
  const etaMinutes = Math.ceil(prep + travel(user, lines[0].dish.restaurant));
  if (limits.maxEta !== undefined && etaMinutes > limits.maxEta)
    throw Error("ETA exceeded");
  const address = {
    city: user.city,
    address: user.address,
    lat: user.lat,
    lng: user.lng,
  };
  return {
    restaurantId,
    items,
    address,
    total,
    etaMinutes,
  };
}
export function status(
  order: Pick<Order, "placedAt" | "cancelledAt" | "etaMinutes">,
  now = Date.now(),
) {
  if (order.cancelledAt) return "CANCELLED";
  const progress =
    (now - order.placedAt.getTime()) / (order.etaMinutes * 60000);
  return progress >= 1
    ? "DELIVERED"
    : progress >= 0.7
      ? "OUT_FOR_DELIVERY"
      : progress >= 0.2
        ? "PREPARING"
        : progress >= 0.05
          ? "ACCEPTED"
          : "PLACED";
}
export function canCancel(order: Order, now = Date.now()) {
  return ["PLACED", "ACCEPTED"].includes(status(order, now));
}
async function snapshot(
  tx: Prisma.TransactionClient,
  userId: string,
  limits: Limits,
) {
  const rows = await tx.$queryRaw<
    { version: number; user: User; items: Line[] }[]
  >`
    SELECT
      c."version",
      json_build_object(
        'id', u."id",
        'email', u."email",
        'passwordHash', u."passwordHash",
        'diet', u."diet",
        'allergens', u."allergens",
        'budget', u."budget",
        'city', u."city",
        'address', u."address",
        'lat', u."lat",
        'lng', u."lng"
      ) AS "user",
      COALESCE(
        json_agg(
          json_build_object(
            'quantity', ci."quantity",
            'dish', json_build_object(
              'id', d."id",
              'restaurant_id', d."restaurant_id",
              'name', d."name",
              'veg_type', d."veg_type",
              'jain_friendly', d."jain_friendly",
              'spice_level', d."spice_level",
              'allergens', d."allergens",
              'price', d."price",
              'prep_minutes', d."prep_minutes",
              'rating', d."rating",
              'restaurant', json_build_object(
                'id', r."id",
                'name', r."name",
                'city', r."city",
                'cuisine', r."cuisine",
                'description', '',
                'lat', r."lat",
                'lng', r."lng",
                'rating', r."rating",
                'open_hours', r."open_hours",
                'is_open', r."is_open",
                'price_band', r."price_band"
              )
            )
          ) ORDER BY ci."dishId" ASC
        ) FILTER (WHERE ci."dishId" IS NOT NULL),
        '[]'::json
      ) AS "items"
    FROM "Cart" c
    JOIN "User" u ON u."id" = c."userId"
    LEFT JOIN "CartItem" ci ON ci."userId" = c."userId"
    LEFT JOIN "Dish" d ON d."id" = ci."dishId"
    LEFT JOIN "Restaurant" r ON r."id" = d."restaurant_id"
    WHERE c."userId" = ${userId}
    GROUP BY c."userId", u."id"
  `;
  const cart = rows[0];
  if (!cart) {
    const err = new Error("Not found") as Error & { code?: string };
    err.code = "P2025";
    throw err;
  }
  const order = quote(cart.user, cart.items, limits);
  const digest = createHash("sha256")
    .update(JSON.stringify([userId, cart.version, order]))
    .digest("hex");
  return { order, digest, needsAcknowledgement: order.total > 2000 };
}
// Construct per authenticated request. Session limits are supplied by trusted application code.
export function commerce(
  db: PrismaClient,
  userId: string,
  limits: Limits = {},
) {
  const atomic = <T>(fn: (tx: Prisma.TransactionClient) => Promise<T>) =>
    db.$transaction(fn, {
      isolationLevel: "Serializable",
      maxWait: 5000,
      timeout: 15000,
    });
  return {
    addToCart(
      dishId: string,
      quantity: number,
      mode: "add" | "set" | "remove" = "add",
      replaceDishId?: string,
      additional: { dishId: string; quantity: number }[] = [],
    ) {
      return atomic((tx) =>
        editCart(
          tx,
          userId,
          limits,
          dishId,
          quantity,
          mode,
          replaceDishId,
          additional,
        ),
      );
    },
    preview() {
      return atomic(async (tx) => {
        const { order, digest, needsAcknowledgement } = await snapshot(
          tx,
          userId,
          limits,
        );
        const expiresAt = new Date(Date.now() + 300000);
        const { id } = await tx.confirmation.create({
          data: { userId, digest, expiresAt },
        });
        return {
          ...order,
          confirmationId: id,
          expiresAt,
          needsAcknowledgement,
        };
      });
    },
    place(id: string, acknowledged = false) {
      if (userId.startsWith("guest-")) throw Error("Sign in to place an order");
      return atomic(async (tx) => {
        const { order, digest, needsAcknowledgement } = await snapshot(
          tx,
          userId,
          limits,
        );
        if (needsAcknowledgement && acknowledged !== true)
          throw Error("Additional acknowledgement required");
        const result = await tx.confirmation.updateMany({
          where: {
            userId,
            id,
            digest,
            usedAt: null,
            expiresAt: { gt: new Date() },
          },
          data: { usedAt: new Date() },
        });
        if (result.count !== 1) throw Error("Invalid confirmation");
        const placed = await tx.order.create({ data: { userId, ...order } });
        await tx.groupInvite.deleteMany({ where: { userId } });
        await tx.cartItem.deleteMany({ where: { userId } });
        await tx.cart.update({
          where: { userId },
          data: { version: { increment: 1 } },
        });
        return placed;
      });
    },
  };
}

export async function editCart(
  tx: Prisma.TransactionClient,
  userId: string,
  limits: Limits,
  dishId: string,
  quantity: number,
  mode: "add" | "set" | "remove" = "add",
  replaceDishId?: string,
  additional: { dishId: string; quantity: number }[] = [],
) {
  if (additional.length && (mode !== "add" || replaceDishId))
    throw Error("Invalid quantity");
  const where = { userId_dishId: { userId, dishId } };
  if (mode !== "remove" && (!Number.isSafeInteger(quantity) || quantity < 1))
    throw Error("Invalid quantity");
  await tx.cart.upsert({
    where: { userId },
    create: { userId },
    update: { version: { increment: 1 } },
  });
  if (replaceDishId) {
    if (mode === "remove") throw Error("Invalid quantity");
    await tx.cartItem.delete({
      where: { userId_dishId: { userId, dishId: replaceDishId } },
    });
  }
  if (mode === "remove") {
    await tx.cartItem.delete({ where });
    if (!(await tx.cartItem.count({ where: { userId } })))
      await tx.groupInvite.deleteMany({ where: { userId } });
    return;
  }
  await tx.cartItem.upsert({
    where,
    create: { userId, dishId, quantity },
    update: {
      quantity: mode === "set" ? quantity : { increment: quantity },
    },
  });
  for (const line of additional) {
    if (!Number.isSafeInteger(line.quantity) || line.quantity < 1)
      throw Error("Invalid quantity");
    await tx.cartItem.upsert({
      where: { userId_dishId: { userId, dishId: line.dishId } },
      create: { userId, ...line },
      update: { quantity: { increment: line.quantity } },
    });
  }
  const { order } = await snapshot(tx, userId, limits);
  if (replaceDishId)
    await tx.groupInvite.deleteMany({
      where: {
        userId,
        OR: [
          { restaurantId: null },
          { restaurantId: { not: order.restaurantId } },
        ],
      },
    });
  return order;
}

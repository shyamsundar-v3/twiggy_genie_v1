import type { PrismaClient, User, Order } from "@prisma/client";
import { publicRestaurant } from "./catalog.js";
import { type Limits, allows, travel, canCancel, status } from "./domain.js";
export type Profile = Omit<User, "passwordHash">;
type Filters = {
  cuisine?: string;
  veg?: boolean;
  minRating?: number;
  maxPrice?: number;
  maxEta?: number;
  q?: string;
};
export function tracked(order: Order) {
  return { ...order, status: status(order) };
}
export function reads(db: PrismaClient, user: Profile, limits: Limits = {}) {
  const userId = user.id;
  async function catalogue(filters: Filters, id?: string) {
    const rows = await db.restaurant.findMany({
      where: {
        city: user.city,
        id,
        cuisine: filters.cuisine
          ? { contains: filters.cuisine, mode: "insensitive" }
          : undefined,
        rating: { gte: filters.minRating },
      },
      include: { dishes: { orderBy: { id: "asc" } } },
      orderBy: { rating: "desc" },
    });
    const query = filters.q?.toLowerCase();
    return rows.map((r) => {
      const minutes = travel(user, r);
      const dishes = r.dishes
        .filter(
          (d) =>
            allows(user.diet, d) &&
            (!limits.diet || allows(limits.diet, d)) &&
            !d.allergens.some((a) => limits.allergens?.includes(a)) &&
            !d.allergens.some((a) => user.allergens.includes(a)) &&
            (!filters.veg || d.veg_type === "veg") &&
            d.price <= (filters.maxPrice ?? Infinity) &&
            (!query ||
              [d.name, r.name, r.cuisine].some((s) =>
                s.toLowerCase().includes(query),
              )),
        )
        .map((d) => ({ ...d, etaMinutes: Math.ceil(d.prep_minutes + minutes) }))
        .filter((d) => d.etaMinutes <= (filters.maxEta ?? Infinity));
      return { ...publicRestaurant(r), dishes };
    });
  }
  return {
    async search(filters: Filters) {
      return (await catalogue(filters))
        .filter((r) => r.dishes.length)
        .map(({ dishes, ...r }) => ({
          ...r,
          minPrice: Math.min(...dishes.map((d) => d.price)),
          etaMinutes: Math.min(...dishes.map((d) => d.etaMinutes)),
        }));
    },
    async menu(id: string) {
      return (await catalogue({}, id))[0];
    },
    async cart() {
      const rows = await db.cartItem.findMany({
        where: { userId },
        include: { dish: true },
        orderBy: { dishId: "asc" },
      });
      const items = rows.map(({ dishId, quantity, dish }) => ({
        dishId,
        quantity,
        name: dish.name,
        price: dish.price,
      }));
      return {
        restaurantId: rows[0]?.dish.restaurant_id ?? null,
        items,
        total: items.reduce((sum, i) => sum + i.price * i.quantity, 0),
      };
    },
    async track(id: string) {
      return tracked(
        await db.order.findUniqueOrThrow({
          where: { userId_id: { userId, id } },
        }),
      );
    },
    async orders() {
      return (
        await db.order.findMany({
          where: { userId },
          orderBy: { placedAt: "desc" },
        })
      ).map(tracked);
    },
    async cancel(id: string) {
      return db.$transaction(
        async (tx) => {
          const where = { userId_id: { userId, id } };
          const order = await tx.order.findUniqueOrThrow({ where });
          const cancelledAt = new Date();
          if (!canCancel(order, cancelledAt.getTime()))
            throw Error("Cancellation unavailable");
          return tracked(
            await tx.order.update({ where, data: { cancelledAt } }),
          );
        },
        { isolationLevel: "Serializable" },
      );
    },
  };
}

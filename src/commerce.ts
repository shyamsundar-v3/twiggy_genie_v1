import { Prisma, type PrismaClient, type User, type Order, type Dish, type Diet, type Allergen } from "@prisma/client";
import { type Limits, travel, canCancel, status } from "./domain.js";
export type Profile = Omit<User, "passwordHash">;
type Filters = {
  includeDishes?: boolean;
  cuisine?: string;
  veg?: boolean;
  minRating?: number;
  maxPrice?: number;
  maxEta?: number;
  minSpice?: number;
  maxSpice?: number;
  q?: string;
};
type PublicRow = {
  id: string;
  name: string;
  city: string;
  cuisine: string;
  rating: number;
  is_open: boolean;
  open_hours: string;
  price_band: number;
  lat: number;
  lng: number;
};
type SearchRow = PublicRow & {
  minPrice: number;
  minPrep: number;
  matches?: Dish[];
};
type MenuRow = PublicRow & { dishes: Omit<Dish, never>[] };
const dietRank: Record<Diet, number> = {
  nonveg: 0,
  eggetarian: 1,
  veg: 2,
  jain: 3,
};
function dishCondition(
  user: Profile,
  limits: Limits,
  filters: Filters = {},
) {
  const effectiveDiet =
    limits.diet && dietRank[limits.diet] > dietRank[user.diet]
      ? limits.diet
      : user.diet;
  const blocked: Allergen[] = [
    ...new Set([...user.allergens, ...(limits.allergens ?? [])]),
  ];
  const parts: Prisma.Sql[] = [Prisma.sql`TRUE`];
  if (effectiveDiet === "jain")
    parts.push(Prisma.sql`d."veg_type" = 'veg' AND d."jain_friendly" = TRUE`);
  else if (effectiveDiet === "veg")
    parts.push(Prisma.sql`d."veg_type" = 'veg'`);
  else if (effectiveDiet === "eggetarian")
    parts.push(Prisma.sql`d."veg_type" IN ('veg', 'egg')`);
  if (blocked.length)
    parts.push(Prisma.sql`NOT (d."allergens" && ${blocked}::"Allergen"[])`);
  if (filters.veg) parts.push(Prisma.sql`d."veg_type" = 'veg'`);
  if (filters.maxPrice !== undefined)
    parts.push(Prisma.sql`d."price" <= ${filters.maxPrice}`);
  if (filters.q)
    parts.push(
      Prisma.sql`(strpos(lower(d."name"), lower(${filters.q})) > 0 OR strpos(lower(r."name"), lower(${filters.q})) > 0 OR strpos(lower(r."cuisine"), lower(${filters.q})) > 0)`,
    );
  const minSpice = Math.max(filters.minSpice ?? 0, limits.minSpice ?? 0);
  const maxSpice = Math.min(filters.maxSpice ?? 5, limits.maxSpice ?? 5);
  if (minSpice > 0) parts.push(Prisma.sql`d."spice_level" >= ${minSpice}`);
  if (maxSpice < 5) parts.push(Prisma.sql`d."spice_level" <= ${maxSpice}`);
  const maxEta = Math.min(filters.maxEta ?? Infinity, limits.maxEta ?? Infinity);
  if (Number.isFinite(maxEta)) {
    const uLat = user.lat;
    const uLng = user.lng;
    parts.push(
      Prisma.sql`CEIL(d."prep_minutes" + (2.0 * 6371.0 * ASIN(SQRT(LEAST(1.0::double precision, POWER(SIN(((${uLat}::double precision - r."lat") * pi() / 180.0) / 2.0), 2) + COS(${uLat}::double precision * pi() / 180.0) * COS(r."lat" * pi() / 180.0) * POWER(SIN(((${uLng}::double precision - r."lng") * pi() / 180.0) / 2.0), 2)))) * 60.0 / 25.0)) <= ${maxEta}`,
    );
  }
  return Prisma.join(parts, " AND ");
}
export function tracked(order: Order) {
  return { ...order, status: status(order) };
}
export function catalogue(db: Prisma.TransactionClient, user: Profile, limits: Limits = {}) {
  const userId = user.id;
  return {
    async search(filters: Filters) {
      const restParts: Prisma.Sql[] = [Prisma.sql`r."city" = ${user.city}`];
      if (filters.cuisine)
        restParts.push(
          Prisma.sql`strpos(lower(r."cuisine"), lower(${filters.cuisine})) > 0`,
        );
      if (filters.minRating !== undefined)
        restParts.push(Prisma.sql`r."rating" >= ${filters.minRating}`);
      const rows = await db.$queryRaw<SearchRow[]>`
        SELECT
          r."id", r."name", r."city", r."cuisine", r."rating",
          r."is_open", r."open_hours", r."price_band", r."lat", r."lng",
          MIN(d."price")::int AS "minPrice",
          MIN(d."prep_minutes")::int AS "minPrep"
          ${filters.includeDishes ? Prisma.sql`, json_agg(d ORDER BY d."id") AS matches` : Prisma.empty}
        FROM "Restaurant" r
        JOIN "Dish" d ON d."restaurant_id" = r."id"
        WHERE ${Prisma.join(restParts, " AND ")}
          AND ${dishCondition(user, limits, filters)}
        GROUP BY r."id"
        ORDER BY r."rating" DESC
      `;
      return rows.map(({ lat, lng, minPrep, matches, ...r }) => ({
        ...(matches && {
          dishes: matches.map((d) => ({
            ...d,
            etaMinutes: Math.ceil(d.prep_minutes + travel(user, { lat, lng })),
          })),
        }),
        ...r,
        etaMinutes: Math.ceil(minPrep + travel(user, { lat, lng })),
      }));
    },
    async menu(id: string) {
      const rows = await db.$queryRaw<MenuRow[]>`
        SELECT
          r."id", r."name", r."city", r."cuisine", r."rating",
          r."is_open", r."open_hours", r."price_band", r."lat", r."lng",
          COALESCE(
            json_agg(
              json_build_object(
                'id', d."id",
                'restaurant_id', d."restaurant_id",
                'name', d."name",
                'veg_type', d."veg_type",
                'jain_friendly', d."jain_friendly",
                'spice_level', d."spice_level",
                'allergens', d."allergens",
                'price', d."price",
                'prep_minutes', d."prep_minutes",
                'rating', d."rating"
              ) ORDER BY d."id" ASC
            ) FILTER (WHERE d."id" IS NOT NULL),
            '[]'::json
          ) AS dishes
        FROM "Restaurant" r
        LEFT JOIN "Dish" d
          ON d."restaurant_id" = r."id"
          AND ${dishCondition(user, limits)}
        WHERE r."city" = ${user.city} AND r."id" = ${id}
        GROUP BY r."id"
      `;
      const row = rows[0];
      if (!row) return undefined;
      const { lat, lng, dishes, ...r } = row;
      const minutes = travel(user, { lat, lng });
      return {
        ...r,
        dishes: dishes.map((d) => ({
          ...d,
          etaMinutes: Math.ceil(d.prep_minutes + minutes),
        })),
      };
    },
    async cart() {
      const rows = await db.$queryRaw<
        {
          dishId: string;
          quantity: number;
          name: string;
          price: number;
          restaurantId: string;
        }[]
      >`
        SELECT
          ci."dishId",
          ci."quantity",
          d."name",
          d."price",
          d."restaurant_id" AS "restaurantId"
        FROM "CartItem" ci
        JOIN "Dish" d ON d."id" = ci."dishId"
        WHERE ci."userId" = ${userId}
        ORDER BY ci."dishId" ASC
      `;
      const items = rows.map(({ dishId, quantity, name, price }) => ({
        dishId,
        quantity,
        name,
        price,
      }));
      return {
        restaurantId: rows[0]?.restaurantId ?? null,
        items,
        total: items.reduce((sum, i) => sum + i.price * i.quantity, 0),
      };
    },
  };
}
export function reads(db: PrismaClient,user:Profile,limits:Limits={}) {
  const userId=user.id;
  return {
    ...catalogue(db,user,limits),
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

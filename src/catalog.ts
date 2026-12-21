import { PrismaClient, type Restaurant, type Dish } from "@prisma/client";
import { readFileSync } from "node:fs";
export async function seed(db: PrismaClient) {
  const restaurants: Restaurant[] = JSON.parse(
    readFileSync("data/restaurants.json", "utf8"),
  );
  const dishes: Dish[] = JSON.parse(readFileSync("data/dishes.json", "utf8"));
  return db.$transaction(
    async (tx) => {
      await tx.restaurant.createMany({
        data: restaurants,
        skipDuplicates: true,
      });
      await tx.dish.createMany({ data: dishes, skipDuplicates: true });
      return {
        restaurants: await tx.restaurant.count(),
        dishes: await tx.dish.count(),
      };
    },
    { timeout: 120_000, maxWait: 30_000 },
  );
}
export async function centre(db: PrismaClient, city: string) {
  const {
    _avg: { lat, lng },
  } = await db.restaurant.aggregate({
    where: { city },
    _avg: { lat: true, lng: true },
  });
  if (lat === null || lng === null) throw Error("Unknown city");
  return { city, address: city + " city centre", lat, lng };
}
export function publicRestaurant({
  id,
  name,
  city,
  cuisine,
  rating,
  is_open,
  open_hours,
  price_band,
}: Restaurant) {
  return { id, name, city, cuisine, rating, is_open, open_hours, price_band };
}

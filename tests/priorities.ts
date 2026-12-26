import { expect, test } from "vitest";
import type { PrismaClient } from "@prisma/client";
import { catalogue } from "../src/commerce.js";
import { centre } from "../src/catalog.js";
import { findMeal } from "../src/meal.js";
import { weatherPreference } from "../src/weather.js";
import { travel } from "../src/domain.js";

const periods = [
  "Breakfast",
  "Lunch",
  "Evening snacks",
  "Dinner",
  "Late night",
] as const;
const diets = ["veg", "jain", "eggetarian", "nonveg"] as const;
const cities = ["Bengaluru", "Chennai", "Delhi", "Hyderabad", "Mumbai", "Pune"];

function conditions(apparent_temperature: number, weather_code = 0) {
  return weatherPreference({
    time: Math.floor(Date.now() / 1000),
    temperature_2m: 25,
    apparent_temperature,
    precipitation: 0,
    weather_code,
  });
}

export function priorityTests(db: PrismaClient) {
  test.each(cities)(
    "P0 · %s restrictions hold across diets, budgets, meal periods and weather",
    async (city) => {
      const location = await centre(db, city);
      const rows = await db.dish.findMany({
        where: { restaurant: { city } },
        include: { restaurant: true },
      });
      const limits = { maxEta: 45, maxSpice: 3, allergens: ["dairy" as const] };
      const weatherCases = [
        conditions(30),
        conditions(18),
        conditions(24),
        conditions(34, 95),
        null,
      ];
      for (const diet of diets) {
        const profile = {
          ...location,
          id: "ranking-test",
          email: null,
          diet,
          budget: 1000,
          allergens: ["peanut" as const],
        };
        const restaurants = await catalogue(db, profile, limits).search({
          includeDishes: true,
        });
        // Independent fixture check so an over-filtered catalogue cannot pass by returning nothing.
        const safe = rows.filter(
          (d) =>
            d.restaurant.is_open &&
            !d.allergens.includes("peanut") &&
            !d.allergens.includes("dairy") &&
            d.spice_level <= 3 &&
            Math.ceil(d.prep_minutes + travel(location, d.restaurant)) <= 45 &&
            (diet === "nonveg" ||
              (diet === "eggetarian" && d.veg_type !== "nonveg") ||
              (d.veg_type === "veg" && (diet !== "jain" || d.jain_friendly))),
        );
        for (const budget of [0, 149, 1000]) {
          const eligible = safe.filter((d) => d.price <= budget);
          const byId = new Map(eligible.map((d) => [d.id, d]));
          const count = Math.min(
            3,
            new Set(eligible.map((d) => d.name.split(" (")[0])).size,
          );
          for (const period of periods)
            for (const weather of weatherCases) {
              const context = [
                city,
                diet,
                budget,
                period,
                weather?.reason ?? "offline",
              ].join(" / ");
              const offer = await findMeal(
                { quantity: 1, preview: false },
                budget,
                async (name) => {
                  if (name !== "search_restaurants")
                    throw Error(context + " unexpected " + name);
                  return { restaurants };
                },
                () => {},
                true,
                { period, city, weather: Promise.resolve(weather) },
              );
              const choices = offer?.choices ?? [];
              expect(choices, context).toHaveLength(count);
              for (const c of choices) {
                const dish = byId.get(c.id);
                expect(dish, context).toBeDefined();
                expect([c.name, c.price, c.restaurantId], context).toEqual([
                  dish?.name,
                  dish?.price,
                  dish?.restaurant_id,
                ]);
              }
            }
        }
      }
    },
    30000,
  );
}

test.each([
  ["P1 · combined weather and meal match", 30, 0, 400, "Quinoa Salad"],
  ["P1 · rain takes precedence over heat", 35, 61, 400, "Medu Vada"],
  [
    "P1 · equal relevance breaks by rating then price",
    null,
    0,
    400,
    "Veg Thali",
  ],
  ["P0 · budget beats weather and rating", 30, 0, 150, "Veg Thali"],
] as const)("%s", async (_, temp, code, budget, expected) => {
  const weather = temp === null ? null : conditions(temp, code);
  const dishes = [
    "Quinoa Salad",
    "Medu Vada",
    "Veg Thali",
    "Jeera Rice",
    "Fruit Custard",
  ].map((name, i) => ({
    name,
    id: String(i),
    spice_level: 1,
    price: [300, 200, 150, 200, 180][i],
    rating: [4, 5, 5, 5, 5][i],
    etaMinutes: 20,
  }));
  const menu = {
    id: "here",
    name: "Kitchen",
    cuisine: "Indian",
    is_open: true,
    dishes,
  };
  const result = await findMeal(
    { quantity: 1, preview: true },
    budget,
    async (name) => {
      expect(name).toBe("search_restaurants");
      return {
        restaurants: [
          { ...menu, id: "other" },
          { ...menu, id: "closed", is_open: false },
          menu,
        ],
      };
    },
    () => {},
    true,
    {
      period: "Lunch",
      restaurantId: "here",
      city: "Pune",
      weather: Promise.resolve(weather),
    },
  );
  expect(result?.choices[0].name).toBe(expected);
  expect(result?.choices.every((c) => c.restaurantId === "here")).toBe(true);
});

test.each([
  ["P1 · weather wins with equal ratings", 4, 4, "Fruit Custard"],
  [
    "P1 · meal time and a higher rating outweigh a weaker weather match",
    2,
    5,
    "Veg Thali",
  ],
  ["P2 · lower price breaks a tied score", 3, 5, "Veg Thali"],
] as const)("%s", async (_, fruitRating, thaliRating, expected) => {
  const dishes = ["Fruit Custard", "Veg Thali"].map((name, i) => ({
    id: String(i),
    name,
    price: i === 0 ? 200 : 150,
    rating: i === 0 ? fruitRating : thaliRating,
    etaMinutes: 20,
    spice_level: 1,
  }));
  const offer = await findMeal(
    { quantity: 1, preview: false },
    300,
    async () => ({
      restaurants: [
        { id: "R", name: "Cafe", cuisine: "Indian", is_open: true, dishes },
      ],
    }),
    () => {},
    true,
    {
      period: "Lunch",
      city: "Delhi",
      weather: Promise.resolve(conditions(32)),
    },
  );
  expect(offer?.choices[0].name).toBe(expected);
});

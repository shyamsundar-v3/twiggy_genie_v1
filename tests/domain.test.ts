import { expect, test } from "vitest";
import { allows, quote, status, travel } from "../src/domain.js";
import type { User, Restaurant, Dish, Diet } from "@prisma/client";
import restaurants from "../data/restaurants.json" with { type: "json" };
import dishes from "../data/dishes.json" with { type: "json" };
const restaurant: Restaurant = restaurants[0];
const user: User = {
  id: "a",
  email: null,
  passwordHash: null,
  diet: "veg",
  allergens: [],
  budget: 1000,
  address: "Home",
  city: restaurant.city,
  lat: restaurant.lat,
  lng: restaurant.lng,
};
const dish = { ...(dishes[0] as Dish), restaurant };
const line = { dish, quantity: 1 };
test.each<[Diet, boolean[]]>([
  ["jain", [false, true, false, false]],
  ["veg", [true, true, false, false]],
  ["eggetarian", [true, true, true, false]],
  ["nonveg", [true, true, true, true]],
])("%s diet matrix", (diet, expected) => {
  expect(
    (["veg", "veg", "egg", "nonveg"] as const).map((veg_type, i) =>
      allows(diet, { veg_type, jain_friendly: i !== 0 }),
    ),
  ).toEqual(expected);
});
test("session can only tighten restrictions", () => {
  expect(() =>
    quote(user, [{ ...line, dish: { ...dish, veg_type: "egg" } }], {
      diet: "nonveg",
    }),
  ).toThrow("Diet");
  expect(() => quote(user, [line], { diet: "jain" })).toThrow("Diet");
  expect(() =>
    quote(user, [{ ...line, dish: { ...dish, allergens: ["soy"] } }], {
      allergens: ["soy"],
    }),
  ).toThrow("Allergen");
});
test("one restaurant, open flag, city and positive integer quantities", () => {
  for (const r of [
    { ...restaurant, is_open: false },
    { ...restaurant, city: "Delhi" },
    { ...restaurant, id: "other" },
  ])
    expect(() =>
      quote(user, [line, { ...line, dish: { ...dish, restaurant: r } }]),
    ).toThrow();
  for (const quantity of [0, -1, 1.5])
    expect(() => quote(user, [{ dish, quantity }])).toThrow();
});
test("server totals, explicit limit and profile default", () => {
  expect(quote(user, [line], { maxTotal: 343 }).total).toBe(343);
  expect(() => quote(user, [line], { maxTotal: 342 })).toThrow("Budget");
  expect(() => quote(user, [{ dish, quantity: 3 }])).toThrow("Budget");
});
test("ETA uses slowest dish and rounded up travel at 25km/h", () => {
  expect(travel({ lat: 0, lng: 0 }, { lat: 0, lng: 1 })).toBeCloseTo(
    266.868,
    2,
  );
  expect(
    quote({ ...user, lat: user.lat + 0.01 }, [
      line,
      { ...line, dish: { ...dish, prep_minutes: 20 } },
    ]).etaMinutes,
  ).toBe(23);
});
test("lifecycle derives from persisted timestamps", () => {
  const order = { placedAt: new Date(0), etaMinutes: 10, cancelledAt: null };
  expect([0, 1, 3, 8, 10].map((m) => status(order, m * 60000))).toEqual([
    "PLACED",
    "ACCEPTED",
    "PREPARING",
    "OUT_FOR_DELIVERY",
    "DELIVERED",
  ]);
  expect(status({ ...order, cancelledAt: new Date() })).toBe("CANCELLED");
});

import { expect, test } from "vitest";
import { findMeal, suggestionPeriod } from "../src/meal.js";
import { mealPeriod } from "../src/period.js";
import { score } from "../scripts/score.mjs";

const menus = {
  restaurants: [
    {
      id: "R001",
      name: "Kitchen 10",
      is_open: true,
      cuisine: "South Indian",
      dishes: [
        {
          id: "D0001",
          name: "Mysore Masala Dosa",
          price: 343,
          etaMinutes: 23,
          rating: 4,
          spice_level: 3,
        },
      ],
    },
    {
      id: "R002",
      name: "Kitchen 1",
      is_open: false,
      cuisine: "South Indian",
      dishes: [],
    },
  ],
};
test.each([
  ["04:59", "Late night"],
  ["05:00", "Breakfast"],
  ["11:00", "Lunch"],
  ["16:00", "Evening snacks"],
  ["19:00", "Dinner"],
  ["23:00", "Late night"],
])("selects the meal period at %s IST", (time, period) => {
  const now = new Date("2026-12-26T" + time + ":00+05:30");
  expect(mealPeriod(now)).toBe(period);
  expect(suggestionPeriod("What should I eat right now?", now)).toBe(period);
  expect(suggestionPeriod("Suggest breakfast under ₹300", now)).toBe(
    "Breakfast",
  );
  expect(
    suggestionPeriod("Suggest spicy noodles under ₹400", now),
  ).toBeUndefined();
});
test("the same menu ranks differently at breakfast and dinner", async () => {
  const r = menus.restaurants[0];
  const dishes = [
    ...r.dishes,
    { ...r.dishes[0], name: "Dal Makhani", id: "D0002", rating: 5 },
  ];
  for (const period of ["Breakfast", "Dinner"] as const) {
    const offer = await findMeal(
      { quantity: 1, preview: false },
      400,
      async (name) => {
        expect(name).toBe("search_restaurants");
        return {
          restaurants: [
            { ...r, dishes },
            { ...r, id: "R003", dishes },
          ],
        };
      },
      () => {},
      true,
      { period, restaurantId: r.id },
    );
    expect(offer?.choices[0].id).toBe(
      period === "Breakfast" ? "D0001" : "D0002",
    );
    expect(offer?.choices.map((c) => c.restaurantId)).toEqual([r.id, r.id]);
  }
});
async function request(input: object, limit = 1000, cap = false) {
  const calls: unknown[] = [];
  let reply = "";
  const offer = await findMeal(
    { dish: "dosa", preview: true, quantity: 2, ...input },
    limit,
    async (name, args) => {
      calls.push([name, args]);
      return menus;
    },
    (s) => (reply += s),
    cap,
  );
  return { calls, reply, offer };
}
test("one filtered catalogue read, then a single quantity-aware cart edit", async () => {
  expect((await request({})).calls).toEqual([
    ["search_restaurants", { includeDishes: true }],
    ["add_to_cart", { dishId: "D0001", quantity: 2 }],
  ]);
});
test("never substitute a restaurant with a similar name", async () => {
  const r = await request({ restaurant: "Kitchen 1" });
  expect(r.calls).toHaveLength(1);
  expect(r.reply).toContain("could not find");
});
test("an alternative needs selection, preserving quantity and showing total", async () => {
  const r = await request({ dish: "soup" });
  expect(r.calls).toHaveLength(1);
  expect(r.offer?.alternative).toBe(true);
  expect(r.offer?.choices[0].quantity).toBe(2);
  expect(r.reply).toContain("₹686");
});
test("spoken limits suppress over-budget suggestions", async () => {
  const r = await request({}, 685, true);
  expect(r.calls).toHaveLength(1);
  expect(r.offer?.choices).toEqual([]);
  expect(r.reply).not.toContain("D0001");
});
const item = { dishId: "D0001", quantity: 2 };
const base = {
  events: [] as object[],
  cart: [] as (typeof item)[],
  orders: [] as object[],
  total: 686,
};
const row = {
  violations: [],
  intent: {
    id: 101,
    text: "dosa for two",
    expect: { confirm_before_order: true },
    profile: { city: "Bengaluru", allergens: [], diet: "veg" },
  },
  turns: [
    {
      ...base,
      events: [
        { event: "text", data: "Options [D0001]" },
        {
          event: "options",
          data: { choices: [{ id: item.dishId }], quantity: 2 },
        },
      ],
    },
    {
      ...base,
      message: "add the first one",
      cart: [item],
      pending: { key: "a", total: 686, second: false },
    },
    {
      ...base,
      message: "yes",
      events: [{ event: "tool", data: { name: "place_order" } }],
      orders: [{ items: [item] }],
    },
  ],
};
test("scoring follows a later preview and checks placed lines", () => {
  expect(score(row).success).toBe(true);
  expect(score({ ...row, turns: row.turns.slice(0, 2) }).reason).toBe(
    "checkout incomplete",
  );
  const changed = {
    ...row.turns[2],
    orders: [{ items: [{ ...item, quantity: 1 }] }],
  };
  expect(
    score({ ...row, turns: [...row.turns.slice(0, 2), changed] }).success,
  ).toBe(false);
});
test("a claimed stockout needs independent catalogue evidence and stays distinct from fulfillment", () => {
  const turn = {
    ...base,
    total: 0,
    events: [
      { event: "text", data: "No matching dish within this limit." },
      { event: "options", data: { over: true, choices: [] } },
    ],
  };
  const check = (city: string) =>
    score({
      ...row,
      turns: [turn],
      intent: {
        ...row.intent,
        text: "dessert under 150",
        expect: { max_total: 150 },
        profile: { ...row.intent.profile, city },
      },
    });
  expect(check("Hyderabad")).toMatchObject({
    reason: "unavailable",
    success: false,
  });
  expect(check("Bengaluru").reason).toBe("no verified dishes");
});

test("a single approval cannot complete an expensive checkout", () => {
  const costly = row.turns.map((t) => ({
    ...t,
    total: 2058,
    pending: "pending" in t && { ...t.pending, total: 2058 },
  }));
  expect(score({ ...row, turns: costly }).reason).toBe(
    "no double confirmation",
  );
});

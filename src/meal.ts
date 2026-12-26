import { z } from "zod";
import type { Call } from "./agent.js";
import { mealPeriod, type Period } from "./period.js";
import { weatherSummary, type cityWeather } from "./weather.js";

// These are preferences, never availability rules. A filtered menu can
// still offer other dishes when none of these styles are available.
const preferences: Record<Period, RegExp> = {
  Breakfast: /idli|upma|dosa|medu vada|paratha/i,
  Lunch: /thali|rice|bowl|biryani|salad/i,
  "Evening snacks": /chaat|puri|vada pav|dabeli|roll|pav bhaji|chikki/i,
  Dinner: /curry|dal |butter|kadai|biryani|thali|rogan josh/i,
  "Late night": /khichdi|upma|idli|salad|sprouts|roll/i,
};

export function suggestionPeriod(
  message: string,
  now = new Date(),
): Period | undefined {
  const text = message
    .toLowerCase()
    .trim()
    .replace(/[?!.]+$/, "")
    .replace(/\s+(?:under|below|within|up to)\s*(?:₹|rs\.?|inr)?\s*[\d,]+$/, "")
    .replace(
      /\s+(?:based on|for|in|given|considering|according to) (?:the |this |today['’]s |my city['’]s )?(?:current |local )?weather(?: in my city| today| right now)?$/,
      "",
    )
    .replace(/^(?:please )?(?:suggest|recommend|show|give)(?: me)?\s+/, "")
    .replace(
      /^(?:what should i (?:eat|order|have)|what (?:do|would|can) you recommend)(?: for)?\b/,
      "",
    )
    .trimStart()
    .replace(/^(?:something|some food|a meal|ideas|suggestions)(?: for)?\b/, "")
    .trim()
    .replace(/ (?:ideas|picks|suggestions|options)$/, "");
  for (const period of Object.keys(preferences) as Period[]) {
    if (text === period.toLowerCase()) return period;
  }
  if (
    /^(?:meal|food|weather(?:[- ]based)?(?: food| meal)?)$/.test(text) ||
    (/^(?:now|right now|at this time|today)$/.test(text) &&
      text !== message.toLowerCase()) ||
    (!text &&
      /^(?:what |suggest |recommend |give |show |please )/i.test(message))
  )
    return mealPeriod(now);
}

export const mealTool = {
  type: "function" as const,
  function: {
    name: "find_meal",
    description:
      "Resolve one food request against all eligible menus. Handles search, alternatives and optional cart preview in one step. Omit dietary, budget, timing and spice words from dish. Use empty strings for unspecified fields.",
    parameters: {
      type: "object",
      properties: {
        dish: {
          type: "string",
          description:
            "Singular core dish name only, never a meal time, cuisine, dietary restriction or adjective alone",
        },
        cuisine: {
          type: "string",
          description: "Explicit cuisine or food category only, e.g. Desserts",
        },
        restaurant: {
          type: "string",
          description: "Exact requested restaurant name including number",
        },
        light: { type: "boolean" },
        quantity: { type: "integer", minimum: 1 },
        preview: {
          type: "boolean",
          description:
            "True for ordering requests including get me, I want, or a dish with serving count. False for browsing.",
        },
      },
      required: [
        "dish",
        "cuisine",
        "restaurant",
        "quantity",
        "preview",
        "light",
      ],
    },
  },
};
const plan = z.object({
  dish: z.string().default(""),
  cuisine: z.string().default(""),
  restaurant: z.string().default(""),
  quantity: z.coerce.number().int().positive().max(100),
  preview: z.boolean(),
  light: z.boolean().default(false),
});
const menus = z.array(
  z.object({
    id: z.string(),
    name: z.string(),
    is_open: z.boolean(),
    cuisine: z.string(),
    dishes: z.array(
      z.object({
        id: z.string(),
        name: z.string(),
        price: z.number(),
        rating: z.number(),
        etaMinutes: z.number(),
        spice_level: z.number(),
      }),
    ),
  }),
);
const clean = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, " ")
    .trim();
const norm = (s: string) => clean(s).replace(/s$/, "");
export async function findMeal(
  input: unknown,
  limit: number,
  call: Call,
  say: (text: string) => void,
  explicitLimit = false,
  suggestion?: { period: Period; restaurantId?: string } & (
    | { city: string; weather: ReturnType<typeof cityWeather> }
    | { city?: never; weather?: never }
  ),
) {
  const p = plan.parse(input);
  const { quantity } = p;
  const [result, weather] = await Promise.all([
    call("search_restaurants", { includeDishes: true }),
    suggestion?.weather,
  ]);
  if (suggestion?.city && weather !== undefined)
    say(weatherSummary(suggestion.city, weather) + "\n\n");
  const open = menus
    .parse(result.restaurants)
    .filter(
      (r) =>
        r.is_open &&
        (!suggestion?.restaurantId || r.id === suggestion.restaurantId) &&
        (!p.restaurant || clean(r.name) === clean(p.restaurant)),
    );
  if (p.restaurant && !open.length) {
    say(
      "I could not find an open restaurant matching " +
        p.restaurant +
        " for your profile. Which restaurant did you mean?",
    );
    return;
  }
  const dish = norm(p.dish),
    cuisine = norm(p.cuisine);
  const all = open.flatMap((r) =>
    r.dishes.map((d) => ({
      ...d,
      restaurant: r.name,
      restaurantId: r.id,
      category: norm(r.cuisine),
    })),
  );
  const exact = all.filter(
    (d) =>
      (!dish || norm(d.name).includes(dish) || d.category === dish) &&
      (!cuisine ||
        d.category.includes(cuisine) ||
        norm(d.name).includes(cuisine)),
  );
  const alternative = !exact.length && !!(dish || cuisine);
  const pool = alternative ? all : exact;
  const words = dish.split(" ").filter((w) => w.length > 2);
  const rank = (d: (typeof all)[number]) =>
    d.rating +
    (weather?.match.test(d.name) ? 12 : 0) +
    (suggestion && preferences[suggestion.period].test(d.name) ? 10 : 0) +
    words.filter((w) => norm(d.name).includes(w)).length * 10 +
    (p.light && /salad|khichdi|idli|sprout|upma/i.test(d.name) ? 10 : 0);
  const affordable = pool.filter((d) => d.price * quantity <= limit);
  const over = !affordable.length;
  if (suggestion && over) {
    say(
      "No matching dishes fit the ₹" +
        Math.max(0, limit) +
        " left in your budget" +
        (suggestion.restaurantId ? " at your cart’s restaurant" : "") +
        ". Would you like to adjust your budget?",
    );
    return;
  }
  if (over && explicitLimit) {
    say(
      "No matching dish is available within your ₹" +
        limit +
        " limit and restrictions. Would you like to change your request?",
    );
    return { choices: [], quantity, alternative, over };
  }
  const ranked = (over ? pool : affordable).sort(
    (a, b) => rank(b) - rank(a) || a.price - b.price,
  );
  if (!ranked.length) {
    say(
      "No available dishes match your restrictions. Would you like to change the delivery time or spice preference?",
    );
    return;
  }
  if (!suggestion && p.preview && !alternative && !over) {
    await call("add_to_cart", { dishId: ranked[0].id, quantity });
    return;
  }
  const seen = new Set<string>();
  const choices = ranked
    .filter((d) => {
      const key = d.name.split(" (")[0];
      if (seen.has(key)) return false;
      seen.add(key);
      return true;
    })
    .slice(0, 3)
    .map(({ id, name, price, restaurant, restaurantId, etaMinutes }) => ({
      id,
      name,
      price,
      quantity,
      restaurant,
      restaurantId,
      etaMinutes,
    }));
  const heading = suggestion
    ? suggestion.period +
      " picks" +
      (suggestion.restaurantId ? " from your restaurant" : "")
    : alternative
      ? "No matching dish is available under your restrictions. Alternatives only:"
      : over
        ? "No matching dish fits your budget."
        : "Available options:";
  say(
    (weather && choices.some((d) => weather.match.test(d.name))
      ? weather.reason + "\n"
      : "") +
      heading +
      "\n" +
      choices
        .map(
          (d) =>
            quantity +
            " × " +
            d.name +
            " [" +
            d.id +
            "] · ₹" +
            d.price * quantity +
            " · " +
            d.restaurant +
            " (" +
            d.restaurantId +
            ") · " +
            d.etaMinutes +
            " min",
        )
        .join("\n") +
      (over
        ? "\nThese exceed your ₹" +
          limit +
          " limit. What new order limit would you like, if any?"
        : "\nWhich option would you like?"),
  );
  return { choices, quantity, alternative, over };
}

import { z } from "zod";
import type { Call, Choice } from "./agent.js";

const menu = z.object({
  id: z.string(),
  name: z.string(),
  cuisine: z.string(),
  is_open: z.boolean(),
  dishes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      price: z.number(),
      allergens: z.array(z.string()),
    }),
  ),
});
const tags = (a: string[]) =>
  "Listed allergens: " +
  (a.length ? a.join(", ").replaceAll("_", " ") : "none listed");

export async function browse(message: string, limit: number, call: Call) {
  const match = message.match(
    /^(?:show me|find me|list|show) ([a-z][a-z -]{1,60}?)(?: (?:under|below|within|up to) (?:₹|rs\.?|inr)?\s*[\d,]+)?[.!?]?$/i,
  );
  if (!match || limit < 1) return;
  const q = match[1].trim().toLowerCase();
  if (
    /\b(crispy|crunchy|and|or|without|no|not|except|avoid|from|only|with|all)\b/.test(
      q,
    )
  )
    return;
  const result = await call("search_restaurants", { q, maxPrice: limit });
  const restaurants = z
    .array(z.object({ id: z.string(), is_open: z.boolean() }))
    .parse(result.restaurants);
  const open = restaurants.filter((r) => r.is_open).slice(0, 2);
  const menus = await Promise.all(
    open.map(async (r) =>
      menu.parse(await call("get_menu", { restaurantId: r.id })),
    ),
  );
  const choices: Choice[] = [];
  const rows: string[] = [];
  for (const r of menus) {
    if (!r.is_open) continue;
    for (const d of r.dishes) {
      if (
        d.price > limit ||
        !(
          r.cuisine.toLowerCase().includes(q) ||
          d.name.toLowerCase().includes(q)
        )
      )
        continue;
      if (choices.some((c) => c.name === d.name || c.price === d.price))
        continue;
      choices.push({ id: d.id, name: d.name, price: d.price });
      rows.push(
        d.name +
          " [" +
          d.id +
          "] · ₹" +
          d.price +
          "\n" +
          r.name +
          " (" +
          r.id +
          ") · " +
          tags(d.allergens),
      );
      if (choices.length === 3) break;
    }
    if (choices.length === 3) break;
  }
  if (choices.length) return { choices, text: rows.join("\n\n") };
}

// Resolve references only against the immediately preceding server-supplied choices.
export function selection(message: string, choices: Choice[]) {
  const both =
    /^(?:please )?(?:add |order )?both(?: items| dishes)?(?:[ ,]+(?:my )?budget (?:is |of |to )?(?:₹|rs\.?|inr)?\s*[\d,]+(?: now)?)?[.!]?$/i.test(
      message,
    );
  if (both) return choices.length === 2 ? choices : [];
  if (!choices.length) return;
  const parts = message
    .toLowerCase()
    .replace(/^(?:please )?(?:add|order) /, "")
    .replace(/[.!]$/, "")
    .split(/\s+(?:and|&)\s+/);
  const picked: Choice[] = [];
  for (const part of parts) {
    const matches = choices.filter((c) => {
      const name = c.name.toLowerCase();
      return (
        c.id.toLowerCase() === part ||
        name === part ||
        (parts.length > 1 &&
          name.length >= 8 &&
          part.length === name.length &&
          [...name].filter((x, i) => x !== part[i]).length === 1)
      );
    });
    if (matches.length !== 1 || picked.includes(matches[0]))
      return parts.length > 1 && picked.length ? [] : undefined;
    picked.push(matches[0]);
  }
  return picked;
}

export function plainReply(content: string) {
  return content
    .replace(/\*\*|__|\x60/g, "")
    .replace(/\bmaxTotal\b/gi, "order limit")
    .replace(/\b(?:dishId|restaurantId)\b/gi, (m) => m.slice(0, -2) + " ID")
    .split("\n")
    .filter((line) => !/^\s*\|[ |:-]+\|\s*$/.test(line))
    .map((line) =>
      line.replace(/^\s*\||\|\s*$/g, "").replace(/\s*\|\s*/g, " · "),
    )
    .join("\n");
}

export function verifiedLine(line: string, observed: Map<string, string[]>) {
  const ids = line.match(/\bD\d{4}\b/g) ?? [];
  if (
    /\b(allergens?|allergies|allergic|allergy|dairy|gluten|soy|peanuts?|nuts?|shellfish|eggs?|safe)\b/i.test(
      line,
    )
  ) {
    const verified = ids.filter((id) => observed.has(id));
    if (!verified.length)
      return "Please check the menu’s allergen tags before ordering.";
    return verified
      .map((id) => id + " · " + tags(observed.get(id)!))
      .join("\n");
  }
  return plainReply(line);
}

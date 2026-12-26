import { z } from "zod";
import type { PrismaClient } from "@prisma/client";
import type { Call } from "./agent.js";

type Item = { dishId: string; quantity: number; name: string; price: number };
const menuSchema = z.object({
  name: z.string(),
  is_open: z.boolean(),
  dishes: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      price: z.number(),
      spice_level: z.number(),
    }),
  ),
});
const normalize = (s: string) => s.toLowerCase().replace(/[’']/g, "").trim();
const quantities: Record<string, number> = {
  one: 1,
  two: 2,
  three: 3,
  four: 4,
  five: 5,
  six: 6,
  seven: 7,
  eight: 8,
  nine: 9,
  ten: 10,
};

export async function handleEdit(
  db: PrismaClient,
  userId: string,
  message: string,
  items: Item[],
  restaurantId: unknown,
  limit: number,
  call: Call,
  say: (text: string) => void,
) {
  const text = normalize(message).replace(/[.!?]+$/, "");
  const count = text.match(
    /^(?:please )?(?:make (?:it|that|them)|change (?:it|that) to|set (?:the )?quantity to) (\w+)(?: please)?$/,
  );
  const quantity = count && (quantities[count[1]] ?? Number(count[1]));
  if (quantity && Number.isSafeInteger(quantity) && quantity > 0) {
    if (items.length !== 1)
      say(
        items.length
          ? "Which cart item should I change?"
          : "Which dish would you like " + quantity + " of?",
      );
    else
      await call("add_to_cart", {
        dishId: items[0].dishId,
        quantity,
        mode: "set",
      });
    return true;
  }
  const swap = text.match(
    /^(?:please )?(?:swap|replace) (?:the )?(.+?) (?:with|for) (?:something|a dish|an option) (?:less spicy|milder)$/,
  );
  if (swap) {
    const matches = items.filter(
      (i) =>
        ["it", "that"].includes(swap[1]) ||
        normalize(i.name).includes(swap[1]) ||
        normalize(i.dishId) === swap[1],
    );
    if (matches.length !== 1) {
      say("Which cart item should I replace?");
      return true;
    }
    const old = matches[0];
    const menu = menuSchema.parse(await call("get_menu", { restaurantId }));
    const original = menu.dishes.find((d) => d.id === old.dishId);
    const otherTotal = items
      .filter((i) => i !== old)
      .reduce((s, i) => s + i.price * i.quantity, 0);
    const replacement = menu.dishes
      .filter(
        (d) =>
          original &&
          menu.is_open &&
          d.spice_level < original.spice_level &&
          otherTotal + old.quantity * d.price <= limit &&
          !items.some((i) => i.dishId === d.id),
      )
      .sort((a, b) => b.spice_level - a.spice_level || a.price - b.price)[0];
    if (!replacement)
      say(
        "I couldn’t verify a milder option within your limit. Would you like another restaurant?",
      );
    else
      await call("add_to_cart", {
        dishId: replacement.id,
        quantity: old.quantity,
        replaceDishId: old.dishId,
      });
    return true;
  }
  const usual = text.match(
    /^(?:(?:please )?(?:order|get|add|repeat|reorder) )?(?:me )?(?:my |the )?(?:usual|last order|same again)(?: from (.+?))?(?: please)?$/,
  );
  if (!usual) return false;
  if (items.length) {
    say(
      "Your cart already has items. Remove them first, then ask for your usual again.",
    );
    return true;
  }
  const previous = await db.order.findMany({
    where: { userId, cancelledAt: null },
    include: { restaurant: { select: { name: true } } },
    orderBy: { placedAt: "desc" },
  });
  const order = previous.find(
    (o) => !usual[1] || normalize(o.restaurant.name) === usual[1],
  );
  if (!order) {
    say("I couldn’t find a matching past order. Which dish would you like?");
    return true;
  }
  const menu = menuSchema.parse(
    await call("get_menu", { restaurantId: order.restaurantId }),
  );
  const lines = z
    .array(
      z.object({ dishId: z.string(), quantity: z.number().int().positive() }),
    )
    .nonempty()
    .parse(order.items);
  if (
    !menu.is_open ||
    lines.some((l) => !menu.dishes.some((d) => d.id === l.dishId))
  ) {
    say(
      "Your previous order isn’t available with the current menu and restrictions. Would you like alternatives?",
    );
    return true;
  }
  const [first, ...additional] = lines;
  await call("add_to_cart", { ...first, additional });
  return true;
}

import OpenAI from "openai";
import { randomUUID } from "node:crypto";
import { Prisma, type PrismaClient } from "@prisma/client";
import type { Router } from "express";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { z } from "zod";
import { converse, tighten, type Message, type Call } from "./agent.js";
import type { Limits } from "./domain.js";
import type { Profile } from "./commerce.js";

const input = z.strictObject({
  message: z.string().trim().min(1).max(1500),
  approval: z.uuid().optional(),
});
const pendingSchema = z.object({
  key: z.uuid(),
  confirmationId: z.uuid(),
  expiresAt: z.string(),
  total: z.number(),
  second: z.boolean(),
});
type Pending = z.infer<typeof pendingSchema>;
const publicPending = (p: Pending | null) =>
  p
    ? { key: p.key, second: p.second, total: p.total, expiresAt: p.expiresAt }
    : null;
const lines = z.array(
  z.object({
    dishId: z.string(),
    name: z.string(),
    quantity: z.number(),
    price: z.number(),
  }),
);
const botError = (s: string) =>
  (
    ({
      "Budget exceeded":
        "That exceeds your budget. Try a smaller quantity or a cheaper option.",
      "Allergen conflict":
        "That conflicts with your allergy restrictions. Would you like a different dish?",
      "Diet conflict":
        "That does not match your diet. Would you like another option?",
      "Restaurant unavailable":
        "That restaurant is closed or outside your city.",
      "Mixed restaurants":
        "Your cart can hold dishes from one restaurant. Remove the current items before switching.",
      "Invalid confirmation":
        "That preview expired or changed. Ask for a new preview.",
      "Empty cart": "Your cart is empty. Which dish would you like?",
      "Model unavailable":
        "The chat model is unavailable. You can still add a dish by ID, edit quantities and review your cart.",
    }) as Record<string, string>
  )[s] ??
  "I could not finish that request. Check your cart before trying again.";
export function registerChat(api: Router, db: PrismaClient) {
  api.get("/chat", async (_, res) => {
    const { chat, pending, constraints } = await db.token.findUniqueOrThrow({
      where: { digest: res.locals.auth.digest },
    });
    res.json({
      chat,
      pending: publicPending(pendingSchema.nullable().parse(pending)),
      constraints,
    });
  });
  api.post("/chat", async (req, res) => {
    const { message, approval } = input.parse(req.body);
    const digest: string = res.locals.auth.digest;
    const user: Profile = res.locals.auth.user;
    const lease = randomUUID();
    const locked = await db.token.updateMany({
      where: {
        digest,
        OR: [{ lease: null }, { leaseUntil: { lt: new Date() } }],
      },
      data: { lease, leaseUntil: new Date(Date.now() + 310000) },
    });
    if (!locked.count) {
      res.status(409).json({ error: "A turn is already running" });
      return;
    }
    const client = new Client({ name: "twiggy-genie-web", version: "1.0.0" });
    const send = (event: string, data: unknown) =>
      res.write(JSON.stringify({ event, data }) + "\n");
    let answer = "",
      next: Pending | null = null;
    const say = (s: string) => {
      answer += s;
      send("text", s);
    };
    let history: Message[] = [];
    let constraints: Limits = {};
    let cart: Record<string, unknown> = {};
    let changed = false;
    try {
      const state = await db.token.findUniqueOrThrow({ where: { digest } });
      history = (state.chat as unknown as Message[]).slice(-20);
      history.push({ role: "user", content: message });
      const pending = pendingSchema.nullable().parse(state.pending);
      constraints = tighten(state.constraints as Limits, message);
      if (constraints.maxTotal !== undefined)
        constraints.maxTotal = Math.min(constraints.maxTotal, user.budget);
      // Consume the previous challenge before contacting MCP. A new prompt invalidates it.
      await db.token.update({
        where: { digest, lease },
        data: { pending: Prisma.DbNull, constraints },
      });
      res.set({
        "Content-Type": "application/x-ndjson; charset=utf-8",
        "Cache-Control": "no-store, no-transform",
        "X-Accel-Buffering": "no",
      });
      res.flushHeaders();
      const base =
        process.env.VERCEL === "1"
          ? "https://" +
            (process.env.VERCEL_ENV === "production"
              ? process.env.VERCEL_PROJECT_PRODUCTION_URL
              : process.env.VERCEL_URL)
          : "http://127.0.0.1:" + req.socket.localPort;
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", base), {
          requestInit: {
            headers: { authorization: req.get("authorization")! },
            redirect: "error",
          },
        }),
      );
      const call: Call = async (name, args = {}) => {
        const start = Date.now();
        send("tool", { name, args: name === "place_order" ? {} : args });
        const r = await client.callTool({ name, arguments: args });
        send("result", { name, ms: Date.now() - start, failed: !!r.isError });
        if (r.isError || !r.structuredContent) {
          const first = Array.isArray(r.content) ? r.content[0] : null;
          throw Error(first?.text ?? "Tool failed");
        }
        const data = r.structuredContent as Record<string, unknown>;
        if (name === "view_cart" || name === "add_to_cart") {
          cart = data;
          send("cart", cart);
        }
        if (name === "add_to_cart") changed = true;
        return data;
      };
      await call("view_cart");
      const items = lines.parse(cart.items);
      const yes =
        /^(yes|confirm|place order|yes,? place (?:the )?order)[.!]?$/i.test(
          message,
        );
      if (yes || approval) {
        if (
          !yes ||
          !pending ||
          approval !== pending.key ||
          Date.parse(pending.expiresAt) <= Date.now()
        ) {
          say(
            "There is no matching active preview. Ask me to review the cart first.",
          );
        } else if (pending.total > 2000 && !pending.second) {
          next = { ...pending, key: randomUUID(), second: true };
          say(
            "This order costs ₹" +
              pending.total +
              ", above ₹2,000. Confirm this amount once more to place the order.",
          );
        } else {
          const result = await call("place_order", {
            confirmationId: pending.confirmationId,
            acknowledged: pending.second,
          });
          say(
            "Order placed for ₹" +
              result.total +
              ". Estimated arrival in " +
              result.etaMinutes +
              " minutes. Order ID " +
              result.orderId,
          );
          send("order", result);
          await call("view_cart");
          constraints = { ...constraints, maxTotal: undefined };
        }
      } else {
        const quantity = message.match(
          /^(?:make it|change it to|set quantity to)\s+(one|two|three|four|five|\d+)[.!]?$/i,
        );
        const direct = message.match(
          /^(?:add|order)\s+(?:(\d+)\s+)?(D\d{4})[.!]?$/i,
        );
        const edit = message.match(/^(set|remove) (D\d{4})(?: (\d+))?$/i);
        const review =
          /^(review(?: my| the)? cart|preview(?: order)?|checkout|check out|place my order)[.!]?$/i.test(
            message,
          );
        if (/^(no|no thanks|don't order|stop)[.!]?$/i.test(message))
          say("No order placed. Your cart is unchanged.");
        else if (quantity && items.length !== 1)
          say("Which dish should I change the quantity for?");
        else if (quantity) {
          const n = quantity[1].toLowerCase();
          await call("add_to_cart", {
            dishId: items[0].dishId,
            quantity:
              Number(n) ||
              ["", "one", "two", "three", "four", "five"].indexOf(n),
            mode: "set",
          });
        } else if (direct)
          await call("add_to_cart", {
            dishId: direct[2].toUpperCase(),
            quantity: Number(direct[1] ?? 1),
          });
        else if (edit)
          await call("add_to_cart", {
            dishId: edit[2].toUpperCase(),
            quantity: Number(edit[3] ?? 0),
            mode: edit[1].toLowerCase(),
          });
        else if (
          /^(something (nice|good|tasty)|order (food|something)|i.m hungry)[.!]?$/i.test(
            message,
          )
        )
          say("What kind of food are you in the mood for?");
        else if (!review) {
          const context = {
            city: user.city,
            diet: user.diet,
            allergens: user.allergens,
            budget: user.budget,
            constraints,
            cart,
          };
          if (
            process.env.LLM_BASE_URL &&
            process.env.LLM_MODEL &&
            process.env.LLM_API_KEY
          )
            await converse(client, history, context, call, say);
          else {
            // Keep basic menu discovery usable when the deployment has no model credentials.
            const query = message.match(
              /\b(dosa|noodles?|desserts?|biryani|pizza|paneer|idli|upma|rice)\b/i,
            )?.[0];
            if (!query) throw Error("Model unavailable");
            const limit = constraints.maxTotal ?? user.budget;
            const search = await call("search_restaurants", {
              q: query,
              maxPrice: limit,
            });
            const matches = z
              .array(
                z.object({
                  id: z.string(),
                  name: z.string(),
                  is_open: z.boolean(),
                  cuisine: z.string(),
                }),
              )
              .parse(search.restaurants);
            const choices: string[] = [];
            for (const r of matches.filter((m) => m.is_open).slice(0, 3)) {
              const menu = await call("get_menu", { restaurantId: r.id });
              const dishes = z
                .array(
                  z.object({
                    id: z.string(),
                    name: z.string(),
                    price: z.number(),
                    spice_level: z.number(),
                  }),
                )
                .parse(menu.dishes);
              for (const d of dishes) {
                if (
                  d.price <= limit &&
                  (d.name + " " + r.cuisine)
                    .toLowerCase()
                    .includes(query.toLowerCase()) &&
                  (!/spicy/i.test(message) || d.spice_level >= 4)
                )
                  choices.push(
                    d.name +
                      " · ₹" +
                      d.price +
                      " · " +
                      r.name +
                      " — Add " +
                      d.id,
                  );
              }
              if (choices.length >= 3) break;
            }
            say(
              "Menu search only. The chat model is unavailable.\n" +
                (choices.length
                  ? "Type an Add command to choose a dish.\n" +
                    choices.slice(0, 3).join("\n")
                  : "No matching dishes found."),
            );
          }
        }
        if (changed || review) {
          if (!lines.parse(cart.items).length) say("Your cart is empty.");
          else {
            const p = await call("preview_order");
            next = pendingSchema.parse({
              ...p,
              key: randomUUID(),
              second: false,
            });
            const address = z.object({ address: z.string() }).parse(p.address);
            say(
              (answer ? "\n\n" : "") +
                lines
                  .parse(p.items)
                  .map(
                    (i) =>
                      i.quantity +
                      " × " +
                      i.name +
                      " · ₹" +
                      i.price * i.quantity,
                  )
                  .join("\n") +
                "\n₹" +
                p.total +
                " total · " +
                p.etaMinutes +
                " min · " +
                address.address +
                "\nPlace this order?",
            );
          }
        }
      }
    } catch (e) {
      next = null;
      const status = e instanceof OpenAI.APIError ? e.status : undefined;
      const raw = e instanceof Error ? e.message : "Unknown failure";
      const reason = raw
        .replaceAll(process.env.LLM_API_KEY || "__unused__", "[redacted]")
        .replace(/https?:\/\/\S+|[A-Za-z0-9_-]{28,}|Bearer \S+/gi, "[redacted]")
        .slice(0, 400);
      console.error("genie.failure", JSON.stringify({ status, reason }));
      const message =
        e instanceof OpenAI.APIError
          ? "Model request failed (" +
            (status ?? "connection error") +
            "). Check the provider configuration and quota."
          : ["Empty model response", "Model tool limit reached"].includes(raw)
            ? raw
            : botError(raw);
      say((answer ? "\n" : "") + message);
    } finally {
      await client.close().catch(() => {});
      history.push({ role: "assistant", content: answer });
      const saved = await db.token.updateMany({
        where: { digest, lease },
        data: {
          chat: history,
          lease: null,
          leaseUntil: null,
          constraints,
          pending: next ?? Prisma.DbNull,
        },
      });
      if (saved.count)
        send("done", { pending: publicPending(next), constraints });
      res.end();
    }
  });
}

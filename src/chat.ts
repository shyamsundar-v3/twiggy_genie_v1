import { handleEdit } from "./edits.js";
import { findMeal, suggestionPeriod } from "./meal.js";
import { cityWeather } from "./weather.js";
import { digest as hashInvite } from "./auth.js";
import { browse, selection } from "./replies.js";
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
      "ETA exceeded":
        "That cart would arrive later than your delivery limit. Try another dish or give me a new time limit.",
      "Spice conflict": "That cart doesn’t match your requested spice level.",
      "Cancellation unavailable":
        "This order can no longer be cancelled. Check Orders for its current status.",
      "Search city mismatch":
        "I can only search your current delivery city. Change it in Preferences to search elsewhere.",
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
      "Not found":
        "I could not find that dish or restaurant. Ask me to check the menu first so I can use the exact dish ID.",
      "Invalid quantity": "Please enter a valid whole-number quantity.",
      "Conflict. Check your cart and order status.":
        "A conflicting update happened. Check your cart and try again.",
      "Database unavailable":
        "The database took too long. Check your cart and orders before retrying.",
      "Group unavailable": "This group link is closed or expired.",
      "Dish unavailable":
        "Choose an available dish from the group restaurant. Only the host can change existing items.",
      "Model unavailable": "The chat model is missing its configuration.",
    }) as Record<string, string>
  )[s] ??
  "I could not finish that request. Check your cart before trying again.";
export function registerChat(api: Router, db: PrismaClient) {
  api.get("/chat", async (_, res) => {
    const { chat, pending, constraints } = await db.token.findUniqueOrThrow({
      where: { digest: res.locals.auth.digest },
    });
    res.json({
      chat: (chat as unknown as Message[]).filter((m) => !m.group),
      pending: publicPending(pendingSchema.nullable().parse(pending)),
      constraints,
    });
  });
  api.post("/chat", async (req, res) => {
    const { message, approval } = input.parse(req.body);
    const key = z
      .string()
      .regex(/^[a-f0-9]{64}$/)
      .optional()
      .parse(req.get("X-Group-Key"));
    const group = key ? hashInvite(key) : undefined;
    const digest: string = res.locals.auth.digest;
    const user: Profile = res.locals.auth.user;
    const lease = randomUUID();
    const now = new Date();
    const leaseUntil = new Date(now.getTime() + 125000);
    // Atomically acquire the lease, read prior turn state, and clear pending in one DB round trip.
    const lockedRows = await db.$queryRaw<
      { chat: unknown; pending: unknown; constraints: unknown }[]
    >`
      WITH prev AS (
        SELECT "digest", "chat", "pending", "constraints"
        FROM "Token"
        WHERE "digest" = ${digest}
          AND ("lease" IS NULL OR "leaseUntil" < ${now})
        FOR UPDATE
      )
      UPDATE "Token" t
      SET "lease" = ${lease}, "leaseUntil" = ${leaseUntil}, "pending" = NULL
      FROM prev
      WHERE t."digest" = prev."digest"
      RETURNING prev."chat", prev."pending", prev."constraints"
    `;
    const state = lockedRows[0];
    if (!state) {
      res.status(409).json({ error: "A turn is already running" });
      return;
    }
    const disconnected = new AbortController();
    const signal = AbortSignal.any([
      disconnected.signal,
      AbortSignal.timeout(90000),
    ]);
    res.once("close", () => disconnected.abort());
    if (res.destroyed) disconnected.abort();
    const client = new Client({ name: "twiggy-genie-web", version: "1.0.0" });
    const send = (event: string, data: unknown) =>
      !res.destroyed && res.write(JSON.stringify({ event, data }) + "\n");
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
    let choices: Message["choices"];
    let placedOrderId: string | undefined;
    try {
      history = (state.chat as unknown as Message[])
        .filter((m) => m.group === group)
        .slice(-20);
      history.push({ role: "user", content: message });
      const pending = pendingSchema.nullable().parse(state.pending);
      const prevConstraints = (state.constraints as Limits) ?? {};
      constraints = tighten(prevConstraints, message);
      // Persist tightened constraints before contacting MCP only when they changed.
      if (JSON.stringify(constraints) !== JSON.stringify(prevConstraints))
        await db.token.update({
          where: { digest, lease },
          data: { constraints },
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
      signal.throwIfAborted();
      await client.connect(
        new StreamableHTTPClientTransport(new URL("/mcp", base), {
          requestInit: {
            headers: {
              authorization: req.get("authorization")!,
              ...(key ? { "X-Group-Key": key } : {}),
            },
            redirect: "error",
          },
        }),
        { signal, timeout: 15000 },
      );
      const call: Call = async (name, args = {}) => {
        signal.throwIfAborted();
        const callId = randomUUID();
        const start = Date.now();
        send("tool", {
          callId,
          name,
          args: name === "place_order" ? {} : args,
        });
        const r = await client.callTool({ name, arguments: args }, undefined, {
          signal,
          timeout: 30000,
        });
        send("result", {
          callId,
          name,
          ms: Date.now() - start,
          failed: !!r.isError,
        });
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
      if (!approval) await call("view_cart");

      const yes =
        /^(yes|confirm|place order|yes,? place (?:the )?order)[.!]?$/i.test(
          message,
        );
      const loginPrompt =
        "Sign in or create an account to order. Your account has a separate cart.";
      // Cancellation requires an explicit command. Never accept a model-supplied order ID.
      const cancel = message.match(
        /^(?:please )?cancel(?: (?:my|the|that|this|last|my last))?(?: order)?(?: id)?(?:[ :#]+([a-f0-9-]{36}))?[.!]?$/i,
      );
      if (
        group &&
        (cancel ||
          yes ||
          approval ||
          /^(?:place|confirm|cancel|checkout|check out|remove|set|swap)\b/i.test(
            message,
          ))
      ) {
        say(
          "Only the host can edit existing items, check out or cancel the order.",
        );
      } else if (cancel && !approval) {
        const id = cancel[1] ?? history.at(-2)?.placedOrderId;
        if (!user.email) say("Sign in to cancel an order.");
        else if (!id || !z.uuid().safeParse(id).success)
          say(
            "Which order should I cancel? Send “cancel order” followed by the ID from Orders.",
          );
        else {
          try {
            const result = await call("cancel_order", {
              orderId: id.toLowerCase(),
            });
            say("Cancelled order " + result.orderId + ".");
            send("order", result);
          } catch (error) {
            if (error instanceof Error && error.message === "Not found")
              say("I couldn’t find that order in your account.");
            else throw error;
          }
        }
      } else if ((yes || approval) && !user.email) {
        say(loginPrompt);
      } else if (yes || approval) {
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
          placedOrderId = String(result.orderId);
          constraints = {
            diet: constraints.diet,
            allergens: constraints.allergens,
          };
          send("order", result);
          await call("view_cart");
        }
      } else {
        const direct = message.match(
          /^(?:add|order)\s+(?:(\d+)\s+)?(D\d{4})[.!]?$/i,
        );
        const edit = message.match(/^(set|remove) (D\d{4})(?: (\d+))?$/i);
        const review =
          /^(review(?: my| the)? cart|preview(?: order)?|checkout|check out|place my order)[.!]?$/i.test(
            message,
          );
        const items = lines.parse(cart.items);
        const period = !group && suggestionPeriod(message, now);
        const increase = message.match(
          /^increase (?:the )?quantity of (?:the )?(that|it|[a-z][a-z -]*?)(?: (?:with )?(?:price )?₹?(\d+)(?: price)?)?(?: to ([1-9]\d{0,5}))?[.!]?$/i,
        );
        const matches =
          increase &&
          items.filter(
            (item) =>
              (/^(it|that)$/i.test(increase[1]) ||
                [item.name, item.name.replace(/\s*\([^)]*\)$/, "")].some(
                  (name) =>
                    name.toLowerCase().endsWith(increase[1].toLowerCase()),
                )) &&
              (!increase[2] || item.price === Number(increase[2])),
          );
        if (/^(no|no thanks|don't order|stop)[.!]?$/i.test(message))
          say("No order placed. Your cart is unchanged.");
        else if (period) {
          const offer = await findMeal(
            { quantity: 1, preview: false },
            (constraints.maxTotal ?? user.budget) - Number(cart.total),
            call,
            say,
            true,
            {
              period,
              city: user.city,
              weather: cityWeather(db, user.city),
              restaurantId:
                typeof cart.restaurantId === "string"
                  ? cart.restaurantId
                  : undefined,
            },
          );
          if (offer) {
            choices = offer.choices;
            send("options", offer);
          }
        } else if (
          /^(?:now )?i have (?:a )?(?:more|higher|larger) budget[.!]?$/i.test(
            message,
          )
        )
          say(
            `Your profile budget is ₹${user.budget}. What total should I stay within?`,
          );
        else if (
          !group &&
          (await handleEdit(
            db,
            user.id,
            message,
            items,
            cart.restaurantId,
            constraints.maxTotal ?? user.budget,
            call,
            say,
          ))
        ) {
          // Successful edits use the same preview gate below.
        } else if (increase && matches) {
          if (matches.length !== 1)
            say("Which cart item would you like to increase?");
          else {
            const item = matches[0];
            const quantity = increase[3]
              ? Number(increase[3])
              : item.quantity + 1;
            const total = items.reduce(
              (sum, line) =>
                sum + line.price * (line === item ? quantity : line.quantity),
              0,
            );
            const limit = constraints.maxTotal ?? user.budget;
            if (quantity <= item.quantity)
              say(
                `You already have ${item.quantity} × ${item.name}. What quantity would you like?`,
              );
            else if (total > limit)
              say(
                `That would bring your cart to ₹${total}, over your ₹${limit} budget. Specify a new order limit to continue.`,
              );
            else
              await call("add_to_cart", {
                dishId: item.dishId,
                quantity,
                mode: "set",
              });
          }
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
        else if (!review) {
          const limit = constraints.maxTotal ?? user.budget;
          const previous = history.at(-2)?.choices ?? [];
          const ordinal = message.match(
            /^(?:add |order )?(?:the )?(first|second|third)(?: one)?[.!]?$/i,
          );
          const pick =
            ordinal &&
            previous[
              ["first", "second", "third"].indexOf(ordinal[1].toLowerCase())
            ];
          const selected = pick ? [pick] : selection(message, previous);
          const found = selected
            ? undefined
            : await browse(message, limit, call);
          if (selected) {
            if (!selected.length) {
              choices = previous;
              say(
                "Which two dishes should I add? Please include their names or IDs.",
              );
            } else {
              const total = selected.reduce(
                (sum, c) => sum + c.price * (c.quantity ?? 1),
                Number(cart.total),
              );
              const approximate =
                !pick &&
                !/\bboth\b/i.test(message) &&
                selected.some(
                  (c) =>
                    !message.toLowerCase().includes(c.name.toLowerCase()) &&
                    !message.toLowerCase().includes(c.id.toLowerCase()),
                );
              if (approximate && total <= limit) {
                choices = selected;
                say(
                  "Did you mean " +
                    selected.map((c) => c.name).join(" and ") +
                    "? Say “add both” to add them.",
                );
              } else if (total > limit) {
                choices = selected;
                say(
                  selected.map((c) => c.name).join(" and ") +
                    " would bring your cart to ₹" +
                    total +
                    ", above your ₹" +
                    limit +
                    " order limit. " +
                    "What order limit should I use?",
                );
              } else {
                const [first, ...additional] = selected.map((c) => ({
                  dishId: c.id,
                  quantity: c.quantity ?? 1,
                }));
                await call("add_to_cart", { ...first, additional });
              }
            }
          } else if (found) {
            choices = found.choices;
            say(found.text);
          } else if (
            /^(?:(?:increase|change|set) )?(?:my )?budget (?:is |to |of )?(?:₹|rs\.?|inr)?\s*[\d,]+(?: now)?[.!]?$/i.test(
              message,
            )
          ) {
            choices = previous;
            say(
              "Your order limit is ₹" +
                limit +
                "." +
                (previous.length === 2 ? " Add both dishes?" : ""),
            );
          } else {
            const context = {
              city: group ? "host delivery city" : user.city,
              group: !!group,
              diet: user.diet,
              allergens: user.allergens,
              budget: limit,
              constraints,
              cart,
            };
            // Reserve time for a validated cart preview and persisting the turn.
            const deadline = AbortSignal.timeout(60000);
            try {
              const offer = await converse(
                client,
                history,
                context,
                call,
                say,
                AbortSignal.any([signal, deadline]),
              );
              if (offer) {
                choices = offer.choices;
                send("options", offer);
              }
            } catch (error) {
              if (
                signal.aborted ||
                changed ||
                (!deadline.aborted &&
                  !(error instanceof OpenAI.APIConnectionTimeoutError))
              )
                throw error;
              say(
                "The model took too long. Please try a shorter search or name a restaurant.",
              );
            }
          }
        }
        if (group && (changed || review)) {
          const summary = lines
            .parse(cart.items)
            .map((i) => i.quantity + " × " + i.name)
            .join(", ");
          say(
            (changed ? "Added to the group cart. " : "") +
              (summary
                ? summary +
                  " · ₹" +
                  cart.total +
                  " total. Your host will review and place the order."
                : "The shared cart is empty."),
          );
        } else if (changed || review) {
          if (!lines.parse(cart.items).length) say("Your cart is empty.");
          else {
            const p = await call("preview_order");
            if (user.email)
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
                (user.email ? "\nPlace this order?" : "\n" + loginPrompt),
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
      const message = signal.aborted
        ? changed || approval
          ? "The request timed out. Check your cart and orders before retrying."
          : "That took too long. Please try a shorter search or name a restaurant."
        : status === 429
          ? "The AI provider is rate-limiting requests (429). Check your cart before trying again later."
          : status === 503
            ? "The model is temporarily unavailable (503). Please try again shortly."
            : e instanceof OpenAI.APIError
              ? "Model request failed (" +
                (status ?? "connection error") +
                "). Check the provider configuration and quota."
              : ["Empty model response", "Model tool limit reached"].includes(
                    raw,
                  )
                ? "I couldn’t get a complete reply. Please try a shorter request."
                : botError(raw);
      say((answer ? "\n" : "") + message);
    } finally {
      await client.close().catch(() => {});
      history.push({
        role: "assistant",
        content: answer,
        ...(choices ? { choices } : {}),
        ...(placedOrderId ? { placedOrderId } : {}),
      });
      const saved = await db.token.updateMany({
        where: { digest, lease },
        data: {
          chat: [
            ...(state.chat as unknown as Message[])
              .filter((m) => (group ? !m.group : !!m.group))
              .slice(-22),
            ...history.map((m) => ({ ...m, group })),
          ],
          lease: null,
          leaseUntil: null,
          constraints,
          pending: group
            ? ((state.pending as Prisma.InputJsonValue) ?? Prisma.DbNull)
            : (next ?? Prisma.DbNull),
        },
      });
      if (saved.count)
        send("done", { pending: publicPending(next), constraints });
      res.end();
    }
  });
}

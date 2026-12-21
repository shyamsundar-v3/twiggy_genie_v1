import express, { type ErrorRequestHandler } from "express";
import helmet from "helmet";
import { rateLimit } from "express-rate-limit";
import { z } from "zod";
import { Allergen, Diet, type PrismaClient } from "@prisma/client";
import { authenticate, hashPassword, session, verify } from "./auth.js";
import { centre } from "./catalog.js";
import { commerce } from "./domain.js";
import { reads, tracked, type Profile } from "./commerce.js";

const profile = z.strictObject({
  city: z.string().trim().min(1).max(80),
  diet: z.enum(Diet),
  allergens: z.array(z.enum(Allergen)).max(7),
  budget: z.int().positive().max(2147483647).default(500),
});
const address = {
  address: z.string().trim().min(1).max(300).optional(),
  lat: z.number().min(-90).max(90).optional(),
  lng: z.number().min(-180).max(180).optional(),
};
const credentials = z.strictObject({
  email: z.email().max(254).toLowerCase(),
  password: z.string().min(10).max(256),
});
const signup = profile.extend({ ...credentials.shape, ...address });
const patch = profile
  .extend({ ...address, budget: profile.shape.budget.removeDefault() })
  .partial();
const filters = z.strictObject({
  q: z.string().max(100).optional(),
  cuisine: z.string().max(80).optional(),
  veg: z
    .enum(["true", "false"])
    .transform((s) => s === "true")
    .optional(),
  minRating: z.coerce.number().min(0).max(5).optional(),
  maxPrice: z.coerce.number().positive().optional(),
  maxEta: z.coerce.number().positive().optional(),
});
const edit = z.strictObject({
  dishId: z.string().min(1).max(64),
  quantity: z.int().min(0).max(2147483647),
  mode: z.enum(["add", "set", "remove"]).default("add"),
});
const checkout = z.strictObject({
  confirmationId: z.uuid(),
  acknowledged: z.boolean().default(false),
});
const limit = (count: number) =>
  rateLimit({
    windowMs: 60000,
    limit: count,
    standardHeaders: true,
    legacyHeaders: false,
    message: { error: "Too many requests" },
  });
function coordinates(p: { lat?: number; lng?: number }) {
  if ((p.lat === undefined) !== (p.lng === undefined))
    throw Error("Incomplete coordinates");
}
export function createApp(db: PrismaClient) {
  const app = express();
  app.use(helmet(), express.json({ limit: "16kb" }));
  app.get("/health", (_, res) => {
    res.json({ ok: true });
  });
  const api = express.Router();
  app.use("/api", api);
  api.use((_, res, next) => {
    res.set("Cache-Control", "no-store");
    next();
  });
  api.post("/eval/token", limit(60), async (req, res) => {
    const p = profile.parse(req.body);
    const { token, record } = session();
    await db.user.create({
      data: { ...(await centre(db, p.city)), ...p, tokens: { create: record } },
    });
    res.json({ token });
  });
  api.use("/auth", limit(12));
  api.post("/auth/signup", async (req, res) => {
    const { password, ...p } = signup.parse(req.body);
    coordinates(p);
    const { token, record } = session();
    await db.user.create({
      data: {
        ...(await centre(db, p.city)),
        ...p,
        passwordHash: await hashPassword(password),
        tokens: { create: record },
      },
    });
    res.status(201).json({ token });
  });
  api.post("/auth/login", async (req, res) => {
    const { email, password } = credentials.parse(req.body);
    const user = await db.user.findUnique({ where: { email } });
    const valid = await verify(password, user?.passwordHash);
    if (!valid || !user) {
      res.status(401).json({ error: "Invalid credentials" });
      return;
    }
    const { token, record } = session();
    await db.token.create({ data: { ...record, userId: user.id } });
    res.json({ token });
  });
  api.use(async (req, res, next) => {
    const auth = await authenticate(db, req.get("authorization"));
    if (!auth) {
      res.status(401).json({ error: "Unauthorized" });
      return;
    }
    res.locals.auth = auth;
    next();
  });
  const user = (res: express.Response): Profile => res.locals.auth.user;
  const service = (res: express.Response) => commerce(db, user(res).id);
  const view = (res: express.Response) => reads(db, user(res));
  api.post("/auth/logout", async (_, res) => {
    await db.token.deleteMany({
      where: { digest: res.locals.auth.digest, userId: user(res).id },
    });
    res.sendStatus(204);
  });
  api.get("/profile", (_, res) => {
    res.json(user(res));
  });
  api.patch("/profile", async (req, res) => {
    const p = patch.parse(req.body);
    coordinates(p);
    const location =
      p.city && p.city !== user(res).city ? await centre(db, p.city) : {};
    res.json(
      await db.user.update({
        where: { id: user(res).id },
        data: { ...location, ...p },
        omit: { passwordHash: true },
      }),
    );
  });
  api.get("/restaurants", async (req, res) => {
    res.json(await view(res).search(filters.parse(req.query)));
  });
  api.get("/restaurants/:id/menu", async (req, res) => {
    const menu = await view(res).menu(req.params.id);
    if (!menu) {
      res.status(404).json({ error: "Restaurant unavailable" });
      return;
    }
    res.json(menu);
  });
  api.get("/cart", async (_, res) => {
    res.json(await view(res).cart());
  });
  api.post("/cart", async (req, res) => {
    const { dishId, quantity, mode } = edit.parse(req.body);
    await service(res).addToCart(dishId, quantity, mode);
    res.json(await view(res).cart());
  });
  api.post("/orders/preview", async (_, res) => {
    res.json(await service(res).preview());
  });
  api.post("/orders", async (req, res) => {
    const { confirmationId, acknowledged } = checkout.parse(req.body);
    res
      .status(201)
      .json(tracked(await service(res).place(confirmationId, acknowledged)));
  });
  api.get("/orders", async (_, res) => {
    res.json(await view(res).orders());
  });
  api.get("/orders/:id", async (req, res) => {
    res.json(await view(res).track(req.params.id));
  });
  api.post("/orders/:id/cancel", async (req, res) => {
    res.json(await view(res).cancel(req.params.id));
  });
  app.use(errors);
  return app;
}
const conflicts = new Set([
  "Additional acknowledgement required",
  "Invalid confirmation",
  "Empty cart",
  "Allergen conflict",
  "Diet conflict",
  "Mixed restaurants",
  "Budget exceeded",
  "Restaurant unavailable",
  "Cancellation unavailable",
]);
const errors: ErrorRequestHandler = (err, _, res, _next) => {
  if (
    err instanceof z.ZodError ||
    err.status === 400 ||
    err.status === 413 ||
    ["Unknown city", "Incomplete coordinates", "Invalid quantity"].includes(
      err.message,
    )
  )
    res.status(400).json({ error: "Invalid request" });
  else if (["P2025", "P2003"].includes(err.code))
    res.status(404).json({ error: "Not found" });
  else if (["P2002", "P2034"].includes(err.code))
    res.status(409).json({ error: "Conflict" });
  else if (conflicts.has(err.message))
    res.status(409).json({ error: err.message });
  else res.status(500).json({ error: "Internal error" });
};

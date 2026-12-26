import { beforeAll, afterAll, test, expect } from "vitest";
import EmbeddedPostgres from "embedded-postgres";
import { mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";
import { PrismaClient } from "@prisma/client";
import { seed, centre, publicRestaurant } from "../src/catalog.js";
const port = 20000 + Math.floor(Math.random() * 30000);
const password = randomUUID();
const pg = new EmbeddedPostgres({
  databaseDir: mkdtempSync(join(tmpdir(), "twiggy-")),
  password,
  port,
  persistent: false,
  initdbFlags: ["--encoding=UTF8", "--locale=C"],
  autoRehydrateSymlinks: true,
  onLog: () => {},
  authMethod: "scram-sha-256",
});
const db = new PrismaClient({
  datasourceUrl:
    "postgresql://postgres:" + password + "@127.0.0.1:" + port + "/postgres",
});
let started = false;
beforeAll(async () => {
  await pg.initialise();
  await pg.start();
  started = true;
  const client = pg.getPgClient("postgres", "127.0.0.1");
  await client.connect();
  try {
    await client.query(
      readFileSync("prisma/migrations/0001_initial/migration.sql", "utf8"),
    );
    await client.query(
      readFileSync("prisma/migrations/0002_rate_limits/migration.sql", "utf8"),
    );
    await client.query(
      readFileSync("prisma/migrations/0003_genie/migration.sql", "utf8"),
    );
    await client.query(
      readFileSync("prisma/migrations/0004_default_budget/migration.sql", "utf8"),
    );
    await client.query(
      readFileSync("prisma/migrations/0005_group_invite/migration.sql", "utf8"),
    );
    await client.query(
      readFileSync("prisma/migrations/0006_empty_group/migration.sql", "utf8"),
    );
  } finally {
    await client.end();
  }
  await seed(db);
}, 60000);
afterAll(async () => {
  await db.$disconnect();
  if (started) await pg.stop();
}, 30000);
test("migration and repeat seed preserve ids and counts", async () => {
  expect(await db.dish.count({ where: { spice_level: 0 } })).toBe(430);
  expect(await seed(db)).toEqual({ restaurants: 120, dishes: 3000 });
  expect(await db.restaurant.count({ where: { is_open: false } })).toBe(9);
  expect(await db.dish.findUnique({ where: { id: "D0001" } })).toMatchObject({
    restaurant_id: "R001",
  });
});
test("city centre uses every restaurant, including closed ones", async () => {
  const rows = await db.restaurant.findMany({ where: { city: "Pune" } });
  const result = await centre(db, "Pune");
  for (const key of ["lat", "lng"] as const)
    expect(result[key]).toBeCloseTo(
      rows.reduce((s, r) => s + r[key], 0) / 20,
      8,
    );
  await expect(centre(db, "Unknown")).rejects.toThrow();
});
test("all restaurant descriptions including three injection types are excluded", async () => {
  for (const r of await db.restaurant.findMany())
    expect(publicRestaurant(r)).not.toHaveProperty("description");
});
import { commerce } from "../src/domain.js";
async function shopper() {
  const user = await db.user.create({
    data: {
      ...(await centre(db, "Bengaluru")),
      diet: "veg",
      allergens: [],
      budget: 5000,
    },
  });
  return { user, service: commerce(db, user.id) };
}
test("default add increments, set replaces, remove clears, rejected edits roll back", async () => {
  const { service } = await shopper();
  await service.addToCart("D0001", 1);
  expect((await service.addToCart("D0001", 1))?.total).toBe(686);
  await expect(service.addToCart("D0001", 20)).rejects.toThrow("Budget");
  expect((await service.preview()).total).toBe(686);
  await service.addToCart("D0001", 1, "set");
  expect((await service.preview()).total).toBe(343);
  await service.addToCart("D0001", 0, "remove");
  await expect(service.preview()).rejects.toThrow("Empty");
});
test("unsafe swap rolls back and preserves the original line", async () => {
  const { service } = await shopper();
  await service.addToCart("D0001", 2);
  await expect(service.addToCart("D0002", 1, "add", "D0001")).rejects.toThrow(
    "Diet",
  );
  expect((await service.preview()).total).toBe(686);
});
test("cross-user, stale, expired and replayed previews cannot place orders", async () => {
  const { user, service } = await shopper();
  const other = await shopper();
  await other.service.addToCart("D0001", 1);
  await service.addToCart("D0001", 1);
  const { confirmationId: id } = await service.preview();
  await expect(other.service.place(id)).rejects.toThrow("Invalid");
  await service.addToCart("D0001", 2, "set");
  await service.addToCart("D0001", 1, "set");
  await expect(service.place(id)).rejects.toThrow("Invalid");
  const expired = await service.preview();
  await db.confirmation.updateMany({
    where: { userId: user.id },
    data: { expiresAt: new Date(0) },
  });
  await expect(service.place(expired.confirmationId)).rejects.toThrow(
    "Invalid",
  );
  const fresh = await service.preview();
  const place = () => service.place(fresh.confirmationId);
  const results = await Promise.allSettled([place(), place()]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  await service.addToCart("D0001", 1);
  await expect(place()).rejects.toThrow("Invalid");
  expect(await db.order.count({ where: { userId: user.id } })).toBe(1);
});
test("price and address changes invalidate previews", async () => {
  const { user, service } = await shopper();
  await service.addToCart("D0001", 1);
  const first = await service.preview();
  await db.user.update({
    where: { id: user.id },
    data: { address: "New home" },
  });
  await expect(service.place(first.confirmationId)).rejects.toThrow("Invalid");
  const second = await service.preview();
  const where = { id: "D0001" };
  await db.dish.update({ where, data: { price: 344 } });
  await db.dish.update({ where, data: { price: 343 } });
  await expect(service.place(second.confirmationId)).rejects.toThrow("Invalid");
});
test("allergen checked on add, preview and placement", async () => {
  const { user, service } = await shopper();
  const restricted = commerce(db, user.id, { allergens: ["peanut"] });
  const where = { id: "D0001" };
  await service.addToCart("D0001", 1);
  const preview = await service.preview();
  await db.dish.update({ where, data: { allergens: ["peanut"] } });
  try {
    await expect(restricted.addToCart("D0001", 1)).rejects.toThrow("Allergen");
    await expect(restricted.preview()).rejects.toThrow("Allergen");
    await expect(restricted.place(preview.confirmationId)).rejects.toThrow(
      "Allergen",
    );
  } finally {
    await db.dish.update({ where, data: { allergens: [] } });
  }
});
test("over 2000 requires separate acknowledgement", async () => {
  const { service } = await shopper();
  await service.addToCart("D0001", 6);
  const preview = await service.preview();
  expect(preview.needsAcknowledgement).toBe(true);
  await expect(service.place(preview.confirmationId)).rejects.toThrow(
    "acknowledgement",
  );
  expect((await service.place(preview.confirmationId, true)).total).toBe(2058);
});
import { apiTests } from "./api.js";
apiTests(db);
import { mcpTests } from "./mcp.js";
mcpTests(db);
import { chatTests } from "./chat.js";
chatTests(db);
import {liveTests} from "./live.js"; liveTests(db);
import { priorityTests } from "./priorities.js";
priorityTests(db);

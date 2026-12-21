import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { seed } from "./catalog.js";
const db = new PrismaClient();
try {
  console.log(await seed(db));
} finally {
  await db.$disconnect();
}

import "dotenv/config";
import { PrismaClient } from "@prisma/client";
import { createApp } from "./api.js";
const db = new PrismaClient();
const port = Number(process.env.PORT ?? 3000);
const server = createApp(db).listen(port, () =>
  console.log("Twiggy API listening on", port),
);
process.once("SIGTERM", () => server.close(() => void db.$disconnect()));

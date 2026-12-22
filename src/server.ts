import "dotenv/config";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { createApp } from "./api.js";

// Give a sleeping Neon compute time to wake up on the first connection.
const url = process.env.DATABASE_URL
  ? new URL(process.env.DATABASE_URL)
  : undefined;
if (url && !url.searchParams.has("connect_timeout"))
  url.searchParams.set("connect_timeout", "15");
const db = new PrismaClient({ datasourceUrl: url?.href });
const app = express();
app.use(createApp(db));
export default app;

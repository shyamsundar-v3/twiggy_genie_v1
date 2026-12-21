import "dotenv/config";
import express from "express";
import { PrismaClient } from "@prisma/client";
import { createApp } from "./api.js";

const db = new PrismaClient();
const app = express();
app.use(createApp(db));
export default app;

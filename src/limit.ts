import { digest } from "./auth.js";
import type { RequestHandler } from "express";
import { isIP } from "node:net";
import type { PrismaClient } from "@prisma/client";

export function limit(
  db: PrismaClient,
  bucket: "eval" | "auth" | "identity",
  max: number,
): RequestHandler {
  return async (req, res, next) => {
    const ip =
      process.env.VERCEL === "1"
        ? req.get("x-vercel-forwarded-for")
        : req.socket.remoteAddress;
    if (!ip || !isIP(ip)) {
      res.status(400).json({ error: "Missing client IP" });
      return;
    }
    const email = req.body?.email;
    const scope =
      bucket === "identity"
        ? "auth:" +
          digest(typeof email === "string" ? email.trim().toLowerCase() : "")
        : bucket;
    // PostgreSQL serializes increments per address, including across cold starts.
    const [row] = await db.$queryRaw<{ hits: number; seconds: number }[]>`
 INSERT INTO "RateLimit" AS r ("scope","ip","expiresAt","hits")
 VALUES (${scope},${ip}::inet,now()+interval '60 seconds',1)
 ON CONFLICT ("scope","ip") DO UPDATE SET
 "hits"=CASE WHEN r."expiresAt"<=now() THEN 1 ELSE r."hits"+1 END,
 "expiresAt"=CASE WHEN r."expiresAt"<=now() THEN excluded."expiresAt" ELSE r."expiresAt" END
 RETURNING "hits",ceil(extract(epoch FROM "expiresAt"-now()))::int AS seconds`;
    if (row.hits === 1 && Math.random() < 0.05)
      await db.$executeRaw`DELETE FROM "RateLimit" WHERE "expiresAt"<now()-interval '1 hour'`;
    res.set({
      "RateLimit-Limit": String(max),
      "RateLimit-Remaining": String(Math.max(0, max - row.hits)),
      "RateLimit-Reset": String(row.seconds),
    });
    if (row.hits > max) {
      res
        .set("Retry-After", String(row.seconds))
        .status(429)
        .json({ error: "Too many requests" });
      return;
    }
    next();
  };
}

import { randomBytes, createHash, scrypt, timingSafeEqual } from "node:crypto";
import type { PrismaClient } from "@prisma/client";
const random = () => randomBytes(32).toString("hex");
export const digest = (token: string) =>
  createHash("sha256").update(token).digest("hex");
function derive(password: string, salt: string) {
  return new Promise<Buffer>((resolve, reject) =>
    scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 3, maxmem: 64 * 1024 * 1024 },
      (error, key) => (error ? reject(error) : resolve(key)),
    ),
  );
}
export async function hashPassword(password: string) {
  const salt = random();
  return salt + ":" + (await derive(password, salt)).toString("hex");
}
export async function verify(password: string, stored?: string | null) {
  const [salt, key] = stored?.split(":") ?? [random(), "00".repeat(64)];
  return (
    timingSafeEqual(await derive(password, salt), Buffer.from(key, "hex")) &&
    !!stored
  );
}
export function session() {
  const token = random();
  return {
    token,
    record: {
      digest: digest(token),
      expiresAt: new Date(Date.now() + 86400000),
    },
  };
}
export async function authenticate(db: PrismaClient, header?: string) {
  const token = /^Bearer ([a-f0-9]{64})$/i.exec(header ?? "")?.[1];
  if (!token) return null;
  return db.token.findFirst({
    where: { digest: digest(token), expiresAt: { gt: new Date() } },
    select: {
      digest: true,
      constraints: true,
      user: { omit: { passwordHash: true } },
    },
  });
}

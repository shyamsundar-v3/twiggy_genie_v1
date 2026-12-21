import { execFileSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import { createRequire } from "node:module";
const require = createRequire(import.meta.url);
const prisma = (...args) =>
  execFileSync(
    process.execPath,
    [
      require
        .resolve("prisma/package.json")
        .replace(/package\.json$/, "build/index.js"),
      ...args,
    ],
    { stdio: "inherit" },
  );
prisma("generate");
const { build } = await import("vite");
await build({
  root: "web",
  publicDir: false,
  build: { outDir: "../public", emptyOutDir: true },
});
writeFileSync("public/.gitkeep", "");
if (process.env.VERCEL_ENV === "production") {
  for (const key of ["DATABASE_URL", "DIRECT_URL"]) {
    if (!URL.canParse(process.env[key]))
      throw Error("Missing or invalid " + key);
  }
  const pooled = new URL(process.env.DATABASE_URL);
  const direct = new URL(process.env.DIRECT_URL);
  if (
    !pooled.hostname.includes("-pooler.") ||
    pooled.hostname.replace("-pooler.", ".") !== direct.hostname ||
    pooled.pathname !== direct.pathname
  )
    throw Error("Use pooled and direct URLs for the same Neon database");
  prisma("migrate", "deploy");
}

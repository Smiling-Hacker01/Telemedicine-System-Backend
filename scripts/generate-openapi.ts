/**
 * Writes docs/api/openapi.json from the route schemas (QA-44).
 *
 *   npm run openapi:generate   write the file
 *   npm run openapi:check      exit 1 if the committed file is out of date
 */
import fs from "fs";
import path from "path";
import { createApp } from "../src/app/create-app.js";
import { OPENAPI_PATH, renderOpenApi } from "../src/app/openapi.js";
import { prisma } from "../src/config/database.js";
import { closeRedis } from "../src/config/redis.js";

async function main(): Promise<number> {
  const check = process.argv.includes("--check");
  const app = await createApp();
  try {
    await app.ready();
    const generated = renderOpenApi(app);
    if (check) {
      const committed = fs.existsSync(OPENAPI_PATH)
        ? fs.readFileSync(OPENAPI_PATH, "utf8").replace(/\r\n/g, "\n")
        : "";
      if (committed !== generated) {
        console.error(
          `${path.relative(process.cwd(), OPENAPI_PATH)} is out of date. Run: npm run openapi:generate`,
        );
        return 1;
      }
      console.log("OpenAPI document is up to date.");
      return 0;
    }
    fs.mkdirSync(path.dirname(OPENAPI_PATH), { recursive: true });
    fs.writeFileSync(OPENAPI_PATH, generated, "utf8");
    console.log(`Wrote ${path.relative(process.cwd(), OPENAPI_PATH)}`);
    return 0;
  } finally {
    await app.close();
    await prisma.$disconnect();
    await closeRedis();
  }
}

main().then(
  (code) => process.exit(code),
  (err) => {
    console.error("OpenAPI generation failed:", err);
    process.exit(1);
  },
);

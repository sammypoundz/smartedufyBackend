// Diff Prisma schema @@map/model names against actual MongoDB collections
const fs = require("fs");
const { PrismaClient } = require("@prisma/client");
const p = new PrismaClient();

const schema = fs.readFileSync("prisma/schema.prisma", "utf8");
const models = [...schema.matchAll(/model\s+(\w+)\s*\{([^}]*)\}/g)].map((m) => {
  const map = m[2].match(/@@map\("([^"]+)"\)/);
  return { model: m[1], collection: map ? map[1] : m[1] };
});

(async () => {
  const res = await p.$runCommandRaw({ listCollections: 1 });
  const existing = new Set(r.cursor.firstBatch.map((c) => c.name) ?? []);
  const missing = models.filter((m) => !existing.has(m.collection));
  if (missing.length) {
    console.log("MISSING COLLECTIONS:");
    missing.forEach((m) => console.log(` - ${m.model} -> ${m.collection}`));
  } else {
    console.log("All model collections exist.");
  }
  await p.$disconnect();
})();

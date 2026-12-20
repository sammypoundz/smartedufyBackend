// Inspect the onboarding batches and their record statuses so we can see why
// registration produced 0 registered / 0 duplicates / 0 failed.
import { PrismaClient } from "@prisma/client";
import dotenv from "dotenv";
dotenv.config();

const prisma = new PrismaClient();

async function main() {
  const batches = await prisma.onboardingBatch.findMany({
    orderBy: { createdAt: "desc" },
    take: 5,
    include: { records: { select: { status: true, flags: true } } },
  });
  for (const b of batches) {
    const counts: Record<string, number> = {};
    for (const r of b.records)
      counts[r.status] = (counts[r.status] || 0) + 1;
    console.log(
      b.id,
      b.status,
      `extracted=${b.extracted}`,
      `registered=${b.registered}`,
      `duplicates=${b.duplicates}`,
      `rejected=${b.rejected}`,
      JSON.stringify(counts),
    );
  }
}

main().finally(() => prisma.$disconnect());

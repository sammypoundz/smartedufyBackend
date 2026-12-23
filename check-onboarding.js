// Quick probe: count onboarding records by status + recently created students.
// Run with:  node check-onboarding.js <batchId>
// Reads DATABASE_URL from backend/.env automatically.
const fs = require("fs");
const path = require("path");

const envPath = path.join(__dirname, ".env");
for (const line of fs.readFileSync(envPath, "utf8").split(/\r?\n/)) {
  const m = line.match(/^\s*([A-Z0-9_]+)\s*=\s*(.*)\s*$/);
  if (m && !process.env[m[1]])
    process.env[m[1]] = m[2].replace(/^["']|["']$/g, "");
}

const batchId = process.argv[2];

async function main() {
  const { PrismaClient } = require("@prisma/client");
  const prisma = new PrismaClient();

  const totalStudents = await prisma.student.count();
  const totalUsers = await prisma.user.count();
  console.log(`Total students: ${totalStudents} | Total users: ${totalUsers}`);

  // Overall health: students created in the last 24h
  const since = new Date(Date.now() - 24 * 3600 * 1000);
  const recentStudents = await prisma.student.count({
    where: { createdAt: { gte: since } },
  });
  const recentUsers = await prisma.user.count({
    where: { role: "STUDENT", createdAt: { gte: since } },
  });
  console.log(
    `Students created in last 24h: ${recentStudents} | STUDENT users: ${recentUsers}`,
  );

  const recs = await prisma.onboardingRecord.groupBy({
    by: ["status"],
    _count: { status: true },
  });
  console.log(
    "All onboarding records:",
    recs.map((r) => `${r.status}=${r._count.status}`).join(", "),
  );

  {
    // Latest batch(es) by createdAt
    const newestBatch = await prisma.onboardingBatch.findFirst({
      orderBy: { createdAt: "desc" },
      select: { id: true },
    });
    console.log(`Newest batch: ${newestBatch ? newestBatch.id : "none"}`);
    const batches = await prisma.onboardingBatch.findMany({
      orderBy: { createdAt: "desc" },
      take: 3,
      select: { id: true, schoolId: true, status: true, createdAt: true },
    });
    for (const b of batches) {
      const c = await prisma.onboardingRecord.groupBy({
        by: ["status"],
        where: { batchId: b.id },
        _count: { status: true },
      });
      console.log(`Batch ${b.id} (${b.status}, ${b.createdAt.toISOString()}):`, c.map(r => `${r.status}=${r._count.status}`).join(", "));
    }
    // Any batches still IN progress (not COMPLETED)?
    const active = await prisma.onboardingBatch.findMany({
      where: { status: { not: "COMPLETED" } },
      orderBy: { createdAt: "desc" },
      take: 5,
      select: { id: true, status: true, createdAt: true },
    });
    if (active.length) console.log("ACTIVE (non-completed) batches:", JSON.stringify(active));
    else console.log("No active (non-completed) batches — nothing queued right now.");

    // The APPROVED=4 records: which batch are they in? This is what 'register' would pick up now.
    const approved = await prisma.onboardingRecord.findMany({
      where: { status: "APPROVED" },
      select: { batchId: true, name: true, className: true },
    });
    console.log("Currently APPROVED (pending registration):", JSON.stringify(approved));

    // Newest 2 students with their generated numbers
    const newestStudents = await prisma.student.findMany({
      orderBy: { createdAt: "desc" },
      take: 2,
      select: { name: true, admissionNumber: true, studentCode: true, createdAt: true },
    });
    for (const s of newestStudents) console.log(`NEW STUDENT: ${s.name} | adm=${s.admissionNumber} | code=${s.studentCode} | at=${s.createdAt.toISOString()}`);

    const rejects = await prisma.onboardingRecord.findMany({
      where: { batchId: batches[0].id, status: "REJECTED" },
      select: { name: true, flags: true, className: true, admissionNumber: true },
      take: 8,
    });
    if (rejects.length)
      console.log(
        "Sample rejected records (newest batch):",
        rejects.map((r) => `${r.name} (${r.className || "no-class"}) [${r.flags.join(",")}] adm=${r.admissionNumber || "none"}`).join("\n  "),
      );
    // Does the newest batch's school have a STUDENT ID Generator config?
    const schoolId = batches[0].schoolId;
    const cfg = await prisma.idGeneratorConfig.findUnique({
      where: { schoolId_role: { schoolId, role: "STUDENT" } },
    });
    console.log(
      `Newest batch schoolId=${schoolId}; STUDENT ID config:`,
      cfg ? `${cfg.format} counter=${cfg.counter}` : "NONE (default STU-{YEAR}-{####} will be used)",
    );
  }
  await prisma.$disconnect();
}
main().catch((e) => {
  console.error("PROBE ERROR:", e.message);
  process.exit(1);
});

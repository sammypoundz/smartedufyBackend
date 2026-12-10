const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();
const SCHOOL_ID = "6af43f227e16a9728c33bf07"; // A.M INTERNATIONAL SCHOOL KANO
const DATE = "11/01/2027";

(async () => {
  const templates = await prisma.reportCardTemplate.findMany({
    where: { schoolId: SCHOOL_ID },
  });
  for (const t of templates) {
    const defaults = t.reportCardDefaults
      ? JSON.parse(t.reportCardDefaults)
      : {
          formTeacherName: "",
          teacherRemark: "",
          principalName: "",
          principalRemark: "",
          principalSignature: "",
          nextTermBegins: "",
        };
    defaults.nextTermBegins = DATE;
    await prisma.reportCardTemplate.update({
      where: { id: t.id },
      data: { reportCardDefaults: JSON.stringify(defaults) },
    });
    console.log(`updated template "${t.name}" (${t.id}) -> nextTermBegins=${DATE}`);
  }
  // Verify
  const check = await prisma.reportCardTemplate.findMany({
    where: { schoolId: SCHOOL_ID },
    select: { name: true, reportCardDefaults: true },
  });
  console.log("VERIFY:", JSON.stringify(check, null, 1));
  await prisma.$disconnect();
})();

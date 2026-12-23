// Simulate the Result Compiler save path: resultService.bulkUpsert inside tenant context
const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

(async () => {
  // Pick a school that has students, an arm, a subject and an academic year
  const school = await prisma.school.findFirst({
    where: { name: { not: undefined } },
  });
  console.log("School:", school?.id, school?.name);

  const student = await prisma.student.findFirst({
    where: { schoolId: school.id, isActive: true },
  });
  const arm = await prisma.arm.findFirst({ where: { schoolId: school.id } });
  const subject = await prisma.subject.findFirst({
    where: { schoolId: school.id },
  });
  const year = await prisma.academicYear.findFirst({
    where: { schoolId: school.id },
  });
  console.log(
    "student",
    !!student,
    "arm",
    !!arm,
    "subject",
    !!subject,
    "year",
    !!year,
  );
  if (!student || !arm || !subject || !year) {
    console.log("Missing base data");
    return;
  }

  // The tenant middleware in src/config/prisma.ts injects schoolId on create.
  // Simulate exactly what the route does:
  const tenantId = school.id;
  const data = {
    studentId: student.id,
    subjectId: subject.id,
    armId: arm.id,
    term: "First Term",
    ca1: 5,
    ca2: 5,
    ca3: 5,
    ca: 15,
    exam: 20,
    total: 35,
    academicYearId: year.id,
    schoolId: tenantId,
  };

  try {
    const upsert = await prisma.result.upsert({
      where: {
        studentId_subjectId_armId_term_academicYearId: {
          studentId: student.id,
          subjectId: subject.id,
          armId: arm.id,
          term: "First Term",
          academicYearId: year.id,
        },
      },
      update: {
        ca: data.ca,
        exam: data.exam,
        total: data.total,
        score: data.total,
        academicYearId: year.id,
      },
      create: { ...data, score: data.total, grade: null },
    });
    console.log("UPSERT OK", upsert.id);
  } catch (e) {
    console.log("UPSERT FAILED:", e.message);
  }
  await prisma.$disconnect();
})();

const { PrismaClient } = require("@prisma/client");
const prisma = new PrismaClient();

(async () => {
  const students = await prisma.student.findMany({
    where: { name: { contains: "Abdulkarim" } },
    select: { id: true, name: true },
  });
  console.log("students:", JSON.stringify(students));
  for (const s of students) {
    const results = await prisma.result.findMany({
      where: { studentId: s.id },
      orderBy: { createdAt: "asc" },
      take: 60,
    });
    console.log(`\n=== ${s.name} (${s.id}) : ${results.length} results ===`);
    for (const r of results) {
      console.log(
        `subject=${r.subjectId} ca1=${r.ca1} ca2=${r.ca2} ca3=${r.ca3} ca=${r.ca} exam=${r.exam} total=${r.total} score=${r.score} grade=${r.grade} term=${r.term} year=${r.academicYearId}`,
      );
    }
  }

  // grading scales (school-wide, ungrouped)
  const schoolScales = await prisma.gradingScale.findMany({
    where: { groupId: null },
    orderBy: { minScore: "desc" },
  });
  console.log(
    "\nSchool-wide (ungrouped) scales:",
    JSON.stringify(schoolScales),
  );

  const groups = await prisma.gradingScaleGroup.findMany({
    include: { grades: { orderBy: { minScore: "desc" } } },
  });
  console.log(
    "\nGroups:",
    JSON.stringify(
      groups.map((g) => ({ id: g.id, name: g.name, grades: g.grades })),
    ),
  );

  // Verify recompute for Abdulkarim Abdulkarim
  const stu = students.find((s) => s.name === "Abdulkarim Abdulkarim");
  if (stu) {
    const st = await prisma.student.findUnique({
      where: { id: stu.id },
      select: { schoolId: true, class: { select: { gradingScaleGroupId: true } } },
    });
    const scales = await prisma.gradingScale.findMany({
      where: st.class?.gradingScaleGroupId
        ? { groupId: st.class.gradingScaleGroupId }
        : { groupId: null, schoolId: st.schoolId },
      orderBy: { minScore: "desc" },
    });
    console.log(`\nClass group id: ${st.class?.gradingScaleGroupId || "(none)"}; scales: ${scales.map((s) => s.grade + ":" + s.minScore + "-" + s.maxScore).join(", ")}`);
    const rs = await prisma.result.findMany({ where: { studentId: stu.id } });
    for (const r of rs) {
      const sc = scales.find((s) => r.total >= s.minScore && r.total <= s.maxScore);
      console.log(`total=${r.total} stored=${r.grade} -> recomputed=${sc?.grade}`);
    }
  }

  await prisma.$disconnect();
})();

// Save AI-scanned result-sheet rows directly into the Result table.
// Resolves the AI-read class label / subject / term against the school's
// records, fuzzy-matches student names, then bulk-upserts via resultService.
import prisma from '../config/db';
import { resultService, type ResultInput } from './resultService';

const norm = (s: string) => s.toLowerCase().replace(/[^a-z0-9]/g, "");
const normName = (s: string) =>
  s.toLowerCase().replace(/\s+/g, " ").trim();
const nameTokens = (s: string) => normName(s).split(" ").filter(Boolean);

export interface ScanSaveRow {
  name: string;
  admissionNumber?: string | null;
  ca1?: number | null;
  ca2?: number | null;
  ca3?: number | null;
  exam?: number | null;
}

export interface ScanSaveContext {
  /** Arm the scores belong to (required). */
  armId?: string;
  /** Subject the scores belong to (required). */
  subjectId?: string;
  term?: string;
  academicYearId?: string;
  /** AI-read labels off the sheet, used when explicit IDs are missing. */
  detectedClassLabel?: string | null;
  detectedSubject?: string | null;
  detectedTerm?: string | null;
}

export interface ScanSaveReport {
  saved: number;
  skipped: { name: string; reason: string }[];
  resolved: {
    armId: string | null;
    armLabel: string | null;
    subjectId: string | null;
    subjectName: string | null;
    term: string | null;
    academicYearId: string | null;
  };
}

/** Map a term name like "First Term" to the canonical Result term value. */
function normalizeTerm(raw?: string | null): string | null {
  if (!raw) return null;
  const n = raw.toLowerCase();
  if (n.includes("first") || n === "1" || n.includes("1st")) return "First Term";
  if (n.includes("second") || n === "2" || n.includes("2nd")) return "Second Term";
  if (n.includes("third") || n === "3" || n.includes("3rd")) return "Third Term";
  return null;
}

export async function saveScannedResults(
  schoolId: string,
  rows: ScanSaveRow[],
  context: ScanSaveContext,
): Promise<ScanSaveReport> {
  // ---------- Resolve arm (class) ----------
  let arm: { id: string; label: string } | null = null;
  if (context.armId) {
    const a = await prisma.arm.findFirst({
      where: { id: context.armId, schoolId },
      include: { class: { select: { name: true } } },
    });
    if (a)
      arm = {
        id: a.id,
        label: `${a.class?.name ?? ""} ${a.letter}`.trim(),
      };
  } else if (context.detectedClassLabel) {
    const [classes, arms] = await Promise.all([
      prisma.class.findMany({ where: { schoolId }, select: { id: true, name: true } }),
      prisma.arm.findMany({
        where: { schoolId },
        select: { id: true, letter: true, alias: true, classId: true },
      }),
    ]);
    const nl = norm(context.detectedClassLabel);
    const classHit =
      classes.find((c) => norm(c.name) === nl) ??
      classes.find((c) => nl.includes(norm(c.name)) && norm(c.name).length >= 2);
    if (classHit) {
      const classArms = arms.filter((a) => a.classId === classHit.id);
      const classNameNorm = norm(classHit.name);
      const armPart = nl.replace(classNameNorm, "");
      const armHit =
        classArms.find((a) => norm(a.alias || "") === armPart) ??
        classArms.find((a) => norm(a.letter || "") === armPart) ??
        (armPart ? undefined : classArms[0]);
      if (armHit)
        arm = { id: armHit.id, label: `${classHit.name} ${armHit.letter}`.trim() };
    }
  }
  if (!arm)
    throw new Error(
      `Could not resolve the class from the sheet${context.detectedClassLabel ? ` ("${context.detectedClassLabel}")` : ""}. Select the class and try again.`,
    );

  // ---------- Resolve subject ----------
  let subject: { id: string; name: string } | null = null;
  if (context.subjectId) {
    const s = await prisma.subject.findFirst({
      where: { id: context.subjectId, schoolId },
    });
    if (s) subject = { id: s.id, name: s.name };
  } else if (context.detectedSubject) {
    const subjects = await prisma.subject.findMany({
      where: { schoolId },
      select: { id: true, name: true },
    });
    const target = norm(context.detectedSubject);
    subject =
      subjects.find((s) => norm(s.name) === target) ??
      subjects.find((s) => norm(s.name).includes(target) || target.includes(norm(s.name))) ??
      null;
  }
  if (!subject)
    throw new Error(
      `Could not resolve the subject from the sheet${context.detectedSubject ? ` ("${context.detectedSubject}")` : ""}. Select the subject and try again.`,
    );

  // ---------- Resolve term + academic year ----------
  const term =
    normalizeTerm(context.term) ??
    normalizeTerm(context.detectedTerm) ??
    "First Term";
  let academicYearId = context.academicYearId ?? null;
  if (!academicYearId) {
    const activeYear = await prisma.academicYear.findFirst({
      where: { schoolId, isActive: true },
      select: { id: true },
    });
    academicYearId = activeYear?.id ?? null;
  }

  // ---------- Match students in the arm ----------
  const students = await prisma.student.findMany({
    where: { schoolId, armId: arm.id },
    select: { id: true, name: true, admissionNumber: true },
  });
  const admMap = new Map(
    students
      .filter((s) => s.admissionNumber)
      .map((s) => [String(s.admissionNumber).trim().toLowerCase(), s]),
  );

  const matchStudent = (row: ScanSaveRow) => {
    if (row.admissionNumber) {
      const hit = admMap.get(String(row.admissionNumber).trim().toLowerCase());
      if (hit) return hit;
    }
    const n = normName(row.name);
    let m = students.find((s) => normName(s.name) === n);
    if (m) return m;
    m = students.find(
      (s) => normName(s.name).includes(n) || n.includes(normName(s.name)),
    );
    if (m) return m;
    const rt = nameTokens(row.name);
    return students.find((s) => {
      const st = nameTokens(s.name);
      const [small, big] = st.length <= rt.length ? [st, rt] : [rt, st];
      return small.length > 0 && small.every((t) => big.includes(t));
    });
  };

  const results: ResultInput[] = [];
  const skipped: { name: string; reason: string }[] = [];
  for (const row of rows) {
    if (!row.name.trim()) continue;
    const student = matchStudent(row);
    if (!student) {
      skipped.push({ name: row.name, reason: "No matching student in the class" });
      continue;
    }
    const ca1 = row.ca1 ?? 0;
    const ca2 = row.ca2 ?? 0;
    const ca3 = row.ca3 ?? 0;
    const exam = row.exam ?? 0;
    const ca = ca1 + ca2 + ca3;
    const total = ca + exam;
    results.push({
      studentId: student.id,
      subjectId: subject.id,
      armId: arm.id,
      term,
      ca,
      ca1,
      ca2,
      ca3,
      exam,
      total,
      academicYearId: academicYearId ?? undefined,
    });
  }

  if (results.length > 0) {
    await resultService.bulkUpsert(results);
  }

  return {
    saved: results.length,
    skipped,
    resolved: {
      armId: arm.id,
      armLabel: arm.label,
      subjectId: subject.id,
      subjectName: subject.name,
      term,
      academicYearId,
    },
  };
}

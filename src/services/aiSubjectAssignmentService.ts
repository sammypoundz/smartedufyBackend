// ============================================================
// AI SUBJECT REGISTRATION & CLASS ASSIGNMENT service
// (Super Admin console). Resolves subject names from an uploaded
// image OR a free-text prompt, validates them against the school's
// existing Subject records (auto-registers genuinely new ones only
// with explicit confirmation) and assigns them to class arms via
// the EXISTING SubjectArm join structure (idempotent — a subject
// already linked to the arm is skipped, not duplicated).
// ============================================================
import { prisma } from "../config/prisma";
import { runWithTenant } from "../utils/tenantContext";
import { callOpenRouter, OPENROUTER_MODEL } from "./openRouterService";
import { documentToPageImages } from "./pdfUtils";
import { logAiUsage } from "./aiUsageService";

export interface ResolvedSubject {
  name: string;
  confidence: "high" | "medium" | "low";
}

export interface ImageResolveResult {
  subjects: ResolvedSubject[];
  classLabels: string[];
  /** The AI's own explanation of how it determined the target classes. */
  interpretation: string;
  /** Verbatim snippets from the document backing that decision. */
  classEvidence: string[];
}

export interface AssignmentPlanItem {
  subjectName: string;
  matchedSubjectId: string | null; // existing Subject in this school
  willCreate: boolean; // subject not registered yet
  armIds: string[]; // arms (class arms/categories) to assign
}

export interface PlanResult {
  items: AssignmentPlanItem[];
  model: string;
}

const SUBJECT_PROMPT = `You are an expert OCR + interpretation assistant reading a document that lists SCHOOL SUBJECTS (a curriculum page, subject list, brochure, timetable, scheme of work, or course registration form).

STEP 1 — EXTRACT: read every subject name in the document. Ignore student names, scores, teachers and other text.
STEP 2 — INTERPRET: the document may be vague or implicit about which classes the subjects belong to. Infer the target classes even when not stated literally:
- A Nigerian curriculum page listing "Basic Science, Basic Technology, Business Studies" implicitly targets JUNIOR SECONDARY (JSS) classes — output classLabels like ["JSS 1", "JSS 2", "JSS 3"] ONLY if the school structure is unknown, otherwise reflect exactly what the document shows.
- A timetable column headed "JSS1" applies to JSS 1; a section labelled "Senior Secondary Subjects" applies to SSS classes.
- "Science subjects for SS2" means class "SS2" (Science arm if the school splits arms).
- If truly nothing indicates the classes, return an empty classLabels array — do NOT guess a level blindly.

Rules:
- Correct orientation mentally — the image may be rotated, dim or skewed.
- Transcribe subject names in ENGLISH, properly capitalised (e.g. "Further Mathematics", "Basic Science"); translate non-English titles to their standard English subject names.
- Merge duplicates case-insensitively.
- Exclude non-subject rows (headers like "SUBJECTS", page numbers, serial numbers).
- Output "classLabels": every class/level label the document refers to (explicit OR reasonably inferred, e.g. "JSS 1", "SS 2 Science", "Primary 5"). Normalise spelling ("Jss1" -> "JSS 1", "Sss 2" -> "SS 2"). Empty array if genuinely unidentifiable.
- "interpretation": one short English sentence explaining how you determined the target classes (e.g. "The page groups Basic Science and Business Studies, which are junior-secondary subjects, so JSS 1–3 were inferred.").
- "classEvidence": verbatim snippets from the document that support the class decision (empty array if inferred from subject knowledge alone).
- confidence: "high" clear print, "medium" slightly unclear, "low" guessing.

Respond with ONLY valid JSON (no markdown, no commentary):
{"subjects":[{"name":string,"confidence":"high"|"medium"|"low"}],"classLabels":string[],"interpretation":string,"classEvidence":string[]}`;

const PROMPT_RESOLVE = `Extract the school SUBJECT names the user wants registered/assigned from their request.
The user may write casually or vaguely (e.g. "add Maths, English and Biology to JSS1 A and B" or just "register science subjects for the juniors").
Normalise each subject to a proper, recognisable name in ENGLISH (e.g. "maths" -> "Mathematics"; "chem" -> "Chemistry").
STEP 2 — INTERPRET the classes: if class labels are stated, output them normalised ("Jss1" -> "JSS 1"). If they are only implied (e.g. "juniors" -> ["JSS 1","JSS 2","JSS 3"], "science class" -> the SSS science class labels), infer them and explain how in "interpretation". Empty classLabels array only if nothing at all indicates a level.
Also extract any class or class-arm labels mentioned.

Respond with ONLY valid JSON (no markdown, no commentary):
{"subjects":[{"name":string,"confidence":"high"|"medium"|"low"}],"classLabels":string[],"interpretation":string}`;

function normalize(name: string): string {
  return name.toLowerCase().replace(/[^a-z0-9]/g, "");
}

// ---------- AI resolution ----------
export async function resolveSubjectsFromImage(
  schoolId: string,
  buffer: Buffer,
  mimeType: string,
): Promise<ImageResolveResult> {
  const pages = await documentToPageImages(buffer, mimeType);
  const dataUrls = pages.map((p) => `data:${p.mimeType};base64,${p.base64}`);
  const { text, model, usage } = await callOpenRouter(
    [
      {
        role: "user",
        content: [
          { type: "text" as const, text: SUBJECT_PROMPT },
          ...dataUrls.map((url) => ({
            type: "image_url" as const,
            image_url: { url },
          })),
        ],
      },
    ],
    { temperature: 0 },
  );
  if (!text)
    throw Object.assign(new Error("AI returned no readable content."), {
      status: 422,
    });

  const parsed = safeParse(text);
  const subjects: ResolvedSubject[] = (
    Array.isArray(parsed?.subjects) ? parsed.subjects : []
  )
    .filter((s: any) => s?.name && typeof s.name === "string")
    .map((s: any) => ({
      name: String(s.name).trim(),
      confidence: ["high", "medium", "low"].includes(s.confidence)
        ? s.confidence
        : "medium",
    }));
  dedupeInPlace(subjects);
  const imgClassLabels: string[] = Array.isArray(parsed?.classLabels)
    ? parsed.classLabels
        .filter((c: any) => typeof c === "string" && c.trim())
        .map((c: string) => c.trim())
    : [];
  const interpretation: string =
    typeof parsed?.interpretation === "string" ? parsed.interpretation : "";
  const classEvidence: string[] = Array.isArray(parsed?.classEvidence)
    ? parsed.classEvidence.filter((e: any) => typeof e === "string")
    : [];

  await logAiUsage({
    schoolId,
    operation: "SUBJECT_REGISTRATION_EXTRACT",
    provider: "openrouter",
    model,
    status: "SUCCESS",
    inputTokens: usage.prompt_tokens,
    outputTokens: usage.completion_tokens,
    costUsd: usage.cost,
    tokensCharged: Math.max(1, subjects.length),
  }).catch(() => {});

  return { subjects, classLabels: imgClassLabels, interpretation, classEvidence };
}

export async function resolveSubjectsFromPrompt(prompt: string): Promise<{
  subjects: ResolvedSubject[];
  classLabels: string[];
  interpretation: string;
}> {
  const { text } = await callOpenRouter(
    [{ role: "user", content: PROMPT_RESOLVE + `\n\nUSER REQUEST: ${prompt}` }],
    { temperature: 0 },
  );
  if (!text)
    throw Object.assign(new Error("AI returned no readable content."), {
      status: 422,
    });
  const parsed = safeParse(text);
  const subjects: ResolvedSubject[] = (
    Array.isArray(parsed?.subjects) ? parsed.subjects : []
  )
    .filter((s: any) => s?.name && typeof s.name === "string")
    .map((s: any) => ({
      name: String(s.name).trim(),
      confidence: ["high", "medium", "low"].includes(s.confidence)
        ? s.confidence
        : "medium",
    }));
  dedupeInPlace(subjects);
  const classLabels: string[] = Array.isArray(parsed?.classLabels)
    ? parsed.classLabels
        .filter((c: any) => typeof c === "string")
        .map((c: string) => c.trim())
    : [];
  return {
    subjects,
    classLabels,
    interpretation: typeof parsed?.interpretation === "string" ? parsed.interpretation : "",
  };
}

function safeParse(text: string): any {
  try {
    return JSON.parse(text);
  } catch {
    const m = text.match(/\{[\s\S]*\}/);
    if (!m)
      throw Object.assign(new Error("AI response was not valid JSON."), {
        status: 422,
      });
    return JSON.parse(m[0]);
  }
}

function dedupeInPlace(list: ResolvedSubject[]) {
  const seen = new Set<string>();
  for (let i = list.length - 1; i >= 0; i--) {
    const k = normalize(list[i].name);
    if (!k || seen.has(k)) list.splice(i, 1);
    else seen.add(k);
  }
}

// ---------- Validation & assignment plan ----------
/** Normalise a class label for fuzzy matching: lowercase, letters+digits only. */
function normalizeClass(label: string): string {
  return label.toLowerCase().replace(/[^a-z0-9]/g, "");
}

/** Build an assignment plan WITHOUT manual arm selection: the AI-extracted
 *  class labels (from the prompt or the image) are fuzzy-matched against the
 *  school's actual class/arm records. A label like "SS1 Science" matches the
 *  class "SS 1" with an arm labelled "Science"; "JSS1A" matches class
 *  "JSS 1" arm "A". Subjects with no resolvable arms come back with an
 *  empty armIds list and are reported in unmatchedClassLabels. */
export async function buildAssignmentPlanFromLabels(
  schoolId: string,
  subjects: ResolvedSubject[],
  classLabels: string[],
): Promise<PlanResult & { unmatchedClassLabels: string[] }> {
  const [existingSubjects, classes, arms] = await Promise.all([
    prisma.subject.findMany({
      where: { schoolId },
      select: { id: true, name: true },
    }),
    prisma.class.findMany({
      where: { schoolId },
      select: { id: true, name: true },
    }),
    prisma.arm.findMany({
      where: { schoolId },
      select: { id: true, letter: true, alias: true, classId: true },
    }),
  ]);
  const byNorm = new Map(existingSubjects.map((s) => [normalize(s.name), s]));

  // Resolve every AI-extracted label to concrete arm ids
  const resolvedArmIds = new Set<string>();
  const unmatched = new Set<string>();
  for (const label of classLabels) {
    const nl = normalizeClass(label);
    if (!nl) continue;
    // Try full-label match on class name, then arm alias/letter, then
    // containment ("jss1science" contains "jss1" and "science").
    const classHit =
      classes.find((c) => normalizeClass(c.name) === nl) ??
      classes.find((c) => nl.includes(normalizeClass(c.name)) && normalizeClass(c.name).length >= 2);
    if (classHit) {
      const classArms = arms.filter((a) => a.classId === classHit.id);
      // Arm specified inside the label? ("ss1science" -> arm "Science")
      const classNameNorm = normalizeClass(classHit.name);
      const armPart = nl.replace(classNameNorm, "");
      const armHit = classArms.find(
        (a) =>
          normalizeClass(a.alias || "") === armPart ||
          normalizeClass(a.letter || "") === armPart ||
          (armPart && normalizeClass(a.alias || "").includes(armPart) && armPart.length >= 3),
      );
      if (armHit) {
        resolvedArmIds.add(armHit.id);
      } else if (armPart && classArms.length > 0) {
        // Label names an arm that doesn't exist — flag it.
        unmatched.add(label);
      } else {
        // Whole class requested — all its arms.
        classArms.forEach((a) => resolvedArmIds.add(a.id));
      }
      continue;
    }
    // Label might be just an arm alias (e.g. "Science") — match across classes?
    // No: too ambiguous. Report it.
    unmatched.add(label);
  }
  const armIdList = [...resolvedArmIds];

  const items: AssignmentPlanItem[] = subjects.map((s) => {
    const hit = byNorm.get(normalize(s.name));
    return {
      subjectName: s.name,
      matchedSubjectId: hit?.id ?? null,
      willCreate: !hit,
      armIds: armIdList,
    };
  });
  return { items, model: OPENROUTER_MODEL, unmatchedClassLabels: [...unmatched] };
}

// ---------- Execute (idempotent) ----------
export interface ExecuteReport {
  assigned: number; // SubjectArm links created
  alreadyAssigned: number; // link already existed — skipped
  created: number; // new Subject rows registered
  details: {
    subject: string;
    armLabels: string[];
    status: "ASSIGNED" | "ALREADY_ASSIGNED" | "CREATED_AND_ASSIGNED";
  }[];
}

export async function executeAssignment(
  schoolId: string,
  items: AssignmentPlanItem[],
  admin: { id: string; name: string },
): Promise<ExecuteReport> {
  let assigned = 0;
  let alreadyAssigned = 0;
  let created = 0;
  const details: ExecuteReport["details"] = [];

  // armId -> label for reporting
  const arms = await prisma.arm.findMany({
    where: {
      schoolId,
      id: { in: [...new Set(items.flatMap((i) => i.armIds))] },
    },
    select: { id: true, letter: true, alias: true },
  });
  const armLabel = new Map(arms.map((a) => [a.id, a.alias || a.letter]));

  for (const item of items) {
    if (item.armIds.length === 0) continue;

    // Resolve / optionally create the Subject row
    let subjectId = item.matchedSubjectId;
    if (!subjectId) {
      const createdSubject = await prisma.subject.create({
        data: { name: item.subjectName, schoolId },
      });
      subjectId = createdSubject.id;
      created++;
    }

    const statuses: ("ASSIGNED" | "ALREADY_ASSIGNED")[] = [];
    for (const armId of item.armIds) {
      // Idempotent — reuse armService's semantics: skip if already linked
      const existing = await prisma.subjectArm.findFirst({
        where: { schoolId, armId, subjectId },
      });
      if (existing) {
        alreadyAssigned++;
        statuses.push("ALREADY_ASSIGNED");
        continue;
      }
      await runWithTenant(schoolId, async () => {
        await prisma.subjectArm.create({
          data: { armId, subjectId, schoolId },
        });
      });
      // Enroll the arm's students into the subject (same sync the school UI uses)
      await runWithTenant(schoolId, async () => {
        await syncStudentSubjects(schoolId, armId, subjectId);
      });
      assigned++;
      statuses.push("ASSIGNED");
    }

    details.push({
      subject: item.subjectName,
      armLabels: item.armIds.map((id) => armLabel.get(id) || id),
      status:
        created && !item.matchedSubjectId && statuses.includes("ASSIGNED")
          ? "CREATED_AND_ASSIGNED"
          : statuses.every((s) => s === "ALREADY_ASSIGNED")
            ? "ALREADY_ASSIGNED"
            : "ASSIGNED",
    });
  }

  await import("./platformAuditService").then(({ logPlatformActivity }) =>
    logPlatformActivity({
      actorId: admin.id,
      actorName: admin.name,
      action: "AI_SUBJECT_ASSIGNMENT",
      targetType: "School",
      targetId: schoolId,
      description: `AI subject assignment: ${assigned} assigned, ${alreadyAssigned} already assigned, ${created} subjects created`,
      metadata: { details },
    }),
  );

  return { assigned, alreadyAssigned, created, details };
}

/** Minimal student-subject sync for the arm (mirrors syncService's enrolment
 *  behaviour so newly assigned subjects appear in students' subject lists). */
async function syncStudentSubjects(
  schoolId: string,
  armId: string,
  subjectId: string,
) {
  const students = await prisma.student.findMany({
    where: { armId, isActive: true },
    select: { id: true },
  });
  const existing = await prisma.studentSubject.findMany({
    where: { schoolId, subjectId },
    select: { studentId: true },
  });
  const have = new Set(existing.map((e) => e.studentId));
  const toCreate = students.filter((s) => !have.has(s.id));
  if (toCreate.length) {
    await prisma.studentSubject.createMany({
      data: toCreate.map((s) => ({
        studentId: s.id,
        subjectId,
        schoolId,
      })),
    });
  }
}

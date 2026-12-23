"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.TERM_VALUES = void 0;
exports.defaultComponents = defaultComponents;
exports.extractScoresheet = extractScoresheet;
exports.matchRows = matchRows;
exports.recalcTotal = recalcTotal;
exports.validateRows = validateRows;
exports.publishScores = publishScores;
exports.makeImportRef = makeImportRef;
// ============================================================
// AI Scoresheet Importer service — Super Admin console
// Extracts student scores from an uploaded scoresheet using the
// existing OpenRouter vision infrastructure, matches extracted rows
// to the school's registered students, validates scores against the
// school's AssessmentFormat and publishes into the EXISTING Result
// collection via resultService.bulkUpsert (no separate result store).
// ============================================================
const prisma_1 = require("../config/prisma");
const tenantContext_1 = require("../utils/tenantContext");
const openRouterService_1 = require("./openRouterService");
const pdfUtils_1 = require("./pdfUtils");
const aiUsageService_1 = require("./aiUsageService");
const resultService_1 = require("./resultService");
const TERM_VALUES = ["First Term", "Second Term", "Third Term"];
exports.TERM_VALUES = TERM_VALUES;
const PROMPT = `You are an expert OCR assistant reading a teacher's SCORESHEET (a marks-entry sheet for ONE subject, possibly handwritten).
Read EVERY student row of the marks table.

Rules:
- Recognize handwriting carefully; do NOT invent students that are not on the sheet.
- Identify each assessment column (e.g. "1st CA", "CA1", "Test 2", "Assignment", "Exam", "Exam Score", "Total") and its maximum mark from the sheet header.
- Map columns into these canonical component keys where they exist: ca1, ca2, ca3, exam. Any CA-style column that does not map cleanly to ca1/ca2/ca3 still maps to ca1/ca2/ca3 in left-to-right order. Exam-style columns map to exam. There is also a virtual "total" column when the sheet shows one.
- If a cell is blank/unreadable, set that score to null AND add the component key to "unreadable".
- transcribe names exactly as written; admissionNumber null if the sheet has no such column.
- Give each row a source-row reference "rowRef" (e.g. "row 1", "row 2"...) in table order.
- confidence: "high" clear print/writing, "medium" slightly unclear, "low" when guessing.

Respond with ONLY valid JSON (no markdown, no commentary) exactly matching:
{"components":[{"key":"ca1","label":"1st CA","maxMark":20}],
 "students":[{"rowRef":"row 1","name":"","admissionNumber":null,
   "scores":{"ca1":12,"ca2":null,"exam":45},"total":57,
   "confidence":"high","unreadable":["ca2"]}]}`;
function clampScore(v, maxMark) {
    if (v === null || v === undefined || v === "")
        return null;
    const n = Number(v);
    if (!Number.isFinite(n))
        return null;
    return Math.max(0, Math.min(maxMark, Math.round(n)));
}
function normalizeName(name) {
    return name.toLowerCase().replace(/[^a-z]/g, "");
}
/** Carefully controlled fuzzy name match — ≥85% of the shorter name's letters
 *  must appear in order in the other name (subsequence match). */
function fuzzyNameMatch(a, b) {
    const x = normalizeName(a);
    const y = normalizeName(b);
    if (!x || !y || Math.abs(x.length - y.length) > 4)
        return false;
    const [short, long] = x.length <= y.length ? [x, y] : [y, x];
    let i = 0;
    for (const ch of long)
        if (ch === short[i])
            i++;
    return i / short.length >= 0.85;
}
// ---------- Default components from the school's AssessmentFormat ----------
async function defaultComponents(schoolId) {
    const format = await prisma_1.prisma.assessmentFormat.findFirst({
        where: { schoolId },
        orderBy: { createdAt: "asc" },
    });
    const caMax = format?.ca ?? 40;
    const examMax = format?.exam ?? 60;
    const perCa = Math.ceil(caMax / 3);
    return [
        { key: "ca1", label: "1st CA", maxMark: perCa },
        { key: "ca2", label: "2nd CA", maxMark: perCa },
        { key: "ca3", label: "3rd CA", maxMark: caMax - perCa * 2 },
        { key: "exam", label: "Exam", maxMark: examMax },
    ];
}
// ---------- AI extraction ----------
async function extractScoresheet(schoolId, buffer, mimeType, componentsHint) {
    const pages = await (0, pdfUtils_1.documentToPageImages)(buffer, mimeType);
    const hint = componentsHint
        .map((c) => `${c.key}(${c.label}, max ${c.maxMark})`)
        .join(", ");
    const prompt = `${PROMPT}\n\nCONTEXT — this school's configured assessment components are: ${hint}. Prefer mapping sheet columns onto THESE keys and use THEIR maximum marks when the sheet header is ambiguous.`;
    const content = [
        { type: "text", text: prompt },
        ...pages.map((p) => ({
            type: "image_url",
            image_url: { url: `data:${p.mimeType};base64,${p.base64}` },
        })),
    ];
    const { text, model, usage } = await (0, openRouterService_1.callOpenRouter)([{ role: "user", content }], { temperature: 0 });
    if (!text)
        throw Object.assign(new Error("AI returned no readable content."), { status: 422 });
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        const match = text.match(/\{[\s\S]*\}/);
        if (!match)
            throw Object.assign(new Error("AI response was not valid JSON."), { status: 422 });
        parsed = JSON.parse(match[0]);
    }
    // Merge AI-detected components with the school's configured defaults —
    // never lose a configured column, never trust a bogus maxMark.
    const byKey = new Map();
    for (const c of componentsHint)
        byKey.set(c.key, { ...c });
    for (const c of parsed?.components ?? []) {
        if (!c?.key)
            continue;
        const key = String(c.key).toLowerCase().includes("exam")
            ? "exam"
            : ["ca1", "ca2", "ca3"].includes(String(c.key).toLowerCase())
                ? String(c.key).toLowerCase()
                : null;
        if (!key)
            continue;
        const fallback = byKey.get(key);
        byKey.set(key, {
            key,
            label: String(c.label || fallback.label),
            maxMark: Number.isFinite(Number(c.maxMark)) && Number(c.maxMark) > 0
                ? Math.min(100, Math.round(Number(c.maxMark)))
                : fallback.maxMark,
        });
    }
    const components = [...byKey.values()];
    const maxBy = new Map(components.map((c) => [c.key, c.maxMark]));
    const rows = (Array.isArray(parsed?.students) ? parsed.students : [])
        .filter((s) => s && typeof s.name === "string" && s.name.trim())
        .map((s, i) => {
        const scores = {};
        for (const c of components) {
            scores[c.key] = clampScore(s.scores?.[c.key], maxBy.get(c.key) ?? 100);
        }
        const unreadable = Array.isArray(s.unreadable)
            ? s.unreadable.filter((u) => typeof u === "string")
            : [];
        for (const c of components) {
            if (scores[c.key] === null && !unreadable.includes(c.key) && s.scores?.[c.key] !== 0) {
                unreadable.push(c.key);
            }
        }
        const conf = ["high", "medium", "low"].includes(s.confidence) ? s.confidence : "medium";
        return {
            rowRef: typeof s.rowRef === "string" && s.rowRef ? s.rowRef : `row ${i + 1}`,
            extractedName: String(s.name).trim(),
            extractedAdmissionNo: s.admissionNumber ? String(s.admissionNumber).trim() : null,
            scores,
            extractedTotal: clampScore(s.total, 100),
            confidence: conf,
            unreadable,
        };
    });
    // AI usage audit (billed to the school's wallet stats, platform-triggered)
    await (0, aiUsageService_1.logAiUsage)({
        schoolId,
        userId: null,
        operation: "SCORESHEET_IMPORT_EXTRACT",
        provider: "openrouter",
        model: model || openRouterService_1.OPENROUTER_MODEL,
        status: "SUCCESS",
        inputTokens: usage?.prompt_tokens,
        outputTokens: usage?.completion_tokens,
        costUsd: usage?.cost,
        tokensCharged: Math.max(1, rows.length),
        processingMs: 0,
    }).catch(() => { });
    return { components, rows };
}
// ---------- Student matching ----------
async function matchRows(schoolId, armId, rows) {
    const students = await prisma_1.prisma.student.findMany({
        where: { schoolId, armId, isActive: true },
        select: { id: true, name: true, admissionNumber: true },
    });
    const byAdmission = new Map();
    const byExactName = new Map();
    for (const s of students) {
        if (s.admissionNumber)
            byAdmission.set(s.admissionNumber.toLowerCase(), s);
        const key = normalizeName(s.name);
        // Duplicate registered names map to the FIRST registration; an ambiguous
        // exact-name match still needs admin confirmation when duplicates exist.
        if (!byExactName.has(key))
            byExactName.set(key, s);
    }
    const duplicateNameKeys = new Set(students
        .filter((s) => normalizeName(s.name))
        .map((s) => normalizeName(s.name))
        .filter((k, i, arr) => arr.indexOf(k) !== i));
    const compilerRows = rows.map((r) => {
        let studentId = null;
        let matchType = "UNMATCHED";
        let flags = [];
        // Priority 1 — admission number
        if (r.extractedAdmissionNo) {
            const hit = byAdmission.get(r.extractedAdmissionNo.toLowerCase());
            if (hit) {
                studentId = hit.id;
                matchType = "ADMISSION_NUMBER";
            }
        }
        // Priority 2 — exact name (ambiguous when several students share the name)
        if (!studentId) {
            const hit = byExactName.get(normalizeName(r.extractedName));
            if (hit) {
                studentId = hit.id;
                matchType = duplicateNameKeys.has(normalizeName(r.extractedName))
                    ? "PENDING_CONFIRM"
                    : "EXACT_NAME";
            }
        }
        // Priority 3 — controlled fuzzy match → NEVER auto-assign
        if (!studentId) {
            for (const s of students) {
                if (fuzzyNameMatch(r.extractedName, s.name)) {
                    studentId = s.id;
                    matchType = "PENDING_CONFIRM"; // requires administrator confirmation
                    break;
                }
            }
        }
        if (matchType === "UNMATCHED")
            flags.push("UNMATCHED");
        if (matchType === "PENDING_CONFIRM")
            flags.push("NEEDS_CONFIRMATION");
        if (r.confidence === "low")
            flags.push("LOW_CONFIDENCE");
        if (r.unreadable.length)
            flags.push("MISSING_VALUE");
        return {
            ...r,
            studentId,
            matchType,
            total: null,
            flags,
            edited: false,
        };
    });
    // Duplicate extracted rows matching the SAME student
    const seen = new Map();
    for (const row of compilerRows) {
        if (!row.studentId)
            continue;
        const n = (seen.get(row.studentId) || 0) + 1;
        seen.set(row.studentId, n);
        if (n > 1)
            row.flags.push("DUPLICATE_STUDENT");
    }
    return compilerRows;
}
// ---------- Validation ----------
function recalcTotal(row, components) {
    let total = 0;
    let hasAny = false;
    for (const c of components) {
        const v = row.scores[c.key];
        if (v !== null && v !== undefined) {
            total += v;
            hasAny = true;
        }
    }
    row.total = hasAny ? total : null;
}
function validateRows(rows, components, registeredStudentIds) {
    const maxBy = new Map(components.map((c) => [c.key, c.maxMark]));
    const registered = new Set(registeredStudentIds);
    let invalidScores = 0;
    let requiringReview = 0;
    const seen = new Map();
    for (const row of rows) {
        row.flags = row.flags.filter((f) => f !== "OVER_MAX" && f !== "MISSING_VALUE" && f !== "DUPLICATE_STUDENT" && f !== "UNMATCHED");
        if (row.matchType === "UNMATCHED")
            row.flags.push("UNMATCHED");
        if (row.matchType === "PENDING_CONFIRM")
            row.flags.push("NEEDS_CONFIRMATION");
        if (!row.studentId || !registered.has(row.studentId)) {
            if (!row.flags.includes("UNMATCHED"))
                row.flags.push("UNMATCHED");
        }
        if (row.studentId) {
            const n = (seen.get(row.studentId) || 0) + 1;
            seen.set(row.studentId, n);
            if (n > 1)
                row.flags.push("DUPLICATE_STUDENT");
        }
        for (const c of components) {
            const v = row.scores[c.key];
            if (v === null || v === undefined) {
                if (!row.flags.includes("MISSING_VALUE"))
                    row.flags.push("MISSING_VALUE");
            }
            else if (v > (maxBy.get(c.key) ?? 100) || v < 0) {
                if (!row.flags.includes("OVER_MAX"))
                    row.flags.push("OVER_MAX");
                invalidScores++;
            }
        }
        if (row.flags.some((f) => ["OVER_MAX", "MISSING_VALUE", "LOW_CONFIDENCE", "UNMATCHED", "NEEDS_CONFIRMATION", "DUPLICATE_STUDENT"].includes(f))) {
            requiringReview++;
        }
        recalcTotal(row, components);
    }
    return { invalidScores, requiringReview };
}
// ---------- Publish into the EXISTING Result records ----------
async function publishScores(jobId, rows, ctx) {
    const classIdRow = await prisma_1.prisma.arm.findUnique({
        where: { id: ctx.armId },
        select: { classId: true },
    });
    const classId = classIdRow?.classId ?? null;
    // Existing scores for conflict detection
    const existing = await (0, tenantContext_1.runWithTenant)(ctx.schoolId, () => resultService_1.resultService.getByArmSubjectTerm(ctx.armId, ctx.subjectId, ctx.term, ctx.academicYearId));
    const existingByStudent = new Map(existing.map((e) => [e.studentId, e]));
    const valid = [];
    let recordsSkipped = 0;
    let conflicts = 0;
    for (const row of rows) {
        if (!row.studentId) {
            recordsSkipped++;
            continue;
        }
        if (row.flags.includes("DUPLICATE_STUDENT")) {
            recordsSkipped++;
            continue;
        }
        if (row.flags.includes("OVER_MAX") || row.flags.includes("NEEDS_CONFIRMATION")) {
            recordsSkipped++; // unresolved rows never publish silently
            continue;
        }
        const prior = existingByStudent.get(row.studentId);
        if (prior && !ctx.confirmedOverwrite) {
            conflicts++;
            recordsSkipped++;
            continue;
        }
        const ca1 = row.scores.ca1 ?? 0;
        const ca2 = row.scores.ca2 ?? 0;
        const ca3 = row.scores.ca3 ?? 0;
        const exam = row.scores.exam ?? 0;
        valid.push({
            studentId: row.studentId,
            subjectId: ctx.subjectId,
            armId: ctx.armId,
            term: ctx.term,
            ca1,
            ca2,
            ca3,
            ca: ca1 + ca2 + ca3,
            exam,
            total: ca1 + ca2 + ca3 + exam,
            academicYearId: ctx.academicYearId,
        });
    }
    if (valid.length) {
        // EXACT same backend service the normal school result compiler uses.
        await (0, tenantContext_1.runWithTenant)(ctx.schoolId, () => resultService_1.resultService.bulkUpsert(valid));
    }
    await prisma_1.prisma.scoresheetImportJob.update({
        where: { id: jobId },
        data: {
            status: "COMPLETED",
            scoresSaved: valid.length,
            recordsSkipped,
            conflicts,
        },
    });
    return { scoresSaved: valid.length, recordsSkipped, conflicts };
}
// ---------- Import reference ----------
function makeImportRef() {
    return `IMP-${Date.now().toString(36).toUpperCase().slice(-6)}-${Math.random()
        .toString(36)
        .slice(2, 6)
        .toUpperCase()}`;
}

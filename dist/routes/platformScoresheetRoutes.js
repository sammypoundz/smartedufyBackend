"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
// ============================================================
// SUPER ADMIN — AI SCORESHEET IMPORTER API (mounted at
// /api/platform/scoresheet-imports). Platform-realm auth; every
// endpoint requires SUPER_ADMIN (or explicitly listed roles).
// Uploaded scoresheets are extracted with the shared AI vision
// infrastructure, matched against the school's registered students
// and published into the EXISTING Result records through the SAME
// resultService.bulkUpsert used by the school result compiler.
// ============================================================
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const zod_1 = require("zod");
const prisma_1 = require("../config/prisma");
const platformAuth_1 = require("../middleware/platformAuth");
const platformAuditService_1 = require("../services/platformAuditService");
const scoresheetImportService_1 = require("../services/scoresheetImportService");
const router = (0, express_1.Router)();
const asyncRoute = (fn) => (req, res) => {
    fn(req, res).catch((e) => {
        console.error("scoresheet import route error:", e.message);
        res
            .status(e.status || 500)
            .json({ error: e.message || "Internal server error" });
    });
};
const auth = [platformAuth_1.platformAuth, (0, platformAuth_1.requirePlatformRole)("SUPER_ADMIN")];
// ---------- File storage (original document preserved) ----------
const UPLOAD_DIR = path_1.default.join(__dirname, "../../uploads/scoresheets");
fs_1.default.mkdirSync(UPLOAD_DIR, { recursive: true });
const ALLOWED = ["image/jpeg", "image/png", "application/pdf"];
const upload = (0, multer_1.default)({
    storage: multer_1.default.diskStorage({
        destination: UPLOAD_DIR,
        filename: (_req, file, cb) => {
            const ext = path_1.default.extname(file.originalname).toLowerCase() || ".bin";
            cb(null, `ss-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`);
        },
    }),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if (ALLOWED.includes(file.mimetype))
            cb(null, true);
        else
            cb(new Error("Unsupported file type. Upload a PDF, JPG, JPEG or PNG scoresheet."));
    },
});
// ---------- Context endpoint: everything the config screen needs ----------
// GET /context/:schoolId  → classes(+arms), academic years(+terms),
// assessment format, and per-arm subjects/students used later by the compiler.
router.get("/context/:schoolId", ...auth, asyncRoute(async (req, res) => {
    const schoolId = String(req.params.schoolId);
    const school = await prisma_1.prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true, name: true },
    });
    if (!school)
        return res.status(404).json({ error: "School not found" });
    const [classes, arms, years, terms, formats, subjectArms] = await Promise.all([
        prisma_1.prisma.class.findMany({
            where: { schoolId },
            select: { id: true, name: true },
            orderBy: { name: "asc" },
        }),
        prisma_1.prisma.arm.findMany({
            where: { schoolId },
            select: { id: true, letter: true, alias: true, classId: true },
        }),
        prisma_1.prisma.academicYear.findMany({
            where: { schoolId },
            orderBy: { createdAt: "desc" },
        }),
        prisma_1.prisma.term.findMany({
            where: { schoolId },
            orderBy: { order: "asc" },
        }),
        prisma_1.prisma.assessmentFormat.findMany({
            where: { schoolId },
            orderBy: { createdAt: "asc" },
        }),
        prisma_1.prisma.subjectArm.findMany({
            where: { schoolId },
            select: {
                armId: true,
                subject: { select: { id: true, name: true } },
            },
        }),
    ]);
    res.json({
        school,
        classes,
        arms: arms.map((a) => ({
            id: a.id,
            label: a.alias || a.letter,
            classId: a.classId,
        })),
        academicYears: years.map((y) => ({
            id: y.id,
            name: y.name,
            isActive: y.isActive,
            terms: terms
                .filter((t) => t.academicYearId === y.id)
                .map((t) => ({ id: t.id, name: t.name })),
        })),
        assessmentFormats: formats.map((f) => ({
            name: f.name,
            ca: f.ca,
            exam: f.exam,
        })),
        subjectsByArm: subjectArms.reduce((acc, sa) => {
            var _a;
            (acc[_a = sa.armId] || (acc[_a] = [])).push(sa.subject);
            return acc;
        }, {}),
    });
}));
// ---------- Students + existing results for the compiler workspace ----------
router.get("/arm-context", ...auth, asyncRoute(async (req, res) => {
    const armId = String(req.query.armId || "");
    const subjectId = String(req.query.subjectId || "");
    const term = String(req.query.term || "");
    const academicYearId = String(req.query.academicYearId || "");
    if (!armId)
        return res.status(400).json({ error: "armId is required" });
    const students = await prisma_1.prisma.student.findMany({
        where: { armId, isActive: true },
        select: { id: true, name: true, admissionNumber: true },
        orderBy: { name: "asc" },
    });
    let existingResults = [];
    if (subjectId && term) {
        existingResults = await prisma_1.prisma.result.findMany({
            where: {
                armId,
                subjectId,
                term,
                ...(academicYearId ? { academicYearId } : {}),
            },
            select: {
                studentId: true,
                ca1: true,
                ca2: true,
                ca3: true,
                exam: true,
                total: true,
                grade: true,
            },
        });
    }
    res.json({ students, existingResults });
}));
// ---------- Step 1-4: upload → store original → AI extract → match ----------
router.post("/", ...auth, upload.single("file"), asyncRoute(async (req, res) => {
    const schema = zod_1.z.object({
        schoolId: zod_1.z.string().min(1),
        classId: zod_1.z.string().min(1),
        armId: zod_1.z.string().min(1),
        subjectId: zod_1.z.string().min(1),
        academicYearId: zod_1.z.string().min(1),
        term: zod_1.z.string().min(1),
    });
    const ctx = schema.parse(req.body);
    const file = req.file;
    if (!file)
        return res
            .status(400)
            .json({ error: 'No file uploaded. Attach the scoresheet as "file".' });
    const school = await prisma_1.prisma.school.findUnique({
        where: { id: ctx.schoolId },
        select: { id: true, name: true },
    });
    if (!school)
        return res.status(404).json({ error: "School not found" });
    const components = await (0, scoresheetImportService_1.defaultComponents)(ctx.schoolId);
    const { components: finalComponents, rows } = await (0, scoresheetImportService_1.extractScoresheet)(ctx.schoolId, fs_1.default.readFileSync(file.path), file.mimetype, components);
    const matched = await (0, scoresheetImportService_1.matchRows)(ctx.schoolId, ctx.armId, rows);
    const registeredIds = (await prisma_1.prisma.student.findMany({
        where: { armId: ctx.armId, isActive: true },
        select: { id: true },
    })).map((s) => s.id);
    (0, scoresheetImportService_1.validateRows)(matched, finalComponents, registeredIds);
    const confScore = { high: 1, medium: 0.6, low: 0.3 };
    const avgConfidence = matched.length
        ? matched.reduce((a, r) => a + confScore[r.confidence], 0) /
            matched.length
        : 0;
    const job = await prisma_1.prisma.scoresheetImportJob.create({
        data: {
            schoolId: ctx.schoolId,
            classId: ctx.classId,
            armId: ctx.armId,
            subjectId: ctx.subjectId,
            academicYearId: ctx.academicYearId,
            term: ctx.term,
            originalFileUrl: `/uploads/scoresheets/${file.filename}`,
            originalFileName: file.originalname,
            originalFileType: file.mimetype,
            status: "REVIEW",
            importRef: (0, scoresheetImportService_1.makeImportRef)(),
            aiModel: "openrouter",
            aiConfidenceAvg: avgConfidence,
            extractionJson: JSON.stringify({
                components: finalComponents,
                rows: matched,
            }),
            registeredStudents: registeredIds.length,
            matchedStudents: matched.filter((r) => r.studentId && r.matchType !== "PENDING_CONFIRM").length,
            unmatchedStudents: matched.filter((r) => !r.studentId).length,
            requiringReview: matched.filter((r) => r.flags.length).length,
            invalidScores: matched.filter((r) => r.flags.includes("OVER_MAX"))
                .length,
            importedBy: req.platformUser.id,
            importedByName: req.platformUser.name,
        },
    });
    await (0, platformAuditService_1.logPlatformActivity)({
        actorId: req.platformUser.id,
        actorName: req.platformUser.name,
        actorRole: req.platformUser.role,
        action: "SCORESHEET_IMPORT_UPLOAD",
        targetType: "ScoresheetImportJob",
        targetId: job.id,
        description: `Imported scoresheet ${file.originalname} for ${school.name} — ${matched.length} rows extracted`,
        ipAddress: req.ip,
    });
    res.status(201).json({ jobId: job.id, importRef: job.importRef });
}));
// ---------- Read one job (workspace hydrate / reopen draft) ----------
router.get("/:id", ...auth, asyncRoute(async (req, res) => {
    const job = await prisma_1.prisma.scoresheetImportJob.findUnique({
        where: { id: String(req.params.id) },
    });
    if (!job)
        return res.status(404).json({ error: "Import job not found" });
    const extraction = job.extractionJson
        ? JSON.parse(job.extractionJson)
        : null;
    res.json({ ...job, extraction });
}));
// ---------- Update edited rows (draft autosave / resume) ----------
router.patch("/:id", ...auth, asyncRoute(async (req, res) => {
    const schema = zod_1.z.object({
        rows: zod_1.z.array(zod_1.z.object({
            rowRef: zod_1.z.string(),
            studentId: zod_1.z.string().nullable(),
            matchType: zod_1.z.string(),
            scores: zod_1.z.record(zod_1.z.string(), zod_1.z.number().nullable()),
            confidence: zod_1.z.enum(["high", "medium", "low"]),
            flags: zod_1.z.array(zod_1.z.string()),
            edited: zod_1.z.boolean(),
            extractedName: zod_1.z.string().optional(),
            extractedAdmissionNo: zod_1.z.string().nullable().optional(),
            rowText: zod_1.z.string().optional(),
        })),
        status: zod_1.z.enum(["DRAFT", "REVIEW", "COMPLETED"]).optional(),
    });
    const data = schema.parse(req.body);
    const job = await prisma_1.prisma.scoresheetImportJob.findUnique({
        where: { id: String(req.params.id) },
    });
    if (!job)
        return res.status(404).json({ error: "Import job not found" });
    const extraction = job.extractionJson
        ? JSON.parse(job.extractionJson)
        : { components: [], rows: [] };
    extraction.rows = data.rows;
    const components = extraction.components || [];
    // Recompute totals + validation snapshot before persisting
    const registeredIds = (await prisma_1.prisma.student.findMany({
        where: { armId: job.armId, isActive: true },
        select: { id: true },
    })).map((s) => s.id);
    const rows = data.rows.map((r) => ({ ...r, total: null }));
    for (const row of rows)
        (0, scoresheetImportService_1.recalcTotal)(row, components);
    const { invalidScores, requiringReview } = (0, scoresheetImportService_1.validateRows)(rows, components, registeredIds);
    const updated = await prisma_1.prisma.scoresheetImportJob.update({
        where: { id: job.id },
        data: {
            extractionJson: JSON.stringify(extraction),
            ...(data.status ? { status: data.status } : {}),
            matchedStudents: rows.filter((r) => r.studentId && r.matchType !== "PENDING_CONFIRM").length,
            unmatchedStudents: rows.filter((r) => !r.studentId).length,
            requiringReview,
            invalidScores,
            modifiedRecords: rows.filter((r) => r.edited).length,
        },
    });
    res.json({
        id: updated.id,
        status: updated.status,
        requiringReview,
        invalidScores,
    });
}));
// ---------- Step 6: SAVE TO SCHOOL (publish into Result records) ----------
router.post("/:id/publish", ...auth, asyncRoute(async (req, res) => {
    const schema = zod_1.z.object({ confirmedOverwrite: zod_1.z.boolean() });
    const { confirmedOverwrite } = schema.parse(req.body);
    const job = await prisma_1.prisma.scoresheetImportJob.findUnique({
        where: { id: String(req.params.id) },
    });
    if (!job)
        return res.status(404).json({ error: "Import job not found" });
    if (!job.extractionJson)
        return res.status(400).json({ error: "Nothing to publish" });
    const extraction = JSON.parse(job.extractionJson);
    const result = await (0, scoresheetImportService_1.publishScores)(job.id, extraction.rows, {
        schoolId: job.schoolId,
        armId: job.armId,
        subjectId: job.subjectId,
        term: job.term,
        academicYearId: job.academicYearId,
        confirmedOverwrite,
    });
    await (0, platformAuditService_1.logPlatformActivity)({
        actorId: req.platformUser.id,
        actorName: req.platformUser.name,
        actorRole: req.platformUser.role,
        action: "SCORESHEET_IMPORT_PUBLISH",
        targetType: "ScoresheetImportJob",
        targetId: job.id,
        description: `Published ${result.scoresSaved} scores to ${job.schoolId} (${job.term}) — ${result.conflicts} conflicts, ${result.recordsSkipped} skipped`,
        metadata: result,
        ipAddress: req.ip,
    });
    res.json(result);
}));
// ---------- Import history ----------
router.get("/", ...auth, asyncRoute(async (_req, res) => {
    const jobs = await prisma_1.prisma.scoresheetImportJob.findMany({
        orderBy: { createdAt: "desc" },
        take: 100,
    });
    const schoolIds = [...new Set(jobs.map((j) => j.schoolId))];
    const schools = schoolIds.length
        ? await prisma_1.prisma.school.findMany({
            where: { id: { in: schoolIds } },
            select: { id: true, name: true },
        })
        : [];
    const nameById = new Map(schools.map((s) => [s.id, s.name]));
    const classIds = [...new Set(jobs.map((j) => j.classId))];
    const classes = classIds.length
        ? await prisma_1.prisma.class.findMany({
            where: { id: { in: classIds } },
            select: { id: true, name: true },
        })
        : [];
    const classById = new Map(classes.map((c) => [c.id, c.name]));
    res.json(jobs.map((j) => ({
        id: j.id,
        importRef: j.importRef,
        schoolName: nameById.get(j.schoolId) || j.schoolId,
        className: classById.get(j.classId) || j.classId,
        term: j.term,
        status: j.status,
        originalFileName: j.originalFileName,
        administrator: j.importedByName,
        createdAt: j.createdAt,
        studentCount: j.registeredStudents,
    })));
}));
// ---------- Original uploaded document (workspace preview) ----------
router.get("/:id/original", ...auth, asyncRoute(async (req, res) => {
    const job = await prisma_1.prisma.scoresheetImportJob.findUnique({
        where: { id: String(req.params.id) },
        select: { originalFileUrl: true, originalFileType: true },
    });
    if (!job)
        return res.status(404).json({ error: "Import job not found" });
    res.json({ url: job.originalFileUrl, fileType: job.originalFileType });
}));
exports.default = router;

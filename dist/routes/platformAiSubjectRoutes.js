"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
// ============================================================
// SUPER ADMIN — AI SUBJECT REGISTRATION & CLASS ASSIGNMENT API
// (mounted at /api/platform/ai-subjects). Resolve subjects from an
// uploaded image or a free-text prompt, validate them against the
// school's records and assign to class arms. Idempotent: subjects
// that already exist are only assigned, never duplicated.
// ============================================================
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const prisma_1 = require("../config/prisma");
const platformAuth_1 = require("../middleware/platformAuth");
const aiSubjectAssignmentService_1 = require("../services/aiSubjectAssignmentService");
const router = (0, express_1.Router)();
const asyncRoute = (fn) => (req, res) => {
    fn(req, res).catch((e) => {
        console.error("ai-subjects route error:", e.message);
        res
            .status(e.status || 500)
            .json({ error: e.message || "Internal server error" });
    });
};
const auth = [platformAuth_1.platformAuth, (0, platformAuth_1.requirePlatformRole)("SUPER_ADMIN")];
const upload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
    limits: { fileSize: 15 * 1024 * 1024 },
    fileFilter: (_req, file, cb) => {
        if ([
            "image/jpeg",
            "image/png",
            "image/webp",
            "image/heic",
            "image/heif",
            "application/pdf",
        ].includes(file.mimetype))
            cb(null, true);
        else
            cb(new Error("Unsupported file. Upload JPG, PNG, WEBP, HEIC or PDF."));
    },
});
// ---------- Step 1: resolve subjects + target classes from image OR prompt ----------
// POST /resolve  (multipart: schoolId, file?, prompt?)
// Only schoolId is required — classes/arms are derived from the input itself.
router.post("/resolve", ...auth, upload.single("file"), asyncRoute(async (req, res) => {
    const schema = zod_1.z.object({
        schoolId: zod_1.z.string().min(1),
        prompt: zod_1.z.string().optional(),
    });
    const { schoolId, prompt } = schema.parse(req.body);
    const file = req.file;
    const school = await prisma_1.prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true },
    });
    if (!school)
        return res.status(404).json({ error: "School not found" });
    // Fuzzy-match class labels ("JSS1A", "Ss2 Science", "Primary 5") against
    // the school's class/arm records — done in the service below.
    let subjects = [];
    let classLabels = [];
    let interpretation = "";
    let classEvidence = [];
    if (file) {
        const img = await (0, aiSubjectAssignmentService_1.resolveSubjectsFromImage)(schoolId, file.buffer, file.mimetype);
        subjects = img.subjects;
        classLabels = img.classLabels ?? [];
        interpretation = img.interpretation ?? "";
        classEvidence = img.classEvidence ?? [];
    }
    if (prompt && prompt.trim()) {
        const p = await (0, aiSubjectAssignmentService_1.resolveSubjectsFromPrompt)(prompt.trim());
        subjects = [...subjects, ...p.subjects];
        classLabels = [...classLabels, ...p.classLabels];
        if (!interpretation && p.interpretation)
            interpretation = p.interpretation;
    }
    if (subjects.length === 0) {
        return res
            .status(422)
            .json({ error: "No subjects could be resolved from the input." });
    }
    const plan = await (0, aiSubjectAssignmentService_1.buildAssignmentPlanFromLabels)(schoolId, subjects, classLabels);
    res.json({ ...plan, interpretation, classEvidence });
}));
// ---------- Step 2: confirm & execute the plan ----------
router.post("/execute", ...auth, asyncRoute(async (req, res) => {
    const schema = zod_1.z.object({
        schoolId: zod_1.z.string().min(1),
        items: zod_1.z.array(zod_1.z.object({
            subjectName: zod_1.z.string().min(1),
            matchedSubjectId: zod_1.z.string().nullable(),
            willCreate: zod_1.z.boolean(),
            armIds: zod_1.z.array(zod_1.z.string()).min(1),
        })),
    });
    const { schoolId, items } = schema.parse(req.body);
    const school = await prisma_1.prisma.school.findUnique({
        where: { id: schoolId },
        select: { id: true },
    });
    if (!school)
        return res.status(404).json({ error: "School not found" });
    const report = await (0, aiSubjectAssignmentService_1.executeAssignment)(schoolId, items, {
        id: req.platformUser.id,
        name: req.platformUser.name,
    });
    res.json(report);
}));
exports.default = router;

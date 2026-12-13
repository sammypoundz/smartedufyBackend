// ============================================================
// SUPER ADMIN — AI SUBJECT REGISTRATION & CLASS ASSIGNMENT API
// (mounted at /api/platform/ai-subjects). Resolve subjects from an
// uploaded image or a free-text prompt, validate them against the
// school's records and assign to class arms. Idempotent: subjects
// that already exist are only assigned, never duplicated.
// ============================================================
import { Router, Response } from "express";
import multer from "multer";
import { z } from "zod";
import { prisma } from "../config/prisma";
import {
  platformAuth,
  requirePlatformRole,
  PlatformAuthRequest,
} from "../middleware/platformAuth";
import {
  resolveSubjectsFromImage,
  resolveSubjectsFromPrompt,
  buildAssignmentPlanFromLabels,
  executeAssignment,
} from "../services/aiSubjectAssignmentService";

const router = Router();

const asyncRoute =
  (fn: (req: any, res: Response) => Promise<any>) =>
  (req: any, res: Response) => {
    fn(req, res).catch((e: any) => {
      console.error("ai-subjects route error:", e.message);
      res
        .status(e.status || 500)
        .json({ error: e.message || "Internal server error" });
    });
  };

const auth = [platformAuth, requirePlatformRole("SUPER_ADMIN")];

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (
      [
        "image/jpeg",
        "image/png",
        "image/webp",
        "image/heic",
        "image/heif",
        "application/pdf",
      ].includes(file.mimetype)
    )
      cb(null, true);
    else cb(new Error("Unsupported file. Upload JPG, PNG, WEBP, HEIC or PDF."));
  },
});

// ---------- Step 1: resolve subjects + target classes from image OR prompt ----------
// POST /resolve  (multipart: schoolId, file?, prompt?)
// Only schoolId is required — classes/arms are derived from the input itself.
router.post(
  "/resolve",
  ...auth,
  upload.single("file"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const schema = z.object({
      schoolId: z.string().min(1),
      prompt: z.string().optional(),
    });
    const { schoolId, prompt } = schema.parse(req.body);
    const file = (req as any).file;

    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true },
    });
    if (!school) return res.status(404).json({ error: "School not found" });

    // Fuzzy-match class labels ("JSS1A", "Ss2 Science", "Primary 5") against
    // the school's class/arm records — done in the service below.
    let subjects: { name: string; confidence: "high" | "medium" | "low" }[] = [];
    let classLabels: string[] = [];
    let interpretation = "";
    let classEvidence: string[] = [];
    if (file) {
      const img = await resolveSubjectsFromImage(schoolId, file.buffer, file.mimetype);
      subjects = img.subjects;
      classLabels = img.classLabels ?? [];
      interpretation = img.interpretation ?? "";
      classEvidence = img.classEvidence ?? [];
    }
    if (prompt && prompt.trim()) {
      const p = await resolveSubjectsFromPrompt(prompt.trim());
      subjects = [...subjects, ...p.subjects];
      classLabels = [...classLabels, ...p.classLabels];
      if (!interpretation && p.interpretation) interpretation = p.interpretation;
    }
    if (subjects.length === 0) {
      return res
        .status(422)
        .json({ error: "No subjects could be resolved from the input." });
    }

    const plan = await buildAssignmentPlanFromLabels(schoolId, subjects, classLabels);
    res.json({ ...plan, interpretation, classEvidence });
  }),
);

// ---------- Step 2: confirm & execute the plan ----------
router.post(
  "/execute",
  ...auth,
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const schema = z.object({
      schoolId: z.string().min(1),
      items: z.array(
        z.object({
          subjectName: z.string().min(1),
          matchedSubjectId: z.string().nullable(),
          willCreate: z.boolean(),
          armIds: z.array(z.string()).min(1),
        }),
      ),
    });
    const { schoolId, items } = schema.parse(req.body);

    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true },
    });
    if (!school) return res.status(404).json({ error: "School not found" });

    const report = await executeAssignment(schoolId, items, {
      id: req.platformUser!.id,
      name: req.platformUser!.name,
    });
    res.json(report);
  }),
);

export default router;

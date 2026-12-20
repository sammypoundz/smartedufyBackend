// MODULE 9 — Onboarding Center API endpoints (mounted at /api/platform/onboarding).
import { Router, Request, Response } from "express";
import multer from "multer";
import { z } from "zod";
import { prisma } from "../config/prisma";
import {
  platformAuth,
  requirePlatformRole,
  PlatformAuthRequest,
} from "../middleware/platformAuth";
import {
  parseSpreadsheet,
  extractFromImage,
  validateAgainstSchool,
  registerApprovedStudents,
  listMissingClasses,
  ensureClassesForBatch,
} from "../services/onboardingService";
import { logAiUsage } from "../services/aiUsageService";
import { logPlatformActivity } from "../services/platformAuditService";
import { gateTokens } from "../services/tokenGate";
import { tokenWalletService } from "../services/tokenWalletService";
import { getTokenPrice } from "../services/platformSettingsService";
import { OPENROUTER_MODEL } from "../services/openRouterService";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 20 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    const ok = [
      "image/jpeg",
      "image/png",
      "image/webp",
      "text/csv",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "application/pdf",
    ].includes(file.mimetype);
    if (ok) cb(null, true);
    else
      cb(new Error("Unsupported file type. Upload images, CSV, XLSX or PDF."));
  },
});

const asyncRoute =
  (fn: (req: any, res: Response) => Promise<any>) =>
  (req: any, res: Response) => {
    fn(req, res).catch((e: any) => {
      console.error("onboarding route error:", e.message);
      res
        .status(e.status || 500)
        .json({ error: e.message || "Internal server error" });
    });
  };

// Step 1+2+3+4: upload -> extract -> validate -> persist batch & records for review
router.post(
  "/",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  upload.single("file"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const started = Date.now();
    const schoolId = String(req.body.schoolId || "");
    if (!schoolId)
      return res.status(400).json({ error: "schoolId is required" });
    const school = await prisma.school.findUnique({ where: { id: schoolId } });
    if (!school) return res.status(404).json({ error: "School not found" });

    const file = (req as any).file;
    if (!file)
      return res
        .status(400)
        .json({ error: 'No file uploaded. Attach the document as "file".' });

    const isImage = ["image/jpeg", "image/png", "image/webp"].includes(
      file.mimetype,
    );
    const isSpreadsheet =
      file.mimetype === "text/csv" ||
      file.mimetype.includes("excel") ||
      file.mimetype.includes("spreadsheet");

    let extracted: any[] = [];
    let source = "AI";
    let aiCostNgn = 0;

    try {
      if (isSpreadsheet) {
        source = "SPREADSHEET";
        extracted = parseSpreadsheet(file.buffer);
        if (!extracted.length) {
          return res
            .status(422)
            .json({
              error:
                'Could not find a "Name" column in the spreadsheet. Ensure the first row is a header row with a Name column.',
            });
        }
      } else if (isImage) {
        // ---- Token gating: AI extraction consumes the school's tokens ----
        // 1 token per student on the document (min 1) — estimated up-front from
        // nothing, so we gate with a flat scan cost and charge by the actual
        // number of students extracted.
        const tokenPrice = await getTokenPrice();
        const gate = await gateTokens(schoolId, 1, "ONBOARDING_EXTRACT");
        let gateCharged = false;
        try {
          const result = await extractFromImage(file.buffer, file.mimetype);
          extracted = result.students;
          aiCostNgn = result.costUsd * tokenPrice;
          await logAiUsage({
            schoolId, // billed to the school's wallet, not the platform
            userId: null,
            operation: "ONBOARDING_EXTRACT",
            provider: "openrouter",
            model: result.model,
            status: "SUCCESS",
            inputTokens: result.inputTokens,
            outputTokens: result.outputTokens,
            costUsd: result.costUsd,
            costUsdEstimated: result.costUsdEstimated,
            tokensCharged: Math.max(1, extracted.length),
            revenueNgn: Math.max(1, extracted.length) * tokenPrice,
            processingMs: Date.now() - started,
          });
          // Charge 1 token per extracted student (min 1) by releasing the flat
          // reservation and charging the real amount under a fresh reference.
          // Use a distinct reference for the release ledger entry so it doesn't
          // collide with the reserve entry already written under `gate.ref`
          // (the TokenLedger has a unique constraint on schoolId + reference).
          const actual = Math.max(1, extracted.length);
          // Release the flat 1-token reservation under a unique reference.
          await tokenWalletService.release(schoolId, 1, `${gate.ref}-release`);
          // Reserve the actual token amount under a unique reference (distinct
          // from the release ref so the ledger unique constraint on
          // (schoolId, reference) is not violated).
          if (actual > 1) {
            await tokenWalletService.reserve(
              schoolId,
              actual,
              `${gate.ref}-reserve`,
            );
          }
          // Charge the actual tokens under yet another unique reference. Using
          // the same reference as reserve would make charge() a no-op (it
          // returns duplicate: true when a ledger entry with that ref already
          // exists), so tokens would never be marked as consumed.
          await tokenWalletService.charge(
            schoolId,
            actual,
            `${gate.ref}-charge`,
            { operation: "ONBOARDING_EXTRACT", students: extracted.length },
          );
          gateCharged = true;
        } catch (err: any) {
          if (!gateCharged) await gate.release();
          await logAiUsage({
            schoolId,
            operation: "ONBOARDING_EXTRACT",
            provider: "openrouter",
            model: OPENROUTER_MODEL,
            status: "FAILED",
            errorMessage: err.message,
            processingMs: Date.now() - started,
          });
          throw err;
        }
      } else {
        return res
          .status(400)
          .json({
            error:
              "PDF extraction is not yet supported. Upload images, CSV or XLSX.",
          });
      }
    } catch (err: any) {
      await logAiUsage({
        operation: "ONBOARDING_EXTRACT",
        provider: "openrouter",
        model: OPENROUTER_MODEL,
        status: "FAILED",
        errorMessage: err.message,
        processingMs: Date.now() - started,
      });
      throw err;
    }

    // Step 4 — validate against the school's data
    const validated = await validateAgainstSchool(schoolId, extracted);

    // Persist the batch + records for review (Step 5)
    const batch = await prisma.onboardingBatch.create({
      data: {
        schoolId,
        fileName: file.originalname,
        fileType: file.mimetype,
        status: "EXTRACTED",
        source,
        extracted: extracted.length,
        duplicates: validated.filter((v) => v.flags.includes("DUPLICATE"))
          .length,
        missingInfo: validated.filter((v) => v.flags.includes("MISSING_FIELDS"))
          .length,
        aiCostNgn,
        durationMs: Date.now() - started,
        adminId: req.platformUser!.id,
        adminName: req.platformUser!.name,
      },
    });
    await prisma.onboardingRecord.createMany({
      data: validated.map((v) => ({
        batchId: batch.id,
        name: v.name,
        gender: v.gender || undefined,
        religion: v.religion || undefined,
        className: v.className || undefined,
        admissionNumber: v.admissionNumber || undefined,
        dateOfBirth:
          v.dateOfBirth && !isNaN(Date.parse(v.dateOfBirth))
            ? new Date(v.dateOfBirth)
            : undefined,
        parentName: v.parentName || undefined,
        parentPhone: v.parentPhone || undefined,
        parentEmail: v.parentEmail || undefined,
        confidence: v.confidence,
        flags: v.flags,
        status: "PENDING",
      })),
    });

    await logPlatformActivity({
      actorId: req.platformUser!.id,
      actorName: req.platformUser!.name,
      actorRole: req.platformUser!.role,
      action: "ONBOARDING_UPLOAD",
      targetType: "OnboardingBatch",
      targetId: batch.id,
      description: `Extracted ${extracted.length} students for ${school.name} from ${file.originalname}`,
      ipAddress: req.ip,
    });

    const records = await prisma.onboardingRecord.findMany({
      where: { batchId: batch.id },
      orderBy: { createdAt: "asc" },
    });
    res.status(201).json({ batch, records });
  }),
);

// List batches
router.get(
  "/",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (_req, res) => {
    const batches = await prisma.onboardingBatch.findMany({
      orderBy: { createdAt: "desc" },
      take: 50,
    });
    res.json(batches);
  }),
);

// Get batch + records
router.get(
  "/:id",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req, res) => {
    const batch = await prisma.onboardingBatch.findUnique({
      where: { id: String(req.params.id) },
      include: { records: { orderBy: { createdAt: "asc" } } },
    });
    if (!batch) return res.status(404).json({ error: "Batch not found" });
    res.json(batch);
  }),
);

// Update a single record (review corrections)
router.patch(
  "/records/:id",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req, res) => {
    const schema = z.object({
      name: z.string().min(1).optional(),
      gender: z.string().nullable().optional(),
      religion: z.string().nullable().optional(),
      className: z.string().nullable().optional(),
      admissionNumber: z.string().nullable().optional(),
      status: z.enum(["PENDING", "APPROVED", "REJECTED"]).optional(),
    });
    const data = schema.parse(req.body);
    const record = await prisma.onboardingRecord.update({
      where: { id: String(req.params.id) },
      data,
    });
    res.json(record);
  }),
);

// Approve all validated (non-duplicate, non-rejected) records in a batch
router.post(
  "/:id/approve-all",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req, res) => {
    const batchId = String(req.params.id);
    // Approve every PENDING record in the batch. Blocking flags (INVALID,
    // DUPLICATE, CLASS_NOT_FOUND) are enforced per-record during registration
    // in registerApprovedStudents, which re-checks duplicates before each
    // student is created. Soft flags (MISSING_FIELDS, LOW_CONFIDENCE) are
    // review hints and do not block approval.
    const result = await prisma.onboardingRecord.updateMany({
      where: {
        batchId,
        status: "PENDING",
      },
      data: { status: "APPROVED" },
    });
    res.json({ approved: result.count });
  }),
);

// Step 6+7 — bulk register approved students & produce report
router.post(
  "/:id/register",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const batchId = String(req.params.id);
    const batch = await prisma.onboardingBatch.findUnique({
      where: { id: batchId },
    });
    if (!batch) return res.status(404).json({ error: "Batch not found" });

    const report = await registerApprovedStudents(batch.schoolId, batchId, {
      id: req.platformUser!.id,
      name: req.platformUser!.name,
    });
    res.json(report);
  }),
);

// Live registration progress — polled by the UI for the progress bar.
// Counts how many records in the batch have reached a terminal status
// (REGISTERED / DUPLICATE / REJECTED) versus how many are still APPROVED/PENDING.
router.get(
  "/:id/progress",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const batchId = String(req.params.id);
    const batch = await prisma.onboardingBatch.findUnique({
      where: { id: batchId },
      select: { id: true, schoolId: true },
    });
    if (!batch) return res.status(404).json({ error: "Batch not found" });

    const rows = await prisma.onboardingRecord.groupBy({
      by: ["status"],
      where: { batchId },
      _count: { status: true },
    });
    const counts: Record<string, number> = {};
    for (const r of rows) counts[r.status] = r._count.status;

    const total = Object.values(counts).reduce((a, b) => a + b, 0);
    const processed =
      (counts["REGISTERED"] || 0) +
      (counts["DUPLICATE"] || 0) +
      (counts["REJECTED"] || 0);
    const remaining =
      (counts["APPROVED"] || 0) + (counts["PENDING"] || 0);

    res.json({
      batchId,
      schoolId: batch.schoolId,
      total,
      registered: counts["REGISTERED"] || 0,
      duplicates: counts["DUPLICATE"] || 0,
      rejected: counts["REJECTED"] || 0,
      processed,
      remaining,
      percent: total > 0 ? Math.round((processed / total) * 100) : 0,
    });
  }),
);

// Classes referenced by the batch that don't exist in the target school —
// used by the UI to prompt for confirmation before creating them.
router.get(
  "/:id/missing-classes",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const batch = await prisma.onboardingBatch.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!batch) return res.status(404).json({ error: "Batch not found" });
    const missing = await listMissingClasses(batch.schoolId, batch.id);
    res.json({ missingClasses: missing });
  }),
);

// Confirm-then-create: create missing classes (each with an "Arm A" arm) so
// students in the batch can be registered into a class+arm immediately.
router.post(
  "/:id/ensure-classes",
  platformAuth,
  requirePlatformRole("SUPER_ADMIN", "ONBOARDING_OFFICER"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const batch = await prisma.onboardingBatch.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!batch) return res.status(404).json({ error: "Batch not found" });
    const result = await ensureClassesForBatch(batch.schoolId, batch.id, {
      id: req.platformUser!.id,
      name: req.platformUser!.name,
    });
    res.json(result);
  }),
);

export default router;

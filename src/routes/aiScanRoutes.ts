// POST /api/ai-scan/result-sheet — photo of a result sheet in, extracted marks out.
import { Router, Request, Response } from "express";
import multer from "multer";
import { extractResultSheet } from "../services/aiService";
import { authMiddleware } from "../middleware/auth";
import { privilegeGuard } from "../middleware/roleGuard";
import { logAiUsage } from "../services/aiUsageService";
import { InsufficientBalanceError } from "../services/tokenWalletService";
import { gateTokens } from "../services/tokenGate";
import { getTokenPrice } from "../services/platformSettingsService";
import { OPENROUTER_MODEL } from "../services/openRouterService";
import { saveScannedResults } from "../services/aiScanSaveService";
import { z } from "zod";

const router = Router();

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024 }, // 10MB
  fileFilter: (_req, file, cb) => {
    if (["image/jpeg", "image/png", "image/webp", "image/heic", "image/heif", "application/pdf"].includes(file.mimetype))
      cb(null, true);
    else
      cb(new Error("Invalid file type. Only JPG, PNG, WEBP, HEIC images or PDF allowed."));
  },
});

router.post(
  "/result-sheet",
  authMiddleware,
  privilegeGuard("results"),
  upload.single("image"),
  async (req: Request, res: Response) => {
    const started = Date.now();
    const file = (req as any).file;
    if (!file)
      return res
        .status(400)
        .json({ error: 'No image uploaded. Attach the photo as "image".' });

    const schoolId = req.user!.schoolId;

    try {
      // ---- Token gating (Module 7) — 1 token per result-sheet scan ----
      const CHARGE = 1;
      const gate = await gateTokens(schoolId, CHARGE, "SCAN");

      let students: any[];
      let sheetContext: any = null;
      try {
        const extraction = await extractResultSheet(file.buffer, file.mimetype);
        students = extraction.students;
        sheetContext = extraction.context;
      } catch (err: any) {
        // Release reserved tokens on failure
        await gate.release();
        await logAiUsage({
          schoolId,
          userId: req.user!.id,
          operation: "RESULT_SCAN",
          provider: "openrouter",
          model: OPENROUTER_MODEL,
          status: "FAILED",
          errorMessage: err.message,
          processingMs: Date.now() - started,
        });
        throw err;
      }

      // Charge reserved tokens after success
      const tokenPrice = await getTokenPrice();
      await gate.charge();
      await logAiUsage({
        schoolId,
        userId: req.user!.id,
        operation: "RESULT_SCAN",
        provider: "openrouter",
        model: OPENROUTER_MODEL,
        status: "SUCCESS",
        processingMs: Date.now() - started,
        tokensCharged: CHARGE,
        revenueNgn: CHARGE * tokenPrice,
      });

      res.json({ students, context: sheetContext, count: students.length });
    } catch (err: any) {
      if (err instanceof InsufficientBalanceError) {
        return res.status(402).json({ error: err.message, required: err.required, balance: err.available });
      }
      console.error("AI scan error:", err.message);
      res
        .status(err.status || 500)
        .json({ error: err.message || "Failed to scan result sheet" });
    }
  },
);

// POST /api/ai-scan/save-results — save reviewed scan rows straight into the
// Result table (no Result Compiler round-trip). Resolves class/subject/term
// from explicit IDs when given, otherwise from the AI-read sheet labels.
const saveSchema = z.object({
  rows: z
    .array(
      z.object({
        name: z.string().min(1),
        admissionNumber: z.string().nullable().optional(),
        ca1: z.number().min(0).max(100).nullable().optional(),
        ca2: z.number().min(0).max(100).nullable().optional(),
        ca3: z.number().min(0).max(100).nullable().optional(),
        exam: z.number().min(0).max(100).nullable().optional(),
      }),
    )
    .min(1),
  context: z
    .object({
      armId: z.string().optional(),
      subjectId: z.string().optional(),
      term: z.string().optional(),
      academicYearId: z.string().optional(),
      detectedClassLabel: z.string().nullable().optional(),
      detectedSubject: z.string().nullable().optional(),
      detectedTerm: z.string().nullable().optional(),
    })
    .optional(),
});

router.post(
  "/save-results",
  authMiddleware,
  privilegeGuard("results"),
  async (req: Request, res: Response) => {
    const parsed = saveSchema.safeParse(req.body);
    if (!parsed.success) {
      return res
        .status(400)
        .json({ error: parsed.error.issues[0]?.message || "Invalid payload" });
    }
    try {
      const report = await saveScannedResults(
        req.user!.schoolId,
        parsed.data.rows,
        parsed.data.context ?? {},
      );
      res.json(report);
    } catch (err: any) {
      console.error("AI scan save error:", err.message);
      res
        .status(err.status || 400)
        .json({ error: err.message || "Failed to save scanned results" });
    }
  },
);

export default router;

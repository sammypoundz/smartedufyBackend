// ============================================================
// SUPER ADMIN — AI SCORESHEET IMPORTER API (mounted at
// /api/platform/scoresheet-imports). Platform-realm auth; every
// endpoint requires SUPER_ADMIN (or explicitly listed roles).
// Uploaded scoresheets are extracted with the shared AI vision
// infrastructure, matched against the school's registered students
// and published into the EXISTING Result records through the SAME
// resultService.bulkUpsert used by the school result compiler.
// ============================================================
import { Router, Request, Response } from "express";
import multer from "multer";
import path from "path";
import fs from "fs";
import { z } from "zod";
import { prisma } from "../config/prisma";
import {
  platformAuth,
  requirePlatformRole,
  PlatformAuthRequest,
} from "../middleware/platformAuth";
import { logPlatformActivity } from "../services/platformAuditService";
import {
  matchRows,
  validateRows,
  extractScoresheet,
  publishScores,
  makeImportRef,
  defaultComponents,
  recalcTotal,
} from "../services/scoresheetImportService";
import type { CompilerRow } from "../services/scoresheetImportService";

const router = Router();

const asyncRoute =
  (fn: (req: any, res: Response) => Promise<any>) =>
  (req: any, res: Response) => {
    fn(req, res).catch((e: any) => {
      console.error("scoresheet import route error:", e.message);
      res
        .status(e.status || 500)
        .json({ error: e.message || "Internal server error" });
    });
  };

const auth = [platformAuth, requirePlatformRole("SUPER_ADMIN")];

// ---------- File storage (original document preserved) ----------
const UPLOAD_DIR = path.join(__dirname, "../../uploads/scoresheets");
fs.mkdirSync(UPLOAD_DIR, { recursive: true });

const ALLOWED = ["image/jpeg", "image/png", "application/pdf"];
const upload = multer({
  storage: multer.diskStorage({
    destination: UPLOAD_DIR,
    filename: (_req, file, cb) => {
      const ext = path.extname(file.originalname).toLowerCase() || ".bin";
      cb(
        null,
        `ss-${Date.now()}-${Math.random().toString(36).slice(2, 8)}${ext}`,
      );
    },
  }),
  limits: { fileSize: 15 * 1024 * 1024 },
  fileFilter: (_req, file, cb) => {
    if (ALLOWED.includes(file.mimetype)) cb(null, true);
    else
      cb(
        new Error(
          "Unsupported file type. Upload a PDF, JPG, JPEG or PNG scoresheet.",
        ),
      );
  },
});

// ---------- Context endpoint: everything the config screen needs ----------
// GET /context/:schoolId  → classes(+arms), academic years(+terms),
// assessment format, and per-arm subjects/students used later by the compiler.
router.get(
  "/context/:schoolId",
  ...auth,
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const schoolId = String(req.params.schoolId);
    const school = await prisma.school.findUnique({
      where: { id: schoolId },
      select: { id: true, name: true },
    });
    if (!school) return res.status(404).json({ error: "School not found" });

    const [classes, arms, years, terms, formats, subjectArms] =
      await Promise.all([
        prisma.class.findMany({
          where: { schoolId },
          select: { id: true, name: true },
          orderBy: { name: "asc" },
        }),
        prisma.arm.findMany({
          where: { schoolId },
          select: { id: true, letter: true, alias: true, classId: true },
        }),
        prisma.academicYear.findMany({
          where: { schoolId },
          orderBy: { createdAt: "desc" },
        }),
        prisma.term.findMany({
          where: { schoolId },
          orderBy: { order: "asc" },
        }),
        prisma.assessmentFormat.findMany({
          where: { schoolId },
          orderBy: { createdAt: "asc" },
        }),
        prisma.subjectArm.findMany({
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
      subjectsByArm: subjectArms.reduce(
        (acc: Record<string, { id: string; name: string }[]>, sa) => {
          (acc[sa.armId] ||= []).push(sa.subject);
          return acc;
        },
        {},
      ),
    });
  }),
);

// ---------- Students + existing results for the compiler workspace ----------
router.get(
  "/arm-context",
  ...auth,
  asyncRoute(async (req: Request, res: Response) => {
    const armId = String(req.query.armId || "");
    const subjectId = String(req.query.subjectId || "");
    const term = String(req.query.term || "");
    const academicYearId = String(req.query.academicYearId || "");
    if (!armId) return res.status(400).json({ error: "armId is required" });

    const students = await prisma.student.findMany({
      where: { armId, isActive: true },
      select: { id: true, name: true, admissionNumber: true },
      orderBy: { name: "asc" },
    });
    let existingResults: any[] = [];
    if (subjectId && term) {
      existingResults = await prisma.result.findMany({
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
  }),
);

// ---------- Step 1-4: upload → store original → AI extract → match ----------
router.post(
  "/",
  ...auth,
  upload.single("file"),
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const schema = z.object({
      schoolId: z.string().min(1),
      classId: z.string().min(1).optional(),
      armId: z.string().min(1).optional(),
      subjectId: z.string().min(1).optional(),
      academicYearId: z.string().min(1),
      term: z.string().min(1),
    });
    const ctx = schema.parse(req.body);
    const file = (req as any).file;
    if (!file)
      return res
        .status(400)
        .json({ error: 'No file uploaded. Attach the scoresheet as "file".' });

    const school = await prisma.school.findUnique({
      where: { id: ctx.schoolId },
      select: { id: true, name: true },
    });
    if (!school) return res.status(404).json({ error: "School not found" });

    // Resolve class/arm/subject IDs: prefer explicitly-passed values, fall back
    // to AI-extracted names from the scanned document header.
    let classId = ctx.classId ?? null;
    let armId = ctx.armId ?? null;
    let subjectId = ctx.subjectId ?? null;
    let extractedClass: string | null = null;
    let extractedSubject: string | null = null;

    if (!classId || !armId || !subjectId) {
      // Need AI extraction to read class/subject names from the document.
      const components = await defaultComponents(ctx.schoolId);
      const { components: finalComponents, rows, extractedClass: ec, extractedSubject: es } =
        await extractScoresheet(
          ctx.schoolId,
          fs.readFileSync(file.path),
          file.mimetype,
          components,
        );
      extractedClass = ec;
      extractedSubject = es;

      if (!classId && extractedClass) {
        const cls = await prisma.class.findFirst({
          where: { schoolId: ctx.schoolId, name: { contains: extractedClass, mode: "insensitive" } },
          select: { id: true },
        });
        if (cls) classId = cls.id;
      }
      if (classId && !armId) {
        const arm = await prisma.arm.findFirst({
          where: { classId, schoolId: ctx.schoolId },
          select: { id: true },
        });
        if (arm) armId = arm.id;
      }
      if (!subjectId && extractedSubject) {
        const subj = await prisma.subject.findFirst({
          where: { schoolId: ctx.schoolId, name: { contains: extractedSubject, mode: "insensitive" } },
          select: { id: true },
        });
        if (subj) subjectId = subj.id;
      }

      if (!classId || !armId || !subjectId) {
        return res.status(400).json({
          error: "Could not determine class, arm, and subject from the scanned document. Please select them manually.",
          extractedClass,
          extractedSubject,
        });
      }

      const matched = await matchRows(ctx.schoolId, armId, rows);
      const registeredIds = (
        await prisma.student.findMany({
          where: { armId, isActive: true },
          select: { id: true },
        })
      ).map((s) => s.id);
      validateRows(matched, finalComponents, registeredIds);

      const confScore = { high: 1, medium: 0.6, low: 0.3 } as const;
      const avgConfidence = matched.length
        ? matched.reduce((a, r) => a + confScore[r.confidence], 0) /
            matched.length
        : 0;

      const job = await prisma.scoresheetImportJob.create({
        data: {
          schoolId: ctx.schoolId,
          classId,
          armId,
          subjectId,
          academicYearId: ctx.academicYearId,
          term: ctx.term,
          originalFileUrl: `/uploads/scoresheets/${file.filename}`,
          originalFileName: file.originalname,
          originalFileType: file.mimetype,
          status: "REVIEW",
          importRef: makeImportRef(),
          aiModel: "openrouter",
          aiConfidenceAvg: avgConfidence,
          extractionJson: JSON.stringify({
            components: finalComponents,
            rows: matched,
          }),
          registeredStudents: registeredIds.length,
          matchedStudents: matched.filter(
            (r) => r.studentId && r.matchType !== "PENDING_CONFIRM",
          ).length,
          unmatchedStudents: matched.filter((r) => !r.studentId).length,
          requiringReview: matched.filter((r) => r.flags.length).length,
          invalidScores: matched.filter((r) => r.flags.includes("OVER_MAX"))
            .length,
          importedBy: req.platformUser!.id,
          importedByName: req.platformUser!.name,
        },
      });

      await logPlatformActivity({
        actorId: req.platformUser!.id,
        actorName: req.platformUser!.name,
        actorRole: req.platformUser!.role,
        action: "SCORESHEET_IMPORT_UPLOAD",
        targetType: "ScoresheetImportJob",
        targetId: job.id,
        description: `Imported scoresheet ${file.originalname} for ${school.name} — AI extracted class="${extractedClass}" subject="${extractedSubject}"`,
        metadata: { classId, armId, subjectId, extractedClass, extractedSubject },
        ipAddress: req.ip,
      });

      return res.json({
        id: job.id,
        status: job.status,
        extractedClass,
        extractedSubject,
        resolvedClassId: classId,
        resolvedArmId: armId,
        resolvedSubjectId: subjectId,
        requiringReview: job.requiringReview,
        invalidScores: job.invalidScores,
      });
    }

    // All IDs explicitly provided — original fast path.
    const components = await defaultComponents(ctx.schoolId);
    const { components: finalComponents, rows } = await extractScoresheet(
      ctx.schoolId,
      fs.readFileSync(file.path),
      file.mimetype,
      components,
    );
    const matched = await matchRows(ctx.schoolId, ctx.armId!, rows);

    const registeredIds = (
      await prisma.student.findMany({
        where: { armId: ctx.armId, isActive: true },
        select: { id: true },
      })
    ).map((s) => s.id);
    validateRows(matched, finalComponents, registeredIds);

    const confScore = { high: 1, medium: 0.6, low: 0.3 } as const;
    const avgConfidence = matched.length
      ? matched.reduce((a, r) => a + confScore[r.confidence], 0) /
          matched.length
      : 0;

    const job = await prisma.scoresheetImportJob.create({
      data: {
        schoolId: ctx.schoolId,
        classId: ctx.classId!,
        armId: ctx.armId!,
        subjectId: ctx.subjectId!,
        academicYearId: ctx.academicYearId,
        term: ctx.term,
        originalFileUrl: `/uploads/scoresheets/${file.filename}`,
        originalFileName: file.originalname,
        originalFileType: file.mimetype,
        status: "REVIEW",
        importRef: makeImportRef(),
        aiModel: "openrouter",
        aiConfidenceAvg: avgConfidence,
        extractionJson: JSON.stringify({
          components: finalComponents,
          rows: matched,
        }),
        registeredStudents: registeredIds.length,
        matchedStudents: matched.filter(
          (r) => r.studentId && r.matchType !== "PENDING_CONFIRM",
        ).length,
        unmatchedStudents: matched.filter((r) => !r.studentId).length,
        requiringReview: matched.filter((r) => r.flags.length).length,
        invalidScores: matched.filter((r) => r.flags.includes("OVER_MAX"))
          .length,
        importedBy: req.platformUser!.id,
        importedByName: req.platformUser!.name,
      },
    });

    await logPlatformActivity({
      actorId: req.platformUser!.id,
      actorName: req.platformUser!.name,
      actorRole: req.platformUser!.role,
      action: "SCORESHEET_IMPORT_UPLOAD",
      targetType: "ScoresheetImportJob",
      targetId: job.id,
      description: `Imported scoresheet ${file.originalname} for ${school.name} — ${matched.length} rows extracted`,
      ipAddress: req.ip,
    });

    res.status(201).json({ jobId: job.id, importRef: job.importRef });
  }),
);

// ---------- Read one job (workspace hydrate / reopen draft) ----------
router.get(
  "/:id",
  ...auth,
  asyncRoute(async (req: Request, res: Response) => {
    const job = await prisma.scoresheetImportJob.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!job) return res.status(404).json({ error: "Import job not found" });
    const extraction = job.extractionJson
      ? JSON.parse(job.extractionJson)
      : null;
    res.json({ ...job, extraction });
  }),
);

// ---------- Update edited rows (draft autosave / resume) ----------
router.patch(
  "/:id",
  ...auth,
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const schema = z.object({
      rows: z.array(
        z.object({
          rowRef: z.string(),
          studentId: z.string().nullable(),
          matchType: z.string(),
          scores: z.record(z.string(), z.number().nullable()),
          confidence: z.enum(["high", "medium", "low"]),
          flags: z.array(z.string()),
          edited: z.boolean(),
          extractedName: z.string().optional(),
          extractedAdmissionNo: z.string().nullable().optional(),
          rowText: z.string().optional(),
        }),
      ),
      status: z.enum(["DRAFT", "REVIEW", "COMPLETED"]).optional(),
    });
    const data = schema.parse(req.body);
    const job = await prisma.scoresheetImportJob.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!job) return res.status(404).json({ error: "Import job not found" });

    const extraction = job.extractionJson
      ? JSON.parse(job.extractionJson)
      : { components: [], rows: [] };
    extraction.rows = data.rows;
    const components = extraction.components || [];

    // Recompute totals + validation snapshot before persisting
    const registeredIds = (
      await prisma.student.findMany({
        where: { armId: job.armId, isActive: true },
        select: { id: true },
      })
    ).map((s) => s.id);
    const rows: CompilerRow[] = data.rows.map(
      (r) => ({ ...r, total: null }) as CompilerRow,
    );
    for (const row of rows) recalcTotal(row, components);
    const { invalidScores, requiringReview } = validateRows(
      rows,
      components,
      registeredIds,
    );

    const updated = await prisma.scoresheetImportJob.update({
      where: { id: job.id },
      data: {
        extractionJson: JSON.stringify(extraction),
        ...(data.status ? { status: data.status } : {}),
        matchedStudents: rows.filter(
          (r) => r.studentId && r.matchType !== "PENDING_CONFIRM",
        ).length,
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
  }),
);

// ---------- Step 6: SAVE TO SCHOOL (publish into Result records) ----------
router.post(
  "/:id/publish",
  ...auth,
  asyncRoute(async (req: PlatformAuthRequest, res: Response) => {
    const schema = z.object({ confirmedOverwrite: z.boolean() });
    const { confirmedOverwrite } = schema.parse(req.body);
    const job = await prisma.scoresheetImportJob.findUnique({
      where: { id: String(req.params.id) },
    });
    if (!job) return res.status(404).json({ error: "Import job not found" });
    if (!job.extractionJson)
      return res.status(400).json({ error: "Nothing to publish" });

    const extraction = JSON.parse(job.extractionJson);
    const result = await publishScores(job.id, extraction.rows, {
      schoolId: job.schoolId,
      armId: job.armId,
      subjectId: job.subjectId,
      term: job.term,
      academicYearId: job.academicYearId,
      confirmedOverwrite,
    });

    await logPlatformActivity({
      actorId: req.platformUser!.id,
      actorName: req.platformUser!.name,
      actorRole: req.platformUser!.role,
      action: "SCORESHEET_IMPORT_PUBLISH",
      targetType: "ScoresheetImportJob",
      targetId: job.id,
      description: `Published ${result.scoresSaved} scores to ${job.schoolId} (${job.term}) — ${result.conflicts} conflicts, ${result.recordsSkipped} skipped`,
      metadata: result,
      ipAddress: req.ip,
    });

    res.json(result);
  }),
);

// ---------- Import history ----------
router.get(
  "/",
  ...auth,
  asyncRoute(async (_req, res) => {
    const jobs = await prisma.scoresheetImportJob.findMany({
      orderBy: { createdAt: "desc" },
      take: 100,
    });
    const schoolIds = [...new Set(jobs.map((j) => j.schoolId))];
    const schools = schoolIds.length
      ? await prisma.school.findMany({
          where: { id: { in: schoolIds } },
          select: { id: true, name: true },
        })
      : [];
    const nameById = new Map(schools.map((s) => [s.id, s.name]));
    const classIds = [...new Set(jobs.map((j) => j.classId))];
    const classes = classIds.length
      ? await prisma.class.findMany({
          where: { id: { in: classIds } },
          select: { id: true, name: true },
        })
      : [];
    const classById = new Map(classes.map((c) => [c.id, c.name]));

    res.json(
      jobs.map((j) => ({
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
      })),
    );
  }),
);

// ---------- Original uploaded document (workspace preview) ----------
router.get(
  "/:id/original",
  ...auth,
  asyncRoute(async (req: Request, res: Response) => {
    const job = await prisma.scoresheetImportJob.findUnique({
      where: { id: String(req.params.id) },
      select: { originalFileUrl: true, originalFileType: true },
    });
    if (!job) return res.status(404).json({ error: "Import job not found" });
    res.json({ url: job.originalFileUrl, fileType: job.originalFileType });
  }),
);

export default router;

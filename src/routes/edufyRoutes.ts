import { Router, Request, Response } from "express";
import multer from "multer";
import { z } from "zod";
import { prisma } from "../config/prisma";
import { authMiddleware, type AuthRequest, privilegeGuard } from "../middleware/auth";
import { callOpenRouter, OPENROUTER_MODEL } from "../services/openRouterService";
import { gateTokens } from "../services/tokenGate";
import { InsufficientBalanceError } from "../services/tokenWalletService";
import { getTokenPrice } from "../services/platformSettingsService";
import { logAiUsage, estimateCostUsd } from "../services/aiUsageService";
import { extractResultSheet } from "../services/aiService";
import { subjectService } from "../services/subjectService";

const router = Router();
router.use(authMiddleware);

const upload = multer({
  storage: multer.memoryStorage(),
  limits: { fileSize: 10 * 1024 * 1024, files: 5 },
  fileFilter: (_req, file, cb) => {
    const allowed = [
      "image/jpeg",
      "image/png",
      "image/webp",
      "application/pdf",
      "application/msword",
      "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
      "application/vnd.ms-excel",
      "application/vnd.openxmlformats-officedocument.spreadsheetml.sheet",
      "text/csv",
    ];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error("Unsupported file type."));
  },
});

function detectIntent(text: string) {
  const value = text.toLowerCase();
  if (/register|create|add/.test(value) && /subject/.test(value) && /assign|class|arm/.test(value))
    return "SUBJECT_IMPORT";
  if (/result sheet|marks|scores|grade|scan result|examination scores/.test(value))
    return "RESULT_SCANNER";
  if (/timetable|periods|teacher availability|school schedule/.test(value))
    return "TIMETABLE_CREATOR";
  if (/lesson plan|lesson note|learning objective|teaching activities/.test(value))
    return "LESSON_PLAN";
  if (/performance|poor students|top students|struggling|subject performance/.test(value))
    return "PERFORMANCE_INSIGHTS";
  if (/report|academic summary|management report|performance report/.test(value))
    return "REPORT_ASSISTANT";
  if (/register student|create class|create subject|assign teacher|academic session/.test(value))
    return "SCHOOL_DATA";
  return "GENERAL";
}

const allocationSchema = z.object({
  classSection: z.string().min(1).max(120),
  subjects: z.array(z.object({
    name: z.string().trim().min(1).max(120),
    periodsPerWeek: z.number().int().positive().max(40).optional(),
  })).min(1).max(100),
});

function findJsonObjects(text: string): Record<string, unknown>[] {
  const found: Record<string, unknown>[] = [];
  for (let start = 0; start < text.length; start++) {
    if (text[start] !== "{") continue;
    let depth = 0;
    let quoted = false;
    let escaped = false;
    for (let end = start; end < text.length; end++) {
      const char = text[end];
      if (quoted) {
        if (escaped) escaped = false;
        else if (char === "\\") escaped = true;
        else if (char === '"') quoted = false;
        continue;
      }
      if (char === '"') quoted = true;
      else if (char === "{") depth++;
      else if (char === "}" && --depth === 0) {
        try {
          const value: unknown = JSON.parse(text.slice(start, end + 1));
          if (value && typeof value === "object" && !Array.isArray(value))
            found.push(value as Record<string, unknown>);
        } catch {
          // Ignore non-JSON brace-delimited text and continue looking.
        }
        break;
      }
    }
  }
  return found;
}

function allocationsFromHistory(messages: { role: string; content: string }[]) {
  for (const message of [...messages].reverse()) {
    if (message.role !== "assistant") continue;
    for (const object of findJsonObjects(message.content).reverse()) {
      const registerData = object.data_to_register as Record<string, unknown> | undefined;
      const raw = object.class_subject_allocations ?? registerData?.allocations ?? object.allocations;
      if (!Array.isArray(raw)) continue;
      const allocations = raw.map((entry: any) => ({
        classSection: entry.class_section ?? entry.class_name ?? entry.className,
        subjects: Array.isArray(entry.subjects)
          ? entry.subjects.map((subject: any) =>
              typeof subject === "string"
                ? { name: subject }
                : {
                    name: subject.name,
                    periodsPerWeek: subject.periods_per_week ?? subject.periodsPerWeek,
                  },
            )
          : [],
      }));
      const parsed = z.array(allocationSchema).min(1).max(20).safeParse(allocations);
      if (parsed.success) return parsed.data;
    }
  }
  return null;
}

async function planAllocationsFromConversation(
  messages: { role: string; content: string }[],
) {
  const result = await callOpenRouter(
    [
      {
        role: "system",
        content:
          'Extract a subject-to-class import plan only from the provided conversation. Never invent classes, subjects, or period counts. Return JSON exactly as {"allocations":[{"classSection":"...","subjects":[{"name":"...","periodsPerWeek":4}]}]}. Return an empty allocations array if the conversation does not clearly contain this information.',
      },
      {
        role: "user",
        content: messages
          .slice(-20)
          .map((message) => `${message.role}: ${message.content}`)
          .join("\n\n"),
      },
    ],
    { temperature: 0, maxTokens: 1800, jsonMode: true },
  );
  let parsed: unknown;
  try {
    parsed = JSON.parse(result.text);
  } catch {
    const objectMatch = result.text.match(/\{[\s\S]*\}/);
    if (objectMatch) {
      try {
        parsed = JSON.parse(objectMatch[0]);
      } catch {
        parsed = null;
      }
    }
  }
  const plan = z.object({
    allocations: z.array(allocationSchema).max(20),
  }).safeParse(parsed);
  const inputTokens = result.usage?.prompt_tokens || 0;
  const outputTokens = result.usage?.completion_tokens || 0;
  const reportedCost = result.usage?.cost;
  return {
    allocations: plan.success && plan.data.allocations.length ? plan.data.allocations : null,
    usage: {
      model: result.model,
      generationId: result.id,
      inputTokens,
      outputTokens,
      costUsd: typeof reportedCost === "number"
        ? reportedCost
        : estimateCostUsd(result.model, inputTokens, outputTokens),
      costUsdEstimated: typeof reportedCost !== "number",
    },
  };
}

function normalizeName(value: string) {
  return value.trim().toLocaleLowerCase().replace(/\s+/g, " ");
}

router.get("/conversations", async (req: AuthRequest, res: Response) => {
  const conversations = await prisma.aiConversation.findMany({
    where: { schoolId: req.user!.schoolId, userId: req.user!.id },
    orderBy: { updatedAt: "desc" },
    take: 50,
  });
  res.json({ conversations });
});

router.get("/conversations/:id/messages", async (req: AuthRequest, res: Response) => {
  const conversationId = String(req.params.id);
  const conversation = await prisma.aiConversation.findFirst({
    where: { id: conversationId, schoolId: req.user!.schoolId, userId: req.user!.id },
  });
  if (!conversation) return res.status(404).json({ error: "Conversation not found." });
  const messages = await prisma.aiConversationMessage.findMany({
    where: { conversationId: conversation.id },
    orderBy: { createdAt: "asc" },
  });
  res.json({ conversation, messages });
});

router.post(
  "/conversations/:id/actions/:actionId/confirm",
  authMiddleware,
  privilegeGuard("subjects"),
  async (req: AuthRequest, res: Response) => {
    const conversationId = String(req.params.id);
    const actionId = String(req.params.actionId);
    const conversation = await prisma.aiConversation.findFirst({
      where: { id: conversationId, schoolId: req.user!.schoolId, userId: req.user!.id },
    });
    if (!conversation) return res.status(404).json({ error: "Conversation not found." });

    const actionMessage = await prisma.aiConversationMessage.findFirst({
      where: { id: actionId, conversationId, role: "assistant" },
    });
    const task = actionMessage?.task as {
      kind?: string;
      status?: string;
      allocations?: {
        classSection: string;
        subjects: { name: string; periodsPerWeek?: number }[];
      }[];
    } | null;
    if (!actionMessage || task?.kind !== "SUBJECT_IMPORT")
      return res.status(404).json({ error: "Subject import action not found." });
    if (actionMessage.status !== "PENDING_CONFIRMATION" || task.status !== "PENDING_CONFIRMATION")
      return res.status(409).json({ error: "This action is no longer awaiting confirmation." });

    const request = z.object({
      assignments: z.array(z.object({
        classSection: z.string().min(1),
        armId: z.string().min(1),
      })).min(1).max(20),
    }).safeParse(req.body);
    if (!request.success) return res.status(400).json({ error: "Choose a school class/arm for every section." });

    const allocations = task.allocations || [];
    if (
      allocations.length !== request.data.assignments.length ||
      allocations.some((allocation) =>
        !request.data.assignments.some((assignment) => assignment.classSection === allocation.classSection),
      )
    ) {
      return res.status(400).json({ error: "The class mapping does not match the reviewed import." });
    }

    const armIds = [...new Set(request.data.assignments.map((assignment) => assignment.armId))];
    const validArms = await prisma.arm.findMany({
      where: { id: { in: armIds }, schoolId: req.user!.schoolId },
      include: { class: { select: { name: true } } },
    });
    if (validArms.length !== armIds.length)
      return res.status(400).json({ error: "One or more selected class arms do not belong to this school." });

    const claimed = await prisma.aiConversationMessage.updateMany({
      where: { id: actionId, conversationId, status: "PENDING_CONFIRMATION" },
      data: { status: "PROCESSING" },
    });
    if (claimed.count !== 1)
      return res.status(409).json({ error: "This action has already been submitted." });

    try {
      const allNames = [...new Map(
        allocations.flatMap((allocation) =>
          allocation.subjects.map((subject) => [normalizeName(subject.name), subject.name.trim()] as const),
        ),
      ).values()];
      const existingSubjects = await prisma.subject.findMany({
        where: { schoolId: req.user!.schoolId },
        select: { id: true, name: true },
      });
      const existingNames = new Set(existingSubjects.map((subject) => normalizeName(subject.name)));
      const namesToCreate = allNames.filter((name) => !existingNames.has(normalizeName(name)));
      const created = namesToCreate.length
        ? await subjectService.bulkCreate(namesToCreate.map((name) => ({ name })))
        : [];
      const subjects = await prisma.subject.findMany({
        where: { schoolId: req.user!.schoolId },
        select: { id: true, name: true },
      });
      const subjectIdsByName = new Map(subjects.map((subject) => [normalizeName(subject.name), subject.id]));

      let linked = 0;
      let alreadyAssigned = 0;
      const completedAllocations = [];
      for (const allocation of allocations) {
        const armId = request.data.assignments.find(
          (assignment) => assignment.classSection === allocation.classSection,
        )!.armId;
        const subjectIds = [...new Set(
          allocation.subjects.map((subject) => subjectIdsByName.get(normalizeName(subject.name))),
        )].filter((id): id is string => !!id);
        const results = await subjectService.bulkLinkToArms(subjectIds, [armId]);
        linked += results.filter((result) => result.status === "linked").length;
        alreadyAssigned += results.filter((result) => result.status === "already_assigned").length;
        const arm = validArms.find((candidate) => candidate.id === armId)!;
        completedAllocations.push({
          classSection: allocation.classSection,
          armName: `${arm.class.name} ${arm.alias || arm.letter}`.trim(),
          subjects: allocation.subjects.map((subject) => subject.name),
        });
      }

      const resultTask = {
        ...task,
        status: "COMPLETED",
        result: {
          subjectsCreated: created.filter((entry) => entry.status === "created").length,
          assignmentsCreated: linked,
          alreadyAssigned,
          allocations: completedAllocations,
        },
      };
      const reply = `Import complete: ${resultTask.result.subjectsCreated} subjects added and ${linked} subject-to-class assignments created. ${alreadyAssigned} assignments were already in place. Weekly periods were not saved because SmartEdufy stores them with teacher timetable assignments.`;
      await prisma.aiConversationMessage.update({
        where: { id: actionId },
        data: { content: reply, task: resultTask, status: "SUCCESS" },
      });
      await prisma.aiConversation.update({
        where: { id: conversationId },
        data: { updatedAt: new Date() },
      });
      res.json({ conversationId, reply, task: resultTask });
    } catch (error: any) {
      const failureTask = { ...task, status: "FAILED" };
      await prisma.aiConversationMessage.update({
        where: { id: actionId },
        data: {
          content: "The import did not complete successfully. Check the Subjects and class allocations pages before retrying.",
          task: failureTask,
          status: "FAILED",
        },
      });
      console.error("Edufy subject import failed:", error.message);
      res.status(error.status || 500).json({ error: "The subject import failed. Review the school records before trying again." });
    }
  },
);

router.delete("/conversations/:id", async (req: AuthRequest, res: Response) => {
  const conversationId = String(req.params.id);
  const conversation = await prisma.aiConversation.findFirst({
    where: { id: conversationId, schoolId: req.user!.schoolId, userId: req.user!.id },
  });
  if (!conversation) return res.status(404).json({ error: "Conversation not found." });
  await prisma.aiConversationMessage.deleteMany({ where: { conversationId: conversation.id } });
  await prisma.aiConversation.delete({ where: { id: conversation.id } });
  res.status(204).send();
});

router.post(
  "/chat",
  upload.array("attachments", 5),
  async (req: AuthRequest, res: Response) => {
    const schema = z.object({
      message: z.string().trim().min(1).max(6000),
      conversationId: z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: "A message is required." });

    const schoolId = req.user!.schoolId;
    const userId = req.user!.id;
    const started = Date.now();
    const files = (req as Request & { files?: Express.Multer.File[] }).files || [];
    const intent = detectIntent(parsed.data.message);
    let gate: Awaited<ReturnType<typeof gateTokens>> | null = null;
    let usage: {
      model: string;
      generationId?: string;
      inputTokens: number;
      outputTokens: number;
      costUsd: number;
      costUsdEstimated: boolean;
    } | null = null;
    let conversation = parsed.data.conversationId
      ? await prisma.aiConversation.findFirst({
          where: { id: parsed.data.conversationId, schoolId, userId },
        })
      : null;
    if (!conversation) {
      conversation = await prisma.aiConversation.create({
        data: {
          schoolId,
          userId,
          title: parsed.data.message.slice(0, 70),
        },
      });
    }
    const conversationHistory = (await prisma.aiConversationMessage.findMany({
      where: { conversationId: conversation.id },
      orderBy: { createdAt: "desc" },
      take: 40,
    })).reverse();

    try {
      gate = await gateTokens(schoolId, 1, "AI_CHAT");

      let reply: string;
      let task: any = { intent, status: "ANSWERED" };
      let actionPending = false;
      const image = files.find((file) => file.mimetype.startsWith("image/"));

      if (intent === "SUBJECT_IMPORT" && !image) {
        let allocations = allocationsFromHistory(conversationHistory);
        if (!allocations && conversationHistory.length) {
          const planned = await planAllocationsFromConversation(conversationHistory);
          allocations = planned.allocations;
          usage = planned.usage;
        }
        if (!allocations) {
          reply = "I can prepare that import, but I couldn't find a structured subject list in this chat. Please paste or upload the class-to-subject list, then ask me to register it.";
        } else {
          const classes = await prisma.class.findMany({
            where: { schoolId },
            include: { arms: true },
            orderBy: { name: "asc" },
          });
          const armOptions = classes.flatMap((schoolClass) =>
            schoolClass.arms.map((arm) => ({
              id: arm.id,
              name: `${schoolClass.name} ${arm.alias || arm.letter}`.trim(),
              className: schoolClass.name,
            })),
          );
          const preparedAllocations = allocations.map((allocation) => {
            const exactClass = classes.find(
              (schoolClass) => normalizeName(schoolClass.name) === normalizeName(allocation.classSection),
            );
            const exactArm = armOptions.find(
              (arm) => normalizeName(arm.name) === normalizeName(allocation.classSection),
            );
            const selectedArm =
              exactArm ||
              (exactClass?.arms.length === 1
                ? armOptions.find((arm) => arm.id === exactClass.arms[0].id)
                : undefined);
            return {
              ...allocation,
              targetArmId: selectedArm?.id || "",
              armOptions,
            };
          });
          const subjectsCount = new Set(
            allocations.flatMap((allocation) => allocation.subjects.map((subject) => normalizeName(subject.name))),
          ).size;
          task = {
            kind: "SUBJECT_IMPORT",
            intent,
            status: armOptions.length ? "PENDING_CONFIRMATION" : "BLOCKED",
            allocations: preparedAllocations,
            note: "Weekly period counts are shown for reference; SmartEdufy's subject-to-arm link does not store period counts.",
            canConfirm:
              ["ADMIN", "PRINCIPAL"].includes(req.user!.role.toUpperCase()) ||
              (req.user!.privileges || []).includes("subjects"),
          };
          actionPending = armOptions.length > 0;
          reply = armOptions.length
            ? `I prepared ${subjectsCount} unique subjects across ${allocations.length} class sections. Review the list, choose the matching school class/arm for each section, then confirm the import. Nothing has been changed yet.`
            : `I found ${subjectsCount} subjects, but this school has no classes or arms yet, so I can't assign them safely. Create the required classes and arms first; nothing has been changed.`;
        }
      } else if (image && intent === "RESULT_SCANNER") {
        const students = await extractResultSheet(image.buffer, image.mimetype);
        reply = students.length
          ? `I extracted ${students.length} student record${students.length === 1 ? "" : "s"} from the result sheet. Review the records before applying any changes.`
          : "I could not find any student rows in the uploaded result sheet.";
        task = { intent: "RESULT_SCANNER", status: "REVIEW_REQUIRED", count: students.length, data: students };
      } else if (image) {
        const result = await callOpenRouter(
          [
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: `Analyze this image and extract the information that is visibly present. Identify the document or image type, preserve names, numbers, dates, labels and table rows accurately, and do not infer missing values. Mark unclear text as uncertain. Respond in readable text with these headings: Document type, Summary, Extracted information, and Items needing review (only if there are unclear items).`,
                },
                {
                  type: "image_url",
                  image_url: {
                    url: `data:${image.mimetype};base64,${image.buffer.toString("base64")}`,
                  },
                },
              ],
            },
          ],
          {
            temperature: 0,
            maxTokens: 2000,
            model: process.env.OPENROUTER_VISION_MODEL || OPENROUTER_MODEL,
            jsonMode: false,
          },
        );
        const extractedText = result.text.trim();
        if (!extractedText) {
          throw Object.assign(
            new Error("AI could not read this image. Try a clearer image or upload it again."),
            { status: 422 },
          );
        }
        const inputTokens = result.usage?.prompt_tokens || 0;
        const outputTokens = result.usage?.completion_tokens || 0;
        const reportedCost = result.usage?.cost;
        usage = {
          model: result.model,
          generationId: result.id,
          inputTokens,
          outputTokens,
          costUsd: typeof reportedCost === "number"
            ? reportedCost
            : estimateCostUsd(result.model, inputTokens, outputTokens),
          costUsdEstimated: typeof reportedCost !== "number",
        };
        reply = extractedText;
        task = {
          kind: "DOCUMENT_EXTRACTION",
          intent: "DOCUMENT_EXTRACTION",
          status: "REVIEW_REQUIRED",
          documentType: "Image",
          extractedText,
        };
      } else if (files.length) {
        const names = files.map((file) => file.originalname).join(", ");
        reply = `I received ${files.length === 1 ? "a file" : `${files.length} files`} (${names}). This document can be analyzed, but the operation is waiting for the corresponding extraction workflow to be activated.`;
        task = {
          intent,
          status: "DOCUMENT_RECEIVED",
          attachments: files.map((file) => ({
            name: file.originalname,
            mimeType: file.mimetype,
            size: file.size,
          })),
        };
      } else {
        const result = await callOpenRouter(
          [
            {
              role: "system",
              content:
                "You are Ask Edufy AI, an authenticated SmartEdufy school assistant. Answer in natural language, not JSON. Use concise, accurate, professional answers, readable headings and Markdown tables when they help. Never invent school records or statistics, and never claim an operation is complete unless the application confirms it. Ask for clarification when school records cannot be matched confidently.",
            },
            ...conversationHistory.slice(-30).map((message) => ({
              role: message.role === "assistant" ? ("assistant" as const) : ("user" as const),
              content: message.content,
            })),
            { role: "user", content: parsed.data.message },
          ],
          {
            temperature: 0.2,
            maxTokens: 1200,
            model: process.env.OPENROUTER_GENERAL_MODEL || OPENROUTER_MODEL,
            jsonMode: false,
          },
        );
        reply = result.text || "I could not generate a response. Please try again.";
        const inputTokens = result.usage?.prompt_tokens || 0;
        const outputTokens = result.usage?.completion_tokens || 0;
        const reportedCost = result.usage?.cost;
        const costUsd = typeof reportedCost === "number"
          ? reportedCost
          : estimateCostUsd(result.model, inputTokens, outputTokens);
        usage = {
          model: result.model,
          generationId: result.id,
          inputTokens,
          outputTokens,
          costUsd,
          costUsdEstimated: typeof reportedCost !== "number",
        };
      }

      await prisma.aiConversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: "user",
          content: parsed.data.message,
          attachments: files.length
            ? files.map((file) => ({
                name: file.originalname,
                mimeType: file.mimetype,
                size: file.size,
              }))
            : null,
          status: "SUCCESS",
        },
      });
      const assistantMessage = await prisma.aiConversationMessage.create({
        data: {
          conversationId: conversation.id,
          role: "assistant",
          content: reply,
          task,
          status: actionPending ? "PENDING_CONFIRMATION" : "SUCCESS",
        },
      });
      await prisma.aiConversation.update({
        where: { id: conversation.id },
        data: { updatedAt: new Date() },
      });

      const tokenPrice = await getTokenPrice();
      await gate.charge();
      await logAiUsage({
        schoolId,
        userId,
        operation: task.intent === "RESULT_SCANNER"
          ? "RESULT_SCAN"
          : task.intent === "DOCUMENT_EXTRACTION"
            ? "IMAGE_DATA_EXTRACTION"
            : task.intent === "SUBJECT_IMPORT"
              ? "SUBJECT_IMPORT_PLAN"
            : "ASK_EDUFY_CHAT",
        provider: "openrouter",
        model: usage?.model || OPENROUTER_MODEL,
        generationId: usage?.generationId,
        status: "SUCCESS",
        inputTokens: usage?.inputTokens || 0,
        outputTokens: usage?.outputTokens || 0,
        costUsd: usage?.costUsd,
        costUsdEstimated: usage?.costUsdEstimated,
        processingMs: Date.now() - started,
        tokensCharged: 1,
        revenueNgn: tokenPrice,
      });

      res.json({
        conversationId: conversation.id,
        actionId: actionPending ? assistantMessage.id : undefined,
        reply,
        intent,
        task,
      });
    } catch (err: any) {
      if (gate) await gate.release().catch(() => undefined);
      if (err instanceof InsufficientBalanceError)
        return res.status(402).json({ error: err.message, required: err.required, balance: err.available });
      await logAiUsage({
        schoolId,
        userId,
        operation: "ASK_EDUFY_CHAT",
        provider: "openrouter",
        model: OPENROUTER_MODEL,
        status: "FAILED",
        processingMs: Date.now() - started,
        errorMessage: err.message,
      });
      res.status(err.status || 500).json({ error: err.message || "Edufy AI request failed." });
    }
  },
);

export default router;

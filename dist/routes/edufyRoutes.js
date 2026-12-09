"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const multer_1 = __importDefault(require("multer"));
const zod_1 = require("zod");
const prisma_1 = require("../config/prisma");
const auth_1 = require("../middleware/auth");
const openRouterService_1 = require("../services/openRouterService");
const tokenGate_1 = require("../services/tokenGate");
const tokenWalletService_1 = require("../services/tokenWalletService");
const platformSettingsService_1 = require("../services/platformSettingsService");
const aiUsageService_1 = require("../services/aiUsageService");
const aiService_1 = require("../services/aiService");
const router = (0, express_1.Router)();
router.use(auth_1.authMiddleware);
const upload = (0, multer_1.default)({
    storage: multer_1.default.memoryStorage(),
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
        if (allowed.includes(file.mimetype))
            cb(null, true);
        else
            cb(new Error("Unsupported file type."));
    },
});
function detectIntent(text) {
    const value = text.toLowerCase();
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
function parseJsonResponse(text) {
    try {
        return JSON.parse(text);
    }
    catch {
        const match = text.match(/\{[\s\S]*\}/);
        if (!match) {
            throw Object.assign(new Error("AI returned an invalid document extraction response."), {
                status: 422,
            });
        }
        return JSON.parse(match[0]);
    }
}
router.get("/conversations", async (req, res) => {
    const conversations = await prisma_1.prisma.aiConversation.findMany({
        where: { schoolId: req.user.schoolId, userId: req.user.id },
        orderBy: { updatedAt: "desc" },
        take: 50,
    });
    res.json({ conversations });
});
router.get("/conversations/:id/messages", async (req, res) => {
    const conversationId = String(req.params.id);
    const conversation = await prisma_1.prisma.aiConversation.findFirst({
        where: { id: conversationId, schoolId: req.user.schoolId, userId: req.user.id },
    });
    if (!conversation)
        return res.status(404).json({ error: "Conversation not found." });
    const messages = await prisma_1.prisma.aiConversationMessage.findMany({
        where: { conversationId: conversation.id },
        orderBy: { createdAt: "asc" },
    });
    res.json({ conversation, messages });
});
router.delete("/conversations/:id", async (req, res) => {
    const conversationId = String(req.params.id);
    const conversation = await prisma_1.prisma.aiConversation.findFirst({
        where: { id: conversationId, schoolId: req.user.schoolId, userId: req.user.id },
    });
    if (!conversation)
        return res.status(404).json({ error: "Conversation not found." });
    await prisma_1.prisma.aiConversationMessage.deleteMany({ where: { conversationId: conversation.id } });
    await prisma_1.prisma.aiConversation.delete({ where: { id: conversation.id } });
    res.status(204).send();
});
router.post("/chat", upload.array("attachments", 5), async (req, res) => {
    const schema = zod_1.z.object({
        message: zod_1.z.string().trim().min(1).max(6000),
        conversationId: zod_1.z.string().optional(),
    });
    const parsed = schema.safeParse(req.body);
    if (!parsed.success)
        return res.status(400).json({ error: "A message is required." });
    const schoolId = req.user.schoolId;
    const userId = req.user.id;
    const started = Date.now();
    const files = req.files || [];
    const intent = detectIntent(parsed.data.message);
    let gate = null;
    let usage = null;
    let conversation = parsed.data.conversationId
        ? await prisma_1.prisma.aiConversation.findFirst({
            where: { id: parsed.data.conversationId, schoolId, userId },
        })
        : null;
    if (!conversation) {
        conversation = await prisma_1.prisma.aiConversation.create({
            data: {
                schoolId,
                userId,
                title: parsed.data.message.slice(0, 70),
            },
        });
    }
    try {
        gate = await (0, tokenGate_1.gateTokens)(schoolId, 1, "AI_CHAT");
        let reply;
        let task = { intent, status: "ANSWERED" };
        const image = files.find((file) => file.mimetype.startsWith("image/"));
        if (image && intent === "RESULT_SCANNER") {
            const students = await (0, aiService_1.extractResultSheet)(image.buffer, image.mimetype);
            reply = students.length
                ? `I extracted ${students.length} student record${students.length === 1 ? "" : "s"} from the result sheet. Review the records before applying any changes.`
                : "I could not find any student rows in the uploaded result sheet.";
            task = { intent: "RESULT_SCANNER", status: "REVIEW_REQUIRED", count: students.length, data: students };
        }
        else if (image) {
            const result = await (0, openRouterService_1.callOpenRouter)([
                {
                    role: "user",
                    content: [
                        {
                            type: "text",
                            text: `Analyze this image and extract the information that is visibly present. Identify the document or image type, preserve names, numbers, dates, labels and table rows accurately, and do not infer missing values. Mark unclear text as uncertain. Return only JSON with this shape: {"documentType":"short type","summary":"brief summary","extractedText":"faithful transcription, preserving rows and columns as readable text","uncertainItems":["unclear item, if any"]}.`,
                        },
                        {
                            type: "image_url",
                            image_url: {
                                url: `data:${image.mimetype};base64,${image.buffer.toString("base64")}`,
                            },
                        },
                    ],
                },
            ], {
                temperature: 0,
                maxTokens: 2000,
                model: process.env.OPENROUTER_VISION_MODEL || openRouterService_1.OPENROUTER_MODEL,
            });
            const extracted = zod_1.z.object({
                documentType: zod_1.z.string().default("Image"),
                summary: zod_1.z.string().default(""),
                extractedText: zod_1.z.string().default(""),
                uncertainItems: zod_1.z.array(zod_1.z.string()).default([]),
            }).parse(parseJsonResponse(result.text));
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
                    : (0, aiUsageService_1.estimateCostUsd)(result.model, inputTokens, outputTokens),
                costUsdEstimated: typeof reportedCost !== "number",
            };
            reply = [
                `**Document type:** ${extracted.documentType}`,
                extracted.summary,
                extracted.extractedText ? `**Extracted information:**\n${extracted.extractedText}` : "",
                extracted.uncertainItems.length
                    ? `**Please review these unclear items:**\n${extracted.uncertainItems.map((item) => `- ${item}`).join("\n")}`
                    : "",
            ].filter(Boolean).join("\n\n");
            task = { intent: "DOCUMENT_EXTRACTION", status: "REVIEW_REQUIRED", ...extracted };
        }
        else if (files.length) {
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
        }
        else {
            const history = await prisma_1.prisma.aiConversationMessage.findMany({
                where: { conversationId: conversation.id },
                orderBy: { createdAt: "asc" },
                take: 30,
            });
            const result = await (0, openRouterService_1.callOpenRouter)([
                {
                    role: "system",
                    content: "You are Ask Edufy AI, an authenticated SmartEdufy school assistant. Use concise, accurate, professional answers. Never invent school records or statistics. Route users to existing SmartEdufy capabilities when appropriate.",
                },
                ...history.map((message) => ({
                    role: message.role === "assistant" ? "assistant" : "user",
                    content: message.content,
                })),
                { role: "user", content: parsed.data.message },
            ], { temperature: 0.2, maxTokens: 1200, model: process.env.OPENROUTER_GENERAL_MODEL || openRouterService_1.OPENROUTER_MODEL });
            reply = result.text || "I could not generate a response. Please try again.";
            const inputTokens = result.usage?.prompt_tokens || 0;
            const outputTokens = result.usage?.completion_tokens || 0;
            const reportedCost = result.usage?.cost;
            const costUsd = typeof reportedCost === "number"
                ? reportedCost
                : (0, aiUsageService_1.estimateCostUsd)(result.model, inputTokens, outputTokens);
            usage = {
                model: result.model,
                generationId: result.id,
                inputTokens,
                outputTokens,
                costUsd,
                costUsdEstimated: typeof reportedCost !== "number",
            };
        }
        await prisma_1.prisma.aiConversationMessage.createMany({
            data: [
                {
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
                {
                    conversationId: conversation.id,
                    role: "assistant",
                    content: reply,
                    task,
                    status: "SUCCESS",
                },
            ],
        });
        await prisma_1.prisma.aiConversation.update({
            where: { id: conversation.id },
            data: { updatedAt: new Date() },
        });
        const tokenPrice = await (0, platformSettingsService_1.getTokenPrice)();
        await gate.charge();
        await (0, aiUsageService_1.logAiUsage)({
            schoolId,
            userId,
            operation: task.intent === "RESULT_SCANNER"
                ? "RESULT_SCAN"
                : task.intent === "DOCUMENT_EXTRACTION"
                    ? "IMAGE_DATA_EXTRACTION"
                    : "ASK_EDUFY_CHAT",
            provider: "openrouter",
            model: usage?.model || openRouterService_1.OPENROUTER_MODEL,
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
            reply,
            intent,
            task,
        });
    }
    catch (err) {
        if (gate)
            await gate.release().catch(() => undefined);
        if (err instanceof tokenWalletService_1.InsufficientBalanceError)
            return res.status(402).json({ error: err.message, required: err.required, balance: err.available });
        await (0, aiUsageService_1.logAiUsage)({
            schoolId,
            userId,
            operation: "ASK_EDUFY_CHAT",
            provider: "openrouter",
            model: openRouterService_1.OPENROUTER_MODEL,
            status: "FAILED",
            processingMs: Date.now() - started,
            errorMessage: err.message,
        });
        res.status(err.status || 500).json({ error: err.message || "Edufy AI request failed." });
    }
});
exports.default = router;

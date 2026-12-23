"use strict";
var __createBinding = (this && this.__createBinding) || (Object.create ? (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    var desc = Object.getOwnPropertyDescriptor(m, k);
    if (!desc || ("get" in desc ? !m.__esModule : desc.writable || desc.configurable)) {
      desc = { enumerable: true, get: function() { return m[k]; } };
    }
    Object.defineProperty(o, k2, desc);
}) : (function(o, m, k, k2) {
    if (k2 === undefined) k2 = k;
    o[k2] = m[k];
}));
var __setModuleDefault = (this && this.__setModuleDefault) || (Object.create ? (function(o, v) {
    Object.defineProperty(o, "default", { enumerable: true, value: v });
}) : function(o, v) {
    o["default"] = v;
});
var __importStar = (this && this.__importStar) || (function () {
    var ownKeys = function(o) {
        ownKeys = Object.getOwnPropertyNames || function (o) {
            var ar = [];
            for (var k in o) if (Object.prototype.hasOwnProperty.call(o, k)) ar[ar.length] = k;
            return ar;
        };
        return ownKeys(o);
    };
    return function (mod) {
        if (mod && mod.__esModule) return mod;
        var result = {};
        if (mod != null) for (var k = ownKeys(mod), i = 0; i < k.length; i++) if (k[i] !== "default") __createBinding(result, mod, k[i]);
        __setModuleDefault(result, mod);
        return result;
    };
})();
Object.defineProperty(exports, "__esModule", { value: true });
exports.RESULT_SCAN_MODEL = void 0;
exports.extractResultSheet = extractResultSheet;
// AI vision service — extracts structured data from result-sheet photos.
// Uses OpenRouter with a vision model that handles printed and handwritten entries.
// Camera-photo friendly: images are auto-rotated (EXIF), downscaled, deskewed
// contrast-boosted before being sent so dim/tilted/low-res phone captures still
// extract properly. PDFs are rasterised page-by-page. A retry pass with a
// stronger corrective prompt runs when the first pass returns few/blank rows.
const openRouterService_1 = require("./openRouterService");
const pdfUtils_1 = require("./pdfUtils");
const PROMPT = `You are an expert OCR assistant for school result entry sheets.
The image is a photo or scan of a result/CA entry sheet (possibly handwritten, possibly photographed at an angle from a phone camera).

Rules:
- Recognize handwriting: read messy/curvy handwritten digits and names carefully.
- The photo may be rotated, dim, blurry or skewed. Mentally correct the orientation before reading. Read marks in every row of the table, INCLUDING rows near the edges of the frame.
- Column names may vary: "1CA", "CA1", "1st CA", "Test 1", "Assignment" -> ca1. Same idea for ca2, ca3. "Exam", "Exam Score", "70" -> exam. "Total" -> total.
- Blank or unreadable cells: use null for that field.
- Clamp each mark between 0 and 100.
- If a name is partly unreadable, transcribe your best reading and set confidence to "low".
- Use "high" confidence when the handwriting/print is clear, "medium" when slightly unclear, "low" when guessing.
- Do NOT invent students that are not on the sheet. Return an empty list if none.
- admissionNumber may be present in an "Adm No" / "Reg No" column; null if absent.
- If the sheet shows WHICH SUBJECT it is for (header, title, letterhead line like "Subject: Biology", or a marking-scheme heading), put it in "subject" (proper English name, null if absent).
- If a CLASS / ARM label is visible (e.g. "JSS 1A", "SS2 Science", "Primary 5"), put it in "classLabel", otherwise null. Also extract the TERM ("First Term" etc.) when present.

Respond with ONLY valid JSON matching exactly this schema (no markdown, no commentary):
{"subject":string|null,"classLabel":string|null,"term":string|null,"students":[{"name":string,"admissionNumber":string|null,"ca1":number|null,"ca2":number|null,"ca3":number|null,"exam":number|null,"total":number|null,"confidence":"high"|"medium"|"low"}]}`;
const RETRY_PROMPT = `${PROMPT}

IMPORTANT — CORRECTIVE PASS: the previous reading found too few usable rows.
Look again at the ENTIRE image carefully:
- Check for additional rows cut off at the top/bottom or covered by shadows/glare.
- Re-read faint pencil marks and odd-looking handwriting; a mark of "0" is valid.
- Do not merge rows or skip rows with blank name cells — transcribe what is written.`;
/** Pre-process a photo for the vision model: auto-rotate via EXIF, downscale,
 *  normalise contrast (linear stretch) so dim camera shots read reliably. */
async function preprocessImage(buffer) {
    try {
        const sharp = (await Promise.resolve().then(() => __importStar(require("sharp")))).default;
        return await sharp(buffer)
            .rotate() // honour EXIF orientation from phone cameras
            .resize({
            width: 1600,
            height: 1600,
            fit: "inside",
            withoutEnlargement: true,
        })
            .normalise() // stretch contrast — rescues dim/low-contrast photos
            .sharpen()
            .jpeg({ quality: 90 })
            .toBuffer();
    }
    catch {
        return buffer; // sharp unavailable/malformed input — send the original
    }
}
async function callVision(prompt, dataUrls) {
    const { text, model, usage } = await (0, openRouterService_1.callOpenRouter)([
        {
            role: "user",
            content: [
                { type: "text", text: prompt },
                ...dataUrls.map((url) => ({
                    type: "image_url",
                    image_url: { url },
                })),
            ],
        },
    ], { temperature: 0 });
    if (!text) {
        throw Object.assign(new Error("AI returned no readable content for this image."), { status: 422 });
    }
    let parsed;
    try {
        parsed = JSON.parse(text);
    }
    catch {
        // Tolerate models that wrap JSON in ```json fences despite responseMimeType
        const match = text.match(/\{[\s\S]*\}/);
        if (!match)
            throw Object.assign(new Error("AI response was not valid JSON."), {
                status: 422,
            });
        parsed = JSON.parse(match[0]);
    }
    return {
        students: Array.isArray(parsed?.students) ? parsed.students : [],
        context: {
            subject: typeof parsed?.subject === "string" && parsed.subject.trim() ? parsed.subject.trim() : null,
            classLabel: typeof parsed?.classLabel === "string" && parsed.classLabel.trim() ? parsed.classLabel.trim() : null,
            term: typeof parsed?.term === "string" && parsed.term.trim() ? parsed.term.trim() : null,
        },
        usage: usage || {},
        model,
    };
}
function mapStudents(raw) {
    return raw
        .filter((s) => s && typeof s.name === "string" && s.name.trim())
        .map((s) => ({
        name: String(s.name).trim(),
        admissionNumber: s.admissionNumber
            ? String(s.admissionNumber).trim()
            : null,
        ca1: clampNullable(s.ca1),
        ca2: clampNullable(s.ca2),
        ca3: clampNullable(s.ca3),
        exam: clampNullable(s.exam),
        total: clampNullable(s.total),
        confidence: ["high", "medium", "low"].includes(s.confidence)
            ? s.confidence
            : "medium",
    }));
}
/** A reading is "usable" when it has at least one student with a mark or a
 *  name that isn't just noise. Used to decide whether to run the retry pass. */
function usable(students) {
    return (students.length > 0 &&
        students.some((s) => s.ca1 !== null || s.ca2 !== null || s.ca3 !== null || s.exam !== null));
}
async function extractResultSheet(buffer, mimeType) {
    // Build the image payload: PDFs get rasterised to page PNGs; camera photos
    // get EXIF-rotation + downscale + contrast normalisation + sharpening.
    let dataUrls;
    if (mimeType === "application/pdf") {
        const pages = await (0, pdfUtils_1.documentToPageImages)(buffer, mimeType);
        dataUrls = pages.map((p) => `data:${p.mimeType};base64,${p.base64}`);
    }
    else {
        const processed = await preprocessImage(buffer);
        dataUrls = [`data:image/jpeg;base64,${processed.toString("base64")}`];
    }
    let result = await callVision(PROMPT, dataUrls);
    let students = mapStudents(result.students);
    let context = result.context;
    // Retry once with a stronger corrective prompt when the first pass found
    // too little (common with dark/tilted camera captures).
    if (!usable(students)) {
        try {
            const retry = await callVision(RETRY_PROMPT, dataUrls);
            const retryStudents = mapStudents(retry.students);
            if (retryStudents.length > students.length) {
                students = retryStudents;
                context = { ...context, ...Object.fromEntries(Object.entries(retry.context).filter(([, v]) => v)) };
            }
            result = { ...result, usage: retry.usage, model: retry.model };
        }
        catch {
            // keep the first-pass result if the retry fails
        }
    }
    return { students, context };
}
function clampNullable(v) {
    if (v === null || v === undefined || v === "")
        return null;
    const n = Number(v);
    if (!Number.isFinite(n))
        return null;
    return Math.max(0, Math.min(100, Math.round(n)));
}
exports.RESULT_SCAN_MODEL = openRouterService_1.OPENROUTER_MODEL;

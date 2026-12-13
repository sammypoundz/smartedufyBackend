// AI vision service — extracts structured data from result-sheet photos.
// Uses OpenRouter with a vision model that handles printed and handwritten entries.
// Camera-photo friendly: images are auto-rotated (EXIF), downscaled, deskewed
// contrast-boosted before being sent so dim/tilted/low-res phone captures still
// extract properly. PDFs are rasterised page-by-page. A retry pass with a
// stronger corrective prompt runs when the first pass returns few/blank rows.
import { callOpenRouter, OPENROUTER_MODEL } from "./openRouterService";
import { documentToPageImages } from "./pdfUtils";

export interface ExtractedStudentMark {
  name: string;
  admissionNumber?: string | null;
  ca1?: number | null;
  ca2?: number | null;
  ca3?: number | null;
  exam?: number | null;
  total?: number | null;
  confidence: "high" | "medium" | "low";
}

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

Respond with ONLY valid JSON matching exactly this schema (no markdown, no commentary):
{"students":[{"name":string,"admissionNumber":string|null,"ca1":number|null,"ca2":number|null,"ca3":number|null,"exam":number|null,"total":number|null,"confidence":"high"|"medium"|"low"}]}`;

const RETRY_PROMPT = `${PROMPT}

IMPORTANT — CORRECTIVE PASS: the previous reading found too few usable rows.
Look again at the ENTIRE image carefully:
- Check for additional rows cut off at the top/bottom or covered by shadows/glare.
- Re-read faint pencil marks and odd-looking handwriting; a mark of "0" is valid.
- Do not merge rows or skip rows with blank name cells — transcribe what is written.`;

/** Pre-process a photo for the vision model: auto-rotate via EXIF, downscale,
 *  normalise contrast (linear stretch) so dim camera shots read reliably. */
async function preprocessImage(buffer: Buffer): Promise<Buffer> {
  try {
    const sharp = (await import("sharp")).default;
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
  } catch {
    return buffer; // sharp unavailable/malformed input — send the original
  }
}

interface VisionUsage {
  prompt_tokens?: number;
  completion_tokens?: number;
  cost?: number;
}

async function callVision(
  prompt: string,
  dataUrls: string[],
): Promise<{ students: any[]; usage: VisionUsage; model: string }> {
  const { text, model, usage } = await callOpenRouter(
    [
      {
        role: "user",
        content: [
          { type: "text", text: prompt },
          ...dataUrls.map((url) => ({
            type: "image_url" as const,
            image_url: { url },
          })),
        ],
      },
    ],
    { temperature: 0 },
  );
  if (!text) {
    throw Object.assign(
      new Error("AI returned no readable content for this image."),
      { status: 422 },
    );
  }

  let parsed: any;
  try {
    parsed = JSON.parse(text);
  } catch {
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
    usage: (usage as any) || {},
    model,
  };
}

function mapStudents(raw: any[]): ExtractedStudentMark[] {
  return raw
    .filter((s: any) => s && typeof s.name === "string" && s.name.trim())
    .map((s: any) => ({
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
function usable(students: ExtractedStudentMark[]): boolean {
  return (
    students.length > 0 &&
    students.some(
      (s) =>
        s.ca1 !== null || s.ca2 !== null || s.ca3 !== null || s.exam !== null,
    )
  );
}

export async function extractResultSheet(
  buffer: Buffer,
  mimeType: string,
): Promise<ExtractedStudentMark[]> {
  // Build the image payload: PDFs get rasterised to page PNGs; camera photos
  // get EXIF-rotation + downscale + contrast normalisation + sharpening.
  let dataUrls: string[];
  if (mimeType === "application/pdf") {
    const pages = await documentToPageImages(buffer, mimeType);
    dataUrls = pages.map((p) => `data:${p.mimeType};base64,${p.base64}`);
  } else {
    const processed = await preprocessImage(buffer);
    dataUrls = [`data:image/jpeg;base64,${processed.toString("base64")}`];
  }

  let result = await callVision(PROMPT, dataUrls);
  let students = mapStudents(result.students);

  // Retry once with a stronger corrective prompt when the first pass found
  // too little (common with dark/tilted camera captures).
  if (!usable(students)) {
    try {
      const retry = await callVision(RETRY_PROMPT, dataUrls);
      const retryStudents = mapStudents(retry.students);
      if (retryStudents.length > students.length) students = retryStudents;
      result = { ...result, usage: retry.usage, model: retry.model };
    } catch {
      // keep the first-pass result if the retry fails
    }
  }

  // AI usage is logged by the route (it needs the school/tenant ids) — the
  // caller receives just the structured rows.
  return students;
}

function clampNullable(v: any): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  if (!Number.isFinite(n)) return null;
  return Math.max(0, Math.min(100, Math.round(n)));
}

export const RESULT_SCAN_MODEL = OPENROUTER_MODEL;

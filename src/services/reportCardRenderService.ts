// Report card rendering engine.
//
// 1. buildTemplateData — collects a student's real academic data from the
//    existing SmartEdufy models and produces the fixed placeholder schema.
// 2. renderHtml       — binds the data into the approved HTML/CSS template
//    (dynamic rows cloned from the AI-generated prototype row; sanitised).
// 3. renderPdf        — Puppeteer renders the bound HTML to a PDF matching the
//    template's page configuration (A4/letter, portrait/landscape, margins).
//
// No arbitrary DB access: only the fixed schema placeholders are bound.

import prisma from "../config/prisma";
import type puppeteer from "puppeteer";
import { homedir } from "os";
import path from "path";
import fs from "fs";
import { uploadBuffer } from "./cloudinaryStorage";
import {
  type ReportCardDefaults,
  sanitizeTemplateHtml,
  sanitizeTemplateCss,
} from "./reportTemplateService";
import { DEFAULT_REPORT_CARD_DEFAULTS } from "./defaultReportTemplateService";

const REPORT_CARD_DIR = "uploads/report-cards";
if (!fs.existsSync(REPORT_CARD_DIR))
  fs.mkdirSync(REPORT_CARD_DIR, { recursive: true });

export const DEFAULT_STUDENT_AVATAR =
  "data:image/svg+xml;base64,PHN2ZyB4bWxucz0iaHR0cDovL3d3dy53My5vcmcvMjAwMC9zdmciIHdpZHRoPSIxMjAiIGhlaWdodD0iMTIwIiB2aWV3Qm94PSIwIDAgMTIwIDEyMCI+PHJlY3Qgd2lkdGg9IjEyMCIgaGVpZ2h0PSIxMjAiIGZpbGw9IiNmM2Y0ZjYiLz48Y2lyY2xlIGN4PSI2MCIgY3k9IjQzIiByPSIyMiIgZmlsbD0iIzljYTNhZiIvPjxwYXRoIGQ9Ik0xOCAxMTJjNC0yNyAyMC00MyA0Mi00M3MzOCAxNiA0MiA0MyIgZmlsbD0iIzljYTNhZiIvPjwvc3ZnPg==";

// ------------------------- Template data builder -------------------------

export interface ReportTemplateData {
  school: {
    name: string;
    logoUrl: string;
    address: string;
    phone: string;
    email: string;
  };
  student: {
    name: string;
    admissionNumber: string;
    photoUrl: string;
    gender: string;
    className: string;
    armName: string;
  };
  session: { year: string };
  term: { name: string; nextTermBegins: string };
  attendance: {
    present: number;
    absent: number;
    total: number;
    percentage: string;
  };
  results: {
    rows: Array<{
      subject: string;
      ca: string;
      exam: string;
      total: string;
      average: string;
      grade: string;
      remark: string;
      // Score-sheet style aliases (single-subject register templates):
      sn: string;
      studentName: string;
      ca1: string;
      ca2: string;
      ca3: string;
      position: string;
      lowestInClass: string;
      highestInClass: string;
      classAverage: string;
    }>;
    subjectCount: number;
    totalScore: string;
    average: string;
    overallGrade: string;
    position: string;
    studentCount: string;
    highestAverage: string;
    lowestAverage: string;
    classAverage: string;
    /** Comma-separated subject names, e.g. for a "Subjects:" footer line. */
    subjectList: string;
  };
  remarks: { teacherName: string; teacher: string; principalName: string; principal: string };
  signatures: { teacher: string; principal: string; stamp: string };
  grade: { details: string };
  generated: { date: string };
}

export function parseReportCardDefaults(
  value: string | null | undefined,
): ReportCardDefaults {
  if (!value) return { ...DEFAULT_REPORT_CARD_DEFAULTS };
  const parsed: unknown = JSON.parse(value);
  if (!parsed || typeof parsed !== "object" || Array.isArray(parsed))
    throw new Error("Invalid report-card defaults");
  const defaults = parsed as Partial<ReportCardDefaults>;
  return {
    formTeacherName: typeof defaults.formTeacherName === "string" ? defaults.formTeacherName : "",
    teacherRemark: typeof defaults.teacherRemark === "string" ? defaults.teacherRemark : "",
    principalName: typeof defaults.principalName === "string" ? defaults.principalName : "",
    principalRemark: typeof defaults.principalRemark === "string" ? defaults.principalRemark : "",
    principalSignature: typeof defaults.principalSignature === "string" ? defaults.principalSignature : "",
    nextTermBegins: typeof defaults.nextTermBegins === "string" ? defaults.nextTermBegins : "",
  };
}

const esc = (v: unknown) =>
  String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");

function renderPrincipalSignature(value: unknown, insideTag: boolean): string {
  const signature = String(value ?? "");
  if (insideTag) return esc(signature);
  if (!/^https:\/\/res\.cloudinary\.com\/[^\s"'<>]+$/i.test(signature))
    return esc(signature);
  return `<img src="${esc(signature)}" alt="Principal signature" />`;
}

/** Gather everything the template placeholders can bind to — from existing models only. */
export async function buildTemplateData(opts: {
  studentId: string;
  academicSessionId: string;
  term: string;
}, defaults: ReportCardDefaults = DEFAULT_REPORT_CARD_DEFAULTS): Promise<ReportTemplateData> {
  const student = await prisma.student.findUnique({
    where: { id: opts.studentId },
    include: {
      class: { select: { name: true, gradingScaleGroupId: true } },
      arm: {
        select: {
          letter: true,
          teacher: { select: { name: true } },
        },
      },
    },
  });
  if (!student)
    throw Object.assign(new Error("Student not found"), { status: 404 });

  const school = await prisma.school.findUnique({
    where: { id: student.schoolId },
    select: { name: true, logoUrl: true },
  });

  const session = await prisma.academicYear.findUnique({
    where: { id: opts.academicSessionId },
  });
  const reportCardDetails = await prisma.studentReportCardDetail.findUnique({
    where: {
      studentId_academicSessionId_term: {
        studentId: opts.studentId,
        academicSessionId: opts.academicSessionId,
        term: opts.term,
      },
    },
  });

  // Subject results for this student/term/session — same data source the
  // result compiler and broadsheet use.
  const results = await prisma.result.findMany({
    where: {
      studentId: opts.studentId,
      term: opts.term,
      academicYearId: opts.academicSessionId,
    },
    include: { subject: { select: { name: true } } },
    orderBy: { subjectId: "asc" },
  });

  // Grading scales for this student's class (assigned group wins, else
  // school-wide ungrouped scales). Grades are recomputed from the total at
  // render time so stale stored grade strings never show on the card.
  const classScales = await prisma.gradingScale.findMany({
    where: student.class?.gradingScaleGroupId
      ? { groupId: student.class.gradingScaleGroupId }
      : { groupId: null, schoolId: student.schoolId },
    orderBy: { minScore: "desc" },
  });
  const scaleFor = (score: number) =>
    classScales.find((s) => score >= s.minScore && score <= s.maxScore);

  const rows = results.map((r, idx) => {
    const rowIndex = idx + 1;
    const subjectName = r.subject?.name || "—";
    const ca = String(r.ca);
    const exam = String(r.exam);
    const total = String(r.total);
    const grade = scaleFor(r.total)?.grade || r.grade || "—";
    const remark = gradeRemark(r.total);
    return {
      // Canonical schema (see aiReportTemplateService.SUPPORTED_PLACEHOLDERS)
      subject: subjectName,
      ca,
      exam,
      total,
      average: total,
      grade,
      remark,
      /* Aliases for score-sheet style templates generated from a SINGLE-SUBJECT
       * register design. The AI can name columns sn/studentName/ca1/ca2; bind
       * them to the closest real data so those templates render non-empty:
       *  - sn            → 1-based serial number
       *  - studentName   → the SUBJECT's name for this row. The AI often
       *    generates score-sheet designs whose NAME column actually means
       *    "subject name" (one row per subject), and there is no separate
       *    {{row.subject}} token in those designs — so studentName binds to
       *    the subject to keep those templates meaningful.
       *  - ca1           → the CA score; ca2 → empty (single-CA data model)
       */
      sn: String(rowIndex),
      studentName: subjectName,
      ca1: String(r.ca1),
      ca2: String(r.ca2),
      ca3: String(r.ca3),
      position: "—",
      lowestInClass: "—",
      highestInClass: "—",
      classAverage: "—",
    };
  });

  const totalScore = rows.reduce((sum, r) => sum + (Number(r.total) || 0), 0);
  const subjectCount = rows.length;
  const average = subjectCount > 0 ? totalScore / subjectCount : 0;
  const automaticRemarks =
    subjectCount > 0
      ? automaticPerformanceRemarks(average, classScales)
      : { teacher: "", principal: "" };

  // Class position + size: rank students in the same arm by total score.
  let position = "—";
  let studentCount = "—";
  let highestAverage = "—";
  let lowestAverage = "—";
  let classAverage = "—";
  if (student.armId) {
    const armResults = await prisma.result.findMany({
      where: {
        armId: student.armId,
        term: opts.term,
        academicYearId: opts.academicSessionId,
      },
      select: { studentId: true, subjectId: true, total: true },
    });
    const totals = new Map<string, number>();
    const subjectScores = new Map<string, number[]>();
    for (const r of armResults)
      totals.set(r.studentId, (totals.get(r.studentId) || 0) + r.total);
    for (const r of armResults) {
      const scores = subjectScores.get(r.subjectId) || [];
      scores.push(r.total);
      subjectScores.set(r.subjectId, scores);
    }
    const ranked = [...totals.entries()].sort((a, b) => b[1] - a[1]);
    studentCount = String(ranked.length);
    const studentAverages = [...totals.values()].map((total) => subjectCount > 0 ? total / subjectCount : 0);
    if (studentAverages.length) {
      highestAverage = Math.max(...studentAverages).toFixed(1);
      lowestAverage = Math.min(...studentAverages).toFixed(1);
      classAverage = (studentAverages.reduce((sum, value) => sum + value, 0) / studentAverages.length).toFixed(1);
    }
    for (const row of rows) {
      const result = results.find((item) => item.subject?.name === row.subject);
      if (!result) continue;
      const scores = subjectScores.get(result.subjectId) || [];
      if (scores.length) {
        row.lowestInClass = String(Math.min(...scores));
        row.highestInClass = String(Math.max(...scores));
        row.classAverage = (scores.reduce((sum, value) => sum + value, 0) / scores.length).toFixed(1);
      }
    }
    const idx = ranked.findIndex(([sid]) => sid === opts.studentId);
    if (idx >= 0) position = ordinal(idx + 1);
  }

  // Attendance for the term (dates in this session).
  let present = 0,
    absent = 0;
  if (session) {
    const termName = opts.term;
    const start = session.createdAt;
    const attendance = await prisma.attendance.findMany({
      where: { studentId: opts.studentId, date: { gte: start } },
      select: { present: true, date: true },
    });
    for (const a of attendance) a.present ? present++ : absent++;
    void termName;
  }

  const overall = average > 0 ? await gradeFor(average, student.classId) : "—";
  let gradeDetails = "A1 = 75–100, B2 = 70–75, B3 = 65–70, C4 = 60–65, C5 = 55–60, C6 = 50–55, D7 = 45–50, E8 = 40–45, F9 = 0–40";
  const gradeScales = await prisma.gradingScale.findMany({
    where: student.class?.gradingScaleGroupId
      ? { groupId: student.class.gradingScaleGroupId }
      : { groupId: null },
    orderBy: { minScore: "desc" },
  });
  if (gradeScales.length) {
    gradeDetails = gradeScales
      .map((scale) => `${scale.grade} = ${scale.minScore}–${scale.maxScore}`)
      .join(", ");
  }

  const termInfo = await prisma.term.findFirst({
    where: {
      academicYearId: opts.academicSessionId,
      schoolId: student.schoolId,
      name: opts.term,
    },
  });

  return {
    school: {
      name: esc(school?.name || ""),
      logoUrl: esc(school?.logoUrl || ""),
      address: "", // school model has no address field — template keeps static text
      phone: "",
      email: "",
    },
    student: {
      name: esc(student.name),
      admissionNumber: esc(student.admissionNumber || ""),
      photoUrl: DEFAULT_STUDENT_AVATAR,
      gender: esc(student.gender),
      className: esc((student as any).class?.name || ""),
      armName: esc((student as any).arm?.letter || ""),
    },
    session: { year: esc(session?.name || "") },
    term: {
      name: esc(termInfo?.name || opts.term),
      nextTermBegins: esc(
        reportCardDetails?.nextTermBegins || defaults.nextTermBegins,
      ),
    },
    attendance: {
      present,
      absent,
      total: present + absent,
      percentage:
        present + absent > 0
          ? `${Math.round((present / (present + absent)) * 100)}%`
          : "—",
    },
    results: {
      rows,
      subjectCount,
      totalScore: String(totalScore),
      average: average.toFixed(1),
      overallGrade: overall,
      position,
      studentCount,
      highestAverage,
      lowestAverage,
      classAverage,
      // Subjects offered this term, in table order — bindable as
      // {{results.subjectList}} for templates that list them under the table.
      subjectList: rows.map((r) => r.subject).join(", "),
    },
    remarks: {
      teacherName: esc(
        reportCardDetails?.formTeacherName ||
          student.arm?.teacher?.name ||
          defaults.formTeacherName,
      ),
      teacher: esc(
        reportCardDetails?.teacherRemark ||
          defaults.teacherRemark ||
          automaticRemarks.teacher,
      ),
      principalName: esc(
        reportCardDetails?.principalName || defaults.principalName,
      ),
      principal: esc(
        reportCardDetails?.principalRemark ||
          defaults.principalRemark ||
          automaticRemarks.principal,
      ),
    },
    signatures: {
      teacher: "",
      principal:
        reportCardDetails?.principalSignature || defaults.principalSignature,
      stamp: "",
    },
    grade: { details: gradeDetails },
    generated: { date: new Date().toLocaleDateString("en-GB") },
  };
}

function ordinal(n: number): string {
  const s = ["th", "st", "nd", "rd"];
  const v = n % 100;
  return n + (s[(v - 20) % 10] || s[v] || s[0]);
}

function gradeRemark(total: number): string {
  if (total >= 75) return "Excellent";
  if (total >= 65) return "Very Good";
  if (total >= 50) return "Good";
  if (total >= 45) return "Fair";
  return "Needs improvement";
}

export function automaticPerformanceRemarks(
  average: number,
  scales: { minScore: number; maxScore: number }[],
): { teacher: string; principal: string } {
  const scaleIndex = scales.findIndex(
    (scale) => average >= scale.minScore && average <= scale.maxScore,
  );
  const position =
    scaleIndex >= 0 && scales.length > 0
      ? scaleIndex / scales.length
      : null;
  const band =
    position === null
      ? average >= 75
        ? "excellent"
        : average >= 65
          ? "good"
          : average >= 50
            ? "satisfactory"
            : "support"
      : position < 0.25
        ? "excellent"
        : position < 0.5
          ? "good"
          : position < 0.75
            ? "satisfactory"
            : "support";
  const score = `${average.toFixed(1)}%`;

  switch (band) {
    case "excellent":
      return {
        teacher: `Excellent achievement this term with an average of ${score}. Keep up the consistent effort.`,
        principal: `An excellent result this term (average: ${score}). Maintain this high standard.`,
      };
    case "good":
      return {
        teacher: `Good progress this term with an average of ${score}. Keep building on this effort.`,
        principal: `A good result this term (average: ${score}). Continue striving for improvement.`,
      };
    case "satisfactory":
      return {
        teacher: `Satisfactory progress with an average of ${score}. More regular practice will support improvement.`,
        principal: `A satisfactory result (average: ${score}). Greater consistency is encouraged next term.`,
      };
    default:
      return {
        teacher: `An average of ${score} shows more regular study and support are needed. Keep working steadily.`,
        principal: `Further improvement is needed (average: ${score}). A consistent study plan is recommended.`,
      };
  }
}

/** Grade letter via the school's grading scales (same logic as resultService.computeGrade). */
async function gradeFor(
  score: number,
  classId?: string | null,
): Promise<string> {
  let scales;
  if (classId) {
    const cls = await prisma.class.findUnique({
      where: { id: classId },
      select: { gradingScaleGroupId: true },
    });
    if (cls?.gradingScaleGroupId) {
      scales = await prisma.gradingScale.findMany({
        where: { groupId: cls.gradingScaleGroupId },
        orderBy: { minScore: "desc" },
      });
    }
  }
  if (!scales)
    scales = await prisma.gradingScale.findMany({
      where: { groupId: null },
      orderBy: { minScore: "desc" },
    });
  for (const s of scales) {
    if (score >= s.minScore && score <= s.maxScore) return s.grade;
  }
  return "—";
}

// ------------------------------ Data binding ------------------------------

/** Fill simple {{placeholders}} (everything except the dynamic-rows tokens). */
function bindSimple(html: string, data: ReportTemplateData): string {
  return html.replace(/\{\{([^}]+)\}\}/g, (match, key: string, offset: number) => {
    const k = key.trim();
    // Preserve tokens handled elsewhere:
    //  - results.rows       → the dynamic <tbody> marker (bindRows)
    //  - row.<field>        → per-subject row placeholders inside the prototype
    //                         <tr> (bindRows). CRITICAL: bindSimple must NOT
    //                         touch these — `data.row` doesn't exist, so
    //                         resolving them here would blank every cell
    //                         before the row cloner runs.
    if (k === "results.rows" || k.startsWith("row.")) return match;
    const parts = k.split(".");
    let cur: any = data;
    for (const p of parts) cur = cur?.[p];
    if (k === "signatures.principal") {
      const prefix = html.slice(0, offset);
      return renderPrincipalSignature(cur, prefix.lastIndexOf("<") > prefix.lastIndexOf(">"));
    }
    return cur === undefined || cur === null ? "" : String(cur);
  });
}

/**
 * Clone the prototype <tr> inside <tbody data-dynamic-rows="results.rows">
 * once per subject, binding row.* placeholders.
 */
function bindRows(html: string, data: ReportTemplateData): string {
  const tbodyRe =
    /<tbody[^>]*data-dynamic-rows=["']?results\.rows["']?[^>]*>([\s\S]*?)<\/tbody>/gi;
  return html.replace(tbodyRe, (_m, inner: string) => {
    const trMatch = inner.match(/<tr[\s\S]*?<\/tr>/i);
    const prototype = trMatch ? trMatch[0] : "";
    const cloned = data.results.rows
      .map((row) =>
        prototype
          .replace(/\{\{\s*row\.(\w+)\s*\}\}/g, (_mm, field: string) =>
            String((row as any)[field] ?? ""),
          )
          .replace(/\{\{results\.rows\}\}/g, ""),
      )
      .join("");
    return `<tbody>${cloned || inner.replace(/\{\{[^}]+\}\}/g, "")}</tbody>`;
  });
}

/** Produce the final, self-contained HTML document for preview or PDF. */
export function renderTemplateHtml(
  template: { htmlTemplate: string; cssTemplate: string },
  data: ReportTemplateData,
): string {
  const safeHtml = sanitizeTemplateHtml(template.htmlTemplate || "");
  const safeCss = sanitizeTemplateCss(template.cssTemplate || "");
  const bound = bindRows(bindSimple(safeHtml, data), data);
  return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { margin: 0; font-family: 'Segoe UI', Arial, Helvetica, sans-serif; }
    img { object-fit: contain; }
    ${safeCss}
    body { display: flex; flex-direction: column; align-items: center; }
    .rc-assessments, .rc-traits {
      height: auto !important;
      min-height: 220px;
      padding-bottom: 32px;
      margin-bottom: 16px;
      overflow: visible !important;
      break-inside: avoid;
      page-break-inside: avoid;
    }
    .rc-remark, .rc-signature, .rc-resumption { clear: both; }
  </style><script>
    (() => {
      const adjustDynamicSections = () => {
        document.querySelectorAll(".rc").forEach(root => {
          const sections = Array.from(root.children);
          const resultsIndex = sections.findIndex(section =>
            section.matches("table.rc-table, .rc-table") ||
            section.querySelector("table.rc-table, tbody[data-dynamic-rows='results.rows']"),
          );
          if (resultsIndex < 0) return;
          const precedingSections = [];
          for (const section of sections.slice(resultsIndex)) {
            const rect = section.getBoundingClientRect();
            if (!rect.width || !rect.height) {
              precedingSections.push(section);
              continue;
            }
            let previousBottom = rect.top;
            for (const preceding of precedingSections) {
              const previousRect = preceding.getBoundingClientRect();
              const overlapsHorizontally =
                rect.left < previousRect.right && rect.right > previousRect.left;
              if (overlapsHorizontally) {
                previousBottom = Math.max(previousBottom, previousRect.bottom);
              }
            }
            const previousSection = precedingSections[precedingSections.length - 1];
            const remarkGap =
              section.matches(".rc-remark, .rc-signature, .rc-resumption") &&
              previousSection?.matches(".rc-assessments, .rc-traits")
                ? 48
                : 0;
            const requiredTop = previousBottom + remarkGap;
            const adjustment = requiredTop - rect.top;
            if (adjustment > 0) {
              if (getComputedStyle(section).position === "absolute") {
                const currentTop = parseFloat(section.style.top);
                section.style.top = \`\${(Number.isFinite(currentTop) ? currentTop : rect.top - root.getBoundingClientRect().top) + adjustment}px\`;
              } else {
                const marginTop = parseFloat(getComputedStyle(section).marginTop) || 0;
                section.style.marginTop = \`\${marginTop + adjustment}px\`;
              }
            }
            precedingSections.push(section);
          }
        });
      };
      document.addEventListener("DOMContentLoaded", () => {
        requestAnimationFrame(() => requestAnimationFrame(adjustDynamicSections));
      }, { once: true });
      window.addEventListener("load", adjustDynamicSections, { once: true });
      window.addEventListener("report-card:layout", adjustDynamicSections);
      if (document.fonts && document.fonts.ready) {
        document.fonts.ready.then(adjustDynamicSections);
      }
    })();
  </script></head><body>${bound}</body></html>`;
}

// ------------------------------ PDF rendering ------------------------------

export interface PdfRenderResult {
  buffer: Buffer;
  fileName: string;
}

/** Render bound HTML to PDF with Puppeteer using the template's page config. */
export async function renderPdf(
  boundHtml: string,
  pageConfig: {
    size?: string;
    orientation?: string;
    marginMm?: { top: number; right: number; bottom: number; left: number };
  },
): Promise<Buffer> {
  // Puppeteer v23+ is ESM-only; this module compiles to CommonJS. A literal
  // `await import("puppeteer")` would be transpiled back into require() by
  // tsc (module: "commonjs") and crash on ESM-only packages. Build the real
  // dynamic import via Function so it survives compilation.
  const dynamicImport: (specifier: string) => Promise<any> = new Function(
    "specifier",
    "return import(specifier);",
  ) as any;
  const cacheDir =
    process.env.PUPPETEER_CACHE_DIR ||
    path.join(homedir(), ".cache", "puppeteer");
  process.env.PUPPETEER_CACHE_DIR = cacheDir;
  const puppeteer = await dynamicImport("puppeteer");
  const executablePath =
    process.env.PUPPETEER_EXECUTABLE_PATH ||
    process.env.CHROME_EXECUTABLE_PATH;
  const launchOptions = {
    headless: true as const,
    args: [
      "--no-sandbox",
      "--disable-setuid-sandbox",
      "--disable-dev-shm-usage",
    ],
    ...(executablePath ? { executablePath } : {}),
  };
  /*
   * Chrome discovery: on hosts where `npx puppeteer browsers install chrome`
   * hasn't run for the CURRENT user (e.g. Render runs as /opt/render but the
   * download landed in a different HOME during the build), puppeteer throws
   * "Could not find Chrome". Fix the underlying issue in two ways:
   *  1. package.json's build script installs Chrome into Puppeteer's cache so
   *     the browser is present in the deployed runtime.
   *  2. As a backstop, if launch fails with that error we trigger the
   *     install programmatically once and retry — self-healing deploys.
   */
  let browser;
  try {
    browser = await puppeteer.launch(launchOptions);
  } catch (err: any) {
    const msg = String(err?.message || err);
    if (!/Could not find Chrome/i.test(msg)) throw err;
    // Install Chrome for THIS user's cache, then retry the launch once.
    try {
      const { install, Browser, resolveBuildId, detectBrowserPlatform } =
        await dynamicImport("@puppeteer/browsers");
      const platform = await detectBrowserPlatform();
      const buildId = await resolveBuildId(Browser.CHROME, platform, "stable");
      await install({
        browser: Browser.CHROME,
        buildId,
        cacheDir,
      });
    } catch (installErr) {
      const installMessage = String(
        (installErr as Error)?.message || installErr,
      );
      throw new Error(
        `Chrome was not found and Puppeteer could not install it in ${cacheDir}: ${installMessage}. Install Chrome during deployment or set PUPPETEER_EXECUTABLE_PATH.`,
      );
    }
    browser = await puppeteer.launch(launchOptions);
  }
  try {
    const page = await browser.newPage();
    await page.setContent(boundHtml, {
      waitUntil: ("networkidle0" as any),
      timeout: 60_000,
    });
    await page.emulateMediaType("print");
    await page.addStyleTag({
      content:
        "@media print { html, body { margin: 0 !important; padding: 0 !important; } body { position: relative !important; } }",
    });
    await page.evaluate(async () => {
      await document.fonts.ready;
      await new Promise<void>(resolve =>
        requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
      );
      window.dispatchEvent(new Event("report-card:layout"));
    });
    const margin = pageConfig.marginMm || {
      top: 8,
      right: 8,
      bottom: 8,
      left: 8,
    };
    const landscape = pageConfig.orientation === "landscape";
    const pageWidthMm = landscape ? 297 : 210;
    const pageHeightMm = landscape ? 210 : 297;
    await page.evaluate(
      ({
        availableWidth,
        availableHeight,
        pageWidth,
        leftMargin,
      }: {
        availableWidth: number;
        availableHeight: number;
        pageWidth: number;
        leftMargin: number;
      }) => {
        const report =
          document.querySelector<HTMLElement>("body > .rc") ||
          (document.body.children.length === 1
            ? (document.body.firstElementChild as HTMLElement | null)
            : null);
        if (!report) return;
        const documentWidth = `${availableWidth}px`;
        const documentHeight = `${availableHeight}px`;
        document.documentElement.style.width = documentWidth;
        document.documentElement.style.height = documentHeight;
        document.documentElement.style.overflow = "hidden";
        document.body.style.width = documentWidth;
        document.body.style.height = documentHeight;
        document.body.style.overflow = "hidden";
        document.body.style.position = "relative";
        report.style.position = "absolute";
        report.style.top = "0";
        report.style.left = "0";
        report.style.margin = "0";
        report.style.transform = "none";
        report.style.transformOrigin = "top left";
        const rootRect = report.getBoundingClientRect();
        const contentRects = [
          rootRect,
          ...Array.from(report.querySelectorAll<HTMLElement>("*"))
            .filter(element => element.getClientRects().length > 0)
            .map(element => element.getBoundingClientRect()),
        ];
        const contentLeft = Math.min(
          0,
          ...contentRects.map(rect => rect.left - rootRect.left),
        );
        const contentRight = Math.max(
          report.offsetWidth,
          report.scrollWidth,
          ...contentRects.map(rect => rect.right - rootRect.left),
        );
        const contentWidth = contentRight - contentLeft;
        const height = Math.max(report.scrollHeight, report.offsetHeight);
        const scale = Math.min(
          1,
          availableWidth / contentWidth,
          availableHeight / height,
        );
        const appliedScale = scale * 0.995;
        report.style.left = `${pageWidth / 2 - leftMargin - ((contentLeft + contentRight) * appliedScale) / 2}px`;
        report.style.transform = `scale(${appliedScale})`;
      },
      {
        availableWidth:
          ((pageWidthMm - margin.left - margin.right) * 96) / 25.4,
        availableHeight:
          ((pageHeightMm - margin.top - margin.bottom) * 96) / 25.4,
        pageWidth: (pageWidthMm * 96) / 25.4,
        leftMargin: (margin.left * 96) / 25.4,
      },
    );
    const pdf = await page.pdf({
      format: (pageConfig.size as any) || "A4",
      landscape,
      printBackground: true,
      margin: {
        top: `${margin.top}mm`,
        right: `${margin.right}mm`,
        bottom: `${margin.bottom}mm`,
        left: `${margin.left}mm`,
      },
    });
    return Buffer.from(pdf);
  } finally {
    await browser.close();
  }
}

/** Full pipeline: data → bound HTML → PDF saved under uploads/report-cards. */
export async function generateReportCardPdf(opts: {
  template: {
    id: string;
    version: number;
    htmlTemplate: string;
    cssTemplate: string;
    pageConfigurations: string | null;
    reportCardDefaults?: string | null;
  };
  studentId: string;
  academicSessionId: string;
  term: string;
  classId: string;
}): Promise<{ fileUrl: string; data: ReportTemplateData; boundHtml: string }> {
  const data = await buildTemplateData({
    studentId: opts.studentId,
    academicSessionId: opts.academicSessionId,
    term: opts.term,
  }, parseReportCardDefaults(opts.template.reportCardDefaults));
  const boundHtml = renderTemplateHtml(opts.template, data);
  let pageConfig: any = {};
  try {
    pageConfig = JSON.parse(opts.template.pageConfigurations || "{}");
  } catch {
    /* default */
  }

  const buffer = await renderPdf(boundHtml, pageConfig);

  // Store the rendered PDF in Cloudinary (Render's disk is ephemeral).
  const stored = await uploadBuffer(Buffer.from(buffer as unknown as Uint8Array), {
    folder: "report-cards",
    resourceType: "raw",
  });

  return {
    fileUrl: stored.url,
    data,
    boundHtml,
  };
}

"use strict";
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
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.buildTemplateData = buildTemplateData;
exports.renderTemplateHtml = renderTemplateHtml;
exports.renderPdf = renderPdf;
exports.generateReportCardPdf = generateReportCardPdf;
const prisma_1 = __importDefault(require("../config/prisma"));
const os_1 = require("os");
const path_1 = __importDefault(require("path"));
const fs_1 = __importDefault(require("fs"));
const cloudinaryStorage_1 = require("./cloudinaryStorage");
const reportTemplateService_1 = require("./reportTemplateService");
const REPORT_CARD_DIR = "uploads/report-cards";
if (!fs_1.default.existsSync(REPORT_CARD_DIR))
    fs_1.default.mkdirSync(REPORT_CARD_DIR, { recursive: true });
const esc = (v) => String(v ?? "")
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;");
/** Gather everything the template placeholders can bind to — from existing models only. */
async function buildTemplateData(opts) {
    const student = await prisma_1.default.student.findUnique({
        where: { id: opts.studentId },
        include: {
            class: { select: { name: true, gradingScaleGroupId: true } },
            arm: { select: { letter: true } },
        },
    });
    if (!student)
        throw Object.assign(new Error("Student not found"), { status: 404 });
    const school = await prisma_1.default.school.findUnique({
        where: { id: student.schoolId },
        select: { name: true, logoUrl: true },
    });
    const session = await prisma_1.default.academicYear.findUnique({
        where: { id: opts.academicSessionId },
    });
    // Subject results for this student/term/session — same data source the
    // result compiler and broadsheet use.
    const results = await prisma_1.default.result.findMany({
        where: {
            studentId: opts.studentId,
            term: opts.term,
            academicYearId: opts.academicSessionId,
        },
        include: { subject: { select: { name: true } } },
        orderBy: { subjectId: "asc" },
    });
    const rows = results.map((r, idx) => {
        const rowIndex = idx + 1;
        const subjectName = r.subject?.name || "—";
        const ca = String(r.ca);
        const exam = String(r.exam);
        const total = String(r.total);
        const grade = r.grade || "—";
        const remark = gradeRemark(r.total);
        return {
            // Canonical schema (see aiReportTemplateService.SUPPORTED_PLACEHOLDERS)
            subject: subjectName,
            ca,
            exam,
            total,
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
    // Class position + size: rank students in the same arm by total score.
    let position = "—";
    let studentCount = "—";
    let highestAverage = "—";
    let lowestAverage = "—";
    let classAverage = "—";
    if (student.armId) {
        const armResults = await prisma_1.default.result.findMany({
            where: {
                armId: student.armId,
                term: opts.term,
                academicYearId: opts.academicSessionId,
            },
            select: { studentId: true, subjectId: true, total: true },
        });
        const totals = new Map();
        const subjectScores = new Map();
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
            if (!result)
                continue;
            const scores = subjectScores.get(result.subjectId) || [];
            if (scores.length) {
                row.lowestInClass = String(Math.min(...scores));
                row.highestInClass = String(Math.max(...scores));
                row.classAverage = (scores.reduce((sum, value) => sum + value, 0) / scores.length).toFixed(1);
            }
        }
        const idx = ranked.findIndex(([sid]) => sid === opts.studentId);
        if (idx >= 0)
            position = ordinal(idx + 1);
    }
    // Attendance for the term (dates in this session).
    let present = 0, absent = 0;
    if (session) {
        const termName = opts.term;
        const start = session.createdAt;
        const attendance = await prisma_1.default.attendance.findMany({
            where: { studentId: opts.studentId, date: { gte: start } },
            select: { present: true, date: true },
        });
        for (const a of attendance)
            a.present ? present++ : absent++;
        void termName;
    }
    const overall = average > 0 ? await gradeFor(average, student.classId) : "—";
    let gradeDetails = "A1 = 75–100, B2 = 70–75, B3 = 65–70, C4 = 60–65, C5 = 55–60, C6 = 50–55, D7 = 45–50, E8 = 40–45, F9 = 0–40";
    const gradeScales = await prisma_1.default.gradingScale.findMany({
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
    const termInfo = await prisma_1.default.term.findFirst({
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
            photoUrl: "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='120' height='120' viewBox='0 0 120 120'%3E%3Crect width='120' height='120' fill='%23f3f4f6'/%3E%3Ccircle cx='60' cy='43' r='22' fill='%239ca3af'/%3E%3Cpath d='M18 112c4-27 20-43 42-43s38 16 42 43' fill='%239ca3af'/%3E%3C/svg%3E",
            gender: esc(student.gender),
            className: esc(student.class?.name || ""),
            armName: esc(student.arm?.letter || ""),
        },
        session: { year: esc(session?.name || "") },
        term: { name: esc(termInfo?.name || opts.term), nextTermBegins: "" },
        attendance: {
            present,
            absent,
            total: present + absent,
            percentage: present + absent > 0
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
        remarks: { teacherName: "", teacher: "", principalName: "", principal: "" },
        signatures: { teacher: "", principal: "", stamp: "" },
        grade: { details: gradeDetails },
        generated: { date: new Date().toLocaleDateString("en-GB") },
    };
}
function ordinal(n) {
    const s = ["th", "st", "nd", "rd"];
    const v = n % 100;
    return n + (s[(v - 20) % 10] || s[v] || s[0]);
}
function gradeRemark(total) {
    if (total >= 75)
        return "Excellent";
    if (total >= 65)
        return "Very Good";
    if (total >= 50)
        return "Good";
    if (total >= 45)
        return "Fair";
    return "Needs improvement";
}
/** Grade letter via the school's grading scales (same logic as resultService.computeGrade). */
async function gradeFor(score, classId) {
    let scales;
    if (classId) {
        const cls = await prisma_1.default.class.findUnique({
            where: { id: classId },
            select: { gradingScaleGroupId: true },
        });
        if (cls?.gradingScaleGroupId) {
            scales = await prisma_1.default.gradingScale.findMany({
                where: { groupId: cls.gradingScaleGroupId },
                orderBy: { minScore: "desc" },
            });
        }
    }
    if (!scales)
        scales = await prisma_1.default.gradingScale.findMany({
            where: { groupId: null },
            orderBy: { minScore: "desc" },
        });
    for (const s of scales) {
        if (score >= s.minScore && score <= s.maxScore)
            return s.grade;
    }
    return "—";
}
// ------------------------------ Data binding ------------------------------
/** Fill simple {{placeholders}} (everything except the dynamic-rows tokens). */
function bindSimple(html, data) {
    return html.replace(/\{\{([^}]+)\}\}/g, (match, key) => {
        const k = key.trim();
        // Preserve tokens handled elsewhere:
        //  - results.rows       → the dynamic <tbody> marker (bindRows)
        //  - row.<field>        → per-subject row placeholders inside the prototype
        //                         <tr> (bindRows). CRITICAL: bindSimple must NOT
        //                         touch these — `data.row` doesn't exist, so
        //                         resolving them here would blank every cell
        //                         before the row cloner runs.
        if (k === "results.rows" || k.startsWith("row."))
            return match;
        const parts = k.split(".");
        let cur = data;
        for (const p of parts)
            cur = cur?.[p];
        return cur === undefined || cur === null ? "" : String(cur);
    });
}
/**
 * Clone the prototype <tr> inside <tbody data-dynamic-rows="results.rows">
 * once per subject, binding row.* placeholders.
 */
function bindRows(html, data) {
    const tbodyRe = /<tbody[^>]*data-dynamic-rows=["']?results\.rows["']?[^>]*>([\s\S]*?)<\/tbody>/gi;
    return html.replace(tbodyRe, (_m, inner) => {
        const trMatch = inner.match(/<tr[\s\S]*?<\/tr>/i);
        const prototype = trMatch ? trMatch[0] : "";
        const cloned = data.results.rows
            .map((row) => prototype
            .replace(/\{\{\s*row\.(\w+)\s*\}\}/g, (_mm, field) => String(row[field] ?? ""))
            .replace(/\{\{results\.rows\}\}/g, ""))
            .join("");
        return `<tbody>${cloned || inner.replace(/\{\{[^}]+\}\}/g, "")}</tbody>`;
    });
}
/** Produce the final, self-contained HTML document for preview or PDF. */
function renderTemplateHtml(template, data) {
    const safeHtml = (0, reportTemplateService_1.sanitizeTemplateHtml)(template.htmlTemplate || "");
    const safeCss = (0, reportTemplateService_1.sanitizeTemplateCss)(template.cssTemplate || "");
    const bound = bindRows(bindSimple(safeHtml, data), data);
    return `<!DOCTYPE html><html><head><meta charset="utf-8"><style>
    * { box-sizing: border-box; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    body { margin: 0; font-family: 'Segoe UI', Arial, Helvetica, sans-serif; }
    img { object-fit: contain; }
    ${safeCss}
  </style></head><body>${bound}</body></html>`;
}
/** Render bound HTML to PDF with Puppeteer using the template's page config. */
async function renderPdf(boundHtml, pageConfig) {
    // Puppeteer v23+ is ESM-only; this module compiles to CommonJS. A literal
    // `await import("puppeteer")` would be transpiled back into require() by
    // tsc (module: "commonjs") and crash on ESM-only packages. Build the real
    // dynamic import via Function so it survives compilation.
    const dynamicImport = new Function("specifier", "return import(specifier);");
    const cacheDir = process.env.PUPPETEER_CACHE_DIR ||
        path_1.default.join((0, os_1.homedir)(), ".cache", "puppeteer");
    process.env.PUPPETEER_CACHE_DIR = cacheDir;
    const puppeteer = await dynamicImport("puppeteer");
    const executablePath = process.env.PUPPETEER_EXECUTABLE_PATH ||
        process.env.CHROME_EXECUTABLE_PATH;
    const launchOptions = {
        headless: true,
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
    }
    catch (err) {
        const msg = String(err?.message || err);
        if (!/Could not find Chrome/i.test(msg))
            throw err;
        // Install Chrome for THIS user's cache, then retry the launch once.
        try {
            const { install, Browser, resolveBuildId, detectBrowserPlatform } = await dynamicImport("@puppeteer/browsers");
            const platform = await detectBrowserPlatform();
            const buildId = await resolveBuildId(Browser.CHROME, platform, "stable");
            await install({
                browser: Browser.CHROME,
                buildId,
                cacheDir,
            });
        }
        catch (installErr) {
            const installMessage = String(installErr?.message || installErr);
            throw new Error(`Chrome was not found and Puppeteer could not install it in ${cacheDir}: ${installMessage}. Install Chrome during deployment or set PUPPETEER_EXECUTABLE_PATH.`);
        }
        browser = await puppeteer.launch(launchOptions);
    }
    try {
        const page = await browser.newPage();
        await page.setContent(boundHtml, {
            waitUntil: "networkidle0",
            timeout: 60000,
        });
        await page.emulateMediaType("print");
        await page.addStyleTag({
            content: "@media print { html, body { margin: 0 !important; padding: 0 !important; } body { position: relative !important; } }",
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
        await page.evaluate(({ availableWidth, availableHeight, }) => {
            const report = document.querySelector("body > .rc") ||
                (document.body.children.length === 1
                    ? document.body.firstElementChild
                    : null);
            if (!report)
                return;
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
            report.style.transformOrigin = "top left";
            const width = Math.max(report.scrollWidth, report.offsetWidth);
            const height = Math.max(report.scrollHeight, report.offsetHeight);
            const scale = Math.min(1, availableWidth / width, availableHeight / height);
            report.style.transform = `scale(${scale * 0.995})`;
        }, {
            availableWidth: ((pageWidthMm - margin.left - margin.right) * 96) / 25.4,
            availableHeight: ((pageHeightMm - margin.top - margin.bottom) * 96) / 25.4,
        });
        const pdf = await page.pdf({
            format: pageConfig.size || "A4",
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
    }
    finally {
        await browser.close();
    }
}
/** Full pipeline: data → bound HTML → PDF saved under uploads/report-cards. */
async function generateReportCardPdf(opts) {
    const data = await buildTemplateData({
        studentId: opts.studentId,
        academicSessionId: opts.academicSessionId,
        term: opts.term,
    });
    const boundHtml = renderTemplateHtml(opts.template, data);
    let pageConfig = {};
    try {
        pageConfig = JSON.parse(opts.template.pageConfigurations || "{}");
    }
    catch {
        /* default */
    }
    const buffer = await renderPdf(boundHtml, pageConfig);
    // Store the rendered PDF in Cloudinary (Render's disk is ephemeral).
    const stored = await (0, cloudinaryStorage_1.uploadBuffer)(Buffer.from(buffer), {
        folder: "report-cards",
        resourceType: "raw",
    });
    return {
        fileUrl: stored.url,
        data,
        boundHtml,
    };
}

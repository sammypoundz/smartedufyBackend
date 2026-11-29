"use strict";
// Default report card template service.
//
// Creates the school's DEFAULT report card template (isDefault: true) with a
// polished, editable HTML/CSS design whose placeholders are bound at render
// time to the school's real data (school name/logo/address, student, class,
// term, subjects, grades, remarks) via the fixed placeholder schema used by
// reportCardRenderService ({{school.name}}, {{student.name}}, row.* etc.).
//
// The template is created APPROVED so it can be assigned to classes straight
// away, and the school's logo (if any) is baked into the HTML as the header
// image. It is fully editable afterwards from the Report Designer editor.
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.defaultReportTemplateService = void 0;
const prisma_1 = __importDefault(require("../config/prisma"));
const reportTemplateService_1 = require("./reportTemplateService");
const DEFAULT_CSS = `
  * { box-sizing: border-box; }
  body { margin: 0; background: #fff; }
  .rc { width: 794px; min-height: 1123px; margin: 0 auto; padding: 22px 26px 18px; font-family: "Segoe UI", Arial, sans-serif; color: #111827; background: #fff; font-size: 11px; }
  .rc-header { height: 118px; display: grid; grid-template-columns: 150px 1fr 90px; align-items: center; border: 1px solid #d1d5db; border-bottom: 0; }
  .rc-logo { height: 100%; display: grid; place-items: center; }
  .rc-logo img { max-width: 100px; max-height: 100px; object-fit: contain; }
  .rc-logo-placeholder { width: 82px; height: 82px; border: 3px solid #03a9df; border-radius: 50%; display: grid; place-items: center; text-align: center; color: #03a9df; font-size: 9px; font-weight: 800; }
  .rc-school { text-align: center; line-height: 1.15; }
  .rc-school-name { margin: 0; color: #03a9df; font-size: 25px; text-transform: uppercase; }
  .rc-school p { margin: 3px 0; font-size: 10px; }
  .rc-title { margin: 7px 0 0; color: #ec407a; font-size: 17px; text-transform: uppercase; }
  .rc-photo { width: 64px; height: 70px; justify-self: end; margin-right: 14px; border: 1px solid #d1d5db; border-radius: 50%; display: grid; place-items: center; overflow: hidden; color: #9ca3af; }
  .rc-photo img { width: 100%; height: 100%; object-fit: cover; }
  .rc-photo-placeholder { font-size: 38px; line-height: 1; }
  .rc-stats { display: grid; grid-template-columns: 1.35fr 1.35fr 1fr; border: 1px solid #d1d5db; min-height: 118px; }
  .rc-stats > div { display: grid; align-content: center; gap: 6px; padding: 8px 12px; }
  .rc-stats div div { display: flex; gap: 5px; }
  .rc-attendance { height: 48px; display: grid; grid-template-columns: 1fr 1fr 1fr; align-items: center; border: 1px solid #d1d5db; border-top: 0; padding: 0 12px; }
  .rc-attendance span { justify-self: end; }
  table.rc-table { width: 100%; border-collapse: collapse; table-layout: fixed; font-size: 8.5px; margin-top: 10px; }
  .rc-table th, .rc-table td { border: 1px solid #d1d5db; text-align: center; height: 25px; padding: 3px 2px; }
  .rc-table th { background: #f1f5f9; font-weight: 800; }
  .rc-table th:first-child, .rc-table td:first-child { width: 19%; text-align: left; padding-left: 5px; }
  .rc-table th:nth-last-child(1), .rc-table td:nth-last-child(1) { width: 9%; }
  .rc-grade { border: 1px solid #d1d5db; border-top: 0; min-height: 42px; display: flex; align-items: center; justify-content: space-between; padding: 5px 8px; font-size: 9.5px; }
  .rc-assessments { height: 220px; display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 16px; align-items: start; padding-top: 24px; }
  .rc-assessments table { width: 100%; border-collapse: collapse; font-size: 8.5px; }
  .rc-assessments th { background: #03a9df; color: #fff; }
  .rc-assessments th, .rc-assessments td { border: 1px solid #d1d5db; height: 21px; padding: 2px 5px; }
  .rc-scale h3 { margin: 0 0 4px; background: #03a9df; color: #111827; text-align: center; font-size: 12px; height: 24px; line-height: 24px; }
  .rc-scale p { margin: 4px 0; font-size: 9.5px; line-height: 1.25; }
  .rc-remark, .rc-signature, .rc-resumption { border: 1px solid #d1d5db; border-bottom: 0; min-height: 47px; display: flex; align-items: center; gap: 7px; padding: 7px 12px; }
  .rc-signature { min-height: 58px; }
  .rc-signature img { max-width: 180px; max-height: 48px; object-fit: contain; }
  .rc-resumption { min-height: 42px; border-top: 0; border-bottom: 1px solid #d1d5db; }
`;
function defaultHtml(school) {
    return `
  <div class="rc">
    <div class="rc-header">
      <div class="rc-logo">
        ${school.logoUrl ? `<img src="{{school.logoUrl}}" alt="School logo" />` : `<div class="rc-logo-placeholder">SCHOOL<br>LOGO</div>`}
      </div>
      <div class="rc-school">
        <h1 class="rc-school-name">{{school.name}}</h1>
        <p><b>Motto:</b> PERFECTION AND EXCELLENCE</p>
        <p>{{school.address}} {{school.phone}} {{school.email}}</p>
        <h2 class="rc-title">{{term.name}} — END OF TERM REPORT</h2>
      </div>
      <div class="rc-photo">
        <img src="{{student.photoUrl}}" alt="Student passport" />
      </div>
    </div>

    <div class="rc-stats">
      <div>
        <div><b>Name:</b> <span>{{student.name}}</span></div>
        <div><b>Admission No:</b> <span>{{student.admissionNumber}}</span></div>
        <div><b>Class:</b> <span>{{student.className}} {{student.armName}}</span></div>
        <div><b>No. in Class:</b> <span>{{results.studentCount}}</span></div>
      </div>
      <div>
        <div><b>Term:</b> <span>{{term.name}}</span></div>
        <div><b>Session:</b> <span>{{session.year}}</span></div>
        <div><b>Highest Ave. in Class:</b> <span>{{results.highestAverage}}</span></div>
        <div><b>Lowest Ave. in Class:</b> <span>{{results.lowestAverage}}</span></div>
      </div>
      <div>
        <div><b>Final Grade:</b> <span>{{results.overallGrade}}</span></div>
        <div><b>Final Average:</b> <span>{{results.average}}</span></div>
        <div><b>Total Scores:</b> <span>{{results.totalScore}}</span></div>
        <div><b>Class Average:</b> <span>{{results.classAverage}}</span></div>
      </div>
    </div>

    <div class="rc-attendance">
      <b>ATTENDANCE:</b>
      <span>Day(s) Present: <b>{{attendance.present}}</b></span>
      <span>Day(s) Absent: <b>{{attendance.absent}}</b></span>
    </div>

    <table class="rc-table">
      <thead><tr>
        <th>Subjects</th><th>C.A 1<br>(10)</th><th>C.A 2<br>(10)</th><th>C.A 3<br>(10)</th><th>EXAM<br>(70)</th>
        <th>Total</th><th>Grade</th><th>POS</th><th>Out Of</th><th>Low. In Class</th><th>High. In Class</th><th>Class Average</th><th>Remark</th>
      </tr></thead>
      <tbody data-dynamic-rows="results.rows">
        <tr><td>{{row.subject}}</td><td>{{row.ca1}}</td><td>{{row.ca2}}</td><td>{{row.ca3}}</td><td>{{row.exam}}</td><td>{{row.total}}</td><td>{{row.grade}}</td><td>{{row.position}}</td><td>{{results.studentCount}}</td><td>{{row.lowestInClass}}</td><td>{{row.highestInClass}}</td><td>{{row.classAverage}}</td><td>{{row.remark}}</td></tr>
      </tbody>
    </table>

    <div class="rc-grade">
      <span><b>GRADE DETAILS:</b> {{grade.details}}</span>
      <span><b>No. of Subjects:</b> {{results.subjectCount}}</span>
    </div>

    <div class="rc-assessments">
      <table><thead><tr><th>Affective Traits</th><th>Rating</th></tr></thead><tbody>
        <tr><td>Punctuality</td><td>Rating not set</td></tr><tr><td>Attendance</td><td>Rating not set</td></tr><tr><td>Reliability</td><td>Rating not set</td></tr><tr><td>Neatness</td><td>Rating not set</td></tr><tr><td>Politeness</td><td>Rating not set</td></tr><tr><td>Honesty</td><td>Rating not set</td></tr><tr><td>Relationship with Students</td><td>Rating not set</td></tr><tr><td>Self Control</td><td>Rating not set</td></tr><tr><td>Attentiveness</td><td>Rating not set</td></tr><tr><td>Perseverance</td><td>Rating not set</td></tr>
      </tbody></table>
      <table><thead><tr><th>Psychomotor</th><th>Rating</th></tr></thead><tbody>
        <tr><td>Handwriting</td><td>Rating not set</td></tr><tr><td>Games</td><td>Rating not set</td></tr><tr><td>Sports</td><td>Rating not set</td></tr><tr><td>Drawing & Painting</td><td>Rating not set</td></tr><tr><td>Crafts</td><td>Rating not set</td></tr><tr><td>Musical Skills</td><td>Rating not set</td></tr>
      </tbody></table>
      <div class="rc-scale"><h3>SCALE</h3><p><b>A</b> - Excellence Degree of Observable Trait</p><p><b>B</b> - Good Level of Observable Trait</p><p><b>C</b> - Fair But Acceptable Level of Observable Trait</p><p><b>D</b> - Poor Level of Observable Trait</p><p><b>E</b> - No Observable Trait</p></div>
    </div>

    <div class="rc-remark"><b>Form Teacher:</b> {{remarks.teacherName}}</div>
    <div class="rc-remark"><b>Form Teacher's Remarks:</b> {{remarks.teacher}}</div>
    <div class="rc-remark"><b>Principal:</b> {{remarks.principalName}}<br><b>Principal's Remarks:</b> {{remarks.principal}}</div>
    <div class="rc-signature"><b>Principal's Signature:</b>{{signatures.principal}}</div>
    <div class="rc-resumption"><b>Next Term Begins:</b> {{term.nextTermBegins}}</div>
  </div>
  `;
}
exports.defaultReportTemplateService = {
    /**
     * Ensure the school has a DEFAULT report card template. Creates it (with
     * the school's real data baked in) only when one doesn't exist yet;
     * returns the existing one otherwise.
     */
    async ensureDefault(schoolId, userId) {
        const existing = await prisma_1.default.reportCardTemplate.findFirst({
            where: { schoolId, isDefault: true },
        });
        if (existing)
            return { created: false, template: existing };
        // The School model stores name + logoUrl only. Contact info (phone/
        // email) comes from the school's first active ADMIN user instead.
        const school = await prisma_1.default.school.findUnique({
            where: { id: schoolId },
            select: { name: true, logoUrl: true },
        });
        const admin = await prisma_1.default.user.findFirst({
            where: { schoolId, role: "ADMIN", isActive: true },
            orderBy: { createdAt: "asc" },
            select: { phone: true, email: true },
        });
        const schoolData = {
            name: school?.name || "My School",
            logoUrl: school?.logoUrl || null,
            address: "",
            phone: admin?.phone || "",
            email: admin?.email || "",
        };
        const template = await prisma_1.default.reportCardTemplate.create({
            data: {
                name: `${schoolData.name} Default Report Card`,
                description: "Built-in SmartEdufy default template, pre-filled with your school's details. Fully editable.",
                academicLevel: "OTHER",
                status: "APPROVED",
                isDefault: true,
                htmlTemplate: (0, reportTemplateService_1.sanitizeTemplateHtml)(defaultHtml(schoolData)),
                cssTemplate: (0, reportTemplateService_1.sanitizeTemplateCss)(DEFAULT_CSS),
                fieldMappings: JSON.stringify({}),
                tableConfigurations: JSON.stringify({}),
                pageConfigurations: JSON.stringify({
                    size: "A4",
                    orientation: "portrait",
                    marginMm: { top: 10, right: 10, bottom: 10, left: 10 },
                }),
                createdBy: userId || undefined,
                approvedBy: userId || undefined,
                approvedAt: new Date(),
                schoolId,
            },
        });
        return { created: true, template };
    },
    /** Save manual editor edits to a template's HTML/CSS (version-bumped). */
    async saveEdits(id, schoolId, input) {
        const tpl = await prisma_1.default.reportCardTemplate.findFirst({
            where: { id, schoolId },
        });
        if (!tpl)
            throw Object.assign(new Error("Template not found"), { status: 404 });
        const history = JSON.parse(tpl.previousVersions || "[]");
        history.push({
            version: tpl.version,
            html: tpl.htmlTemplate,
            css: tpl.cssTemplate,
            savedAt: new Date().toISOString(),
            note: "pre-editor",
        });
        return prisma_1.default.reportCardTemplate.update({
            where: { id },
            data: {
                htmlTemplate: input.htmlTemplate
                    ? (0, reportTemplateService_1.sanitizeTemplateHtml)(input.htmlTemplate)
                    : undefined,
                cssTemplate: input.cssTemplate
                    ? (0, reportTemplateService_1.sanitizeTemplateCss)(input.cssTemplate)
                    : undefined,
                version: { increment: 1 },
                previousVersions: JSON.stringify(history.slice(-9)),
                generationMetadata: JSON.stringify({
                    lastAction: "EDITOR_SAVE",
                    savedAt: new Date().toISOString(),
                }),
            },
        });
    },
};

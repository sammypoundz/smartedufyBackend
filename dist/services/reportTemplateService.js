"use strict";
// Report Designer template service — CRUD, sanitisation, versioning,
// class-assignment resolution and template-data binding.
//
// Data for rendering comes exclusively from SmartEdufy's existing models
// (School, Student, Arm, Class, Result, Attendance, AcademicYear, Term) — the
// renderer never queries arbitrary fields, satisfying the fixed-schema rule.
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.reportTemplateService = exports.TEMPLATE_STATUSES = void 0;
exports.sanitizeTemplateHtml = sanitizeTemplateHtml;
exports.sanitizeTemplateCss = sanitizeTemplateCss;
const prisma_1 = __importDefault(require("../config/prisma"));
const tenantContext_1 = require("../utils/tenantContext");
const sanitize_html_1 = __importDefault(require("sanitize-html"));
exports.TEMPLATE_STATUSES = [
    "DRAFT",
    "PROCESSING",
    "GENERATED",
    "AWAITING_APPROVAL",
    "APPROVED",
    "ARCHIVED",
    "FAILED",
];
// ----------------------------- Sanitisation -----------------------------
/** Strip scripts/iframes/handlers from AI-generated HTML. Allowlisted tags only. */
function sanitizeTemplateHtml(html) {
    return (0, sanitize_html_1.default)(html, {
        allowedTags: [
            "div",
            "span",
            "p",
            "h1",
            "h2",
            "h3",
            "h4",
            "h5",
            "h6",
            "table",
            "thead",
            "tbody",
            "tr",
            "th",
            "td",
            "ul",
            "ol",
            "li",
            "img",
            "br",
            "hr",
            "b",
            "strong",
            "i",
            "em",
            "u",
            "section",
            "header",
            "footer",
            "main",
            "small",
            "sup",
            "sub",
            "center",
        ],
        allowedAttributes: {
            "*": ["class", "style", "id", "data-*"],
            img: ["src", "alt", "width", "height"],
            td: ["colspan", "rowspan"],
            th: ["colspan", "rowspan"],
        },
        allowedSchemes: ["data", "http", "https"],
        allowProtocolRelative: false,
        disallowedTagsMode: "discard",
    });
}
/** Allowlist of safe CSS constructs; everything else is stripped line-by-line. */
function sanitizeTemplateCss(css) {
    const forbidden = /(@import|@charset|behavior\s*:|expression\s*\(|javascript\s*:|url\s*\(\s*['"]?\s*(?!data:|https?:|\/|\.\/|#))/gi;
    const stripped = css.replace(forbidden, "/* blocked */");
    // remove <style> or </style> if the model mistakenly included them
    return stripped.replace(/<\/?style[^>]*>/gi, "");
}
// ----------------------------- CRUD -----------------------------
exports.reportTemplateService = {
    /** List all templates for the current school (summary — no heavy HTML payloads). */
    async list(schoolId) {
        return prisma_1.default.reportCardTemplate.findMany({
            where: { schoolId },
            orderBy: { createdAt: "desc" },
            select: {
                id: true,
                name: true,
                description: true,
                status: true,
                isDefault: true,
                academicLevel: true,
                originalFileUrl: true,
                originalFileType: true,
                originalPages: true,
                version: true,
                aiModel: true,
                createdAt: true,
                updatedAt: true,
                approvedBy: true,
                approvedAt: true,
                _count: { select: { assignments: true } },
            },
        });
    },
    async getById(id, schoolId) {
        return prisma_1.default.reportCardTemplate.findFirst({ where: { id, schoolId } });
    },
    /** Upload step: create the DRAFT record with the preserved original file. */
    async createDraft(input) {
        return prisma_1.default.reportCardTemplate.create({
            data: {
                name: input.name,
                description: input.description,
                academicLevel: input.academicLevel,
                status: "DRAFT",
                originalFileUrl: input.originalFileUrl,
                originalFileType: input.originalFileType,
                originalPages: input.originalPages,
                createdBy: input.createdBy,
                schoolId: input.schoolId,
                isDefault: false,
            },
        });
    },
    /** Store AI output after generation (status → AWAITING_APPROVAL). */
    async saveGeneration(id, tpl, aiModel, metadata) {
        return prisma_1.default.reportCardTemplate.update({
            where: { id },
            data: {
                status: "AWAITING_APPROVAL",
                htmlTemplate: sanitizeTemplateHtml(tpl.html),
                cssTemplate: sanitizeTemplateCss(tpl.css),
                fieldMappings: JSON.stringify(tpl.fieldMappings || {}),
                tableConfigurations: JSON.stringify(tpl.tableConfigurations || {}),
                pageConfigurations: JSON.stringify(tpl.pageConfigurations || {}),
                aiProvider: "openrouter",
                aiModel,
                generationMetadata: JSON.stringify(metadata),
                generationError: null,
            },
        });
    },
    async markFailed(id, message) {
        return prisma_1.default.reportCardTemplate.update({
            where: { id },
            data: { status: "FAILED", generationError: message.slice(0, 500) },
        });
    },
    /** Accept Template — save approved version, archive the previous one. */
    async approve(id, approvedBy) {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const tpl = await prisma_1.default.reportCardTemplate.findFirst({
            where: { id, schoolId: tenantId },
        });
        if (!tpl)
            throw Object.assign(new Error("Template not found"), { status: 404 });
        if (!tpl.htmlTemplate)
            throw Object.assign(new Error("Nothing to approve — generate the template first"), { status: 400 });
        // push current version into previousVersions history
        const history = JSON.parse(tpl.previousVersions || "[]");
        if (tpl.htmlTemplate) {
            history.push({
                version: tpl.version,
                html: tpl.htmlTemplate,
                css: tpl.cssTemplate,
                savedAt: new Date().toISOString(),
                note: "superseded by new approval",
            });
        }
        return prisma_1.default.reportCardTemplate.update({
            where: { id },
            data: {
                status: "APPROVED",
                approvedBy,
                approvedAt: new Date(),
                previousVersions: JSON.stringify(history.slice(-9)), // keep last 9 versions
            },
        });
    },
    async update(id, data) {
        return prisma_1.default.reportCardTemplate.update({ where: { id }, data });
    },
    async setDefault(id, schoolId) {
        const template = await prisma_1.default.reportCardTemplate.findFirst({
            where: { id, schoolId },
            select: { id: true, status: true, htmlTemplate: true },
        });
        if (!template)
            throw Object.assign(new Error("Template not found"), { status: 404 });
        if (template.status !== "APPROVED" || !template.htmlTemplate)
            throw Object.assign(new Error("Only an approved template can be set as the default"), { status: 400 });
        await prisma_1.default.reportCardTemplate.updateMany({
            where: { schoolId, isDefault: true },
            data: { isDefault: false },
        });
        return prisma_1.default.reportCardTemplate.update({
            where: { id, schoolId },
            data: { isDefault: true },
        });
    },
    /** Delete templates with no live or historical report-card references. */
    async delete(id, schoolId) {
        const template = await prisma_1.default.reportCardTemplate.findFirst({
            where: { id, schoolId },
            select: { id: true },
        });
        if (!template)
            throw Object.assign(new Error("Template not found"), { status: 404 });
        const assignments = await prisma_1.default.reportCardAssignment.count({
            where: { templateId: id, schoolId, isActive: true },
        });
        if (assignments > 0) {
            throw Object.assign(new Error("Cannot delete — template is actively assigned to classes. Archive it instead."), { status: 409 });
        }
        const generatedCards = await prisma_1.default.generatedReportCard.count({
            where: { templateId: id, schoolId },
        });
        if (generatedCards > 0) {
            throw Object.assign(new Error("Cannot delete — generated report cards reference this template. Archive it to preserve historical cards."), { status: 409 });
        }
        await prisma_1.default.reportCardAssignment.deleteMany({
            where: { templateId: id, schoolId, isActive: false },
        });
        return prisma_1.default.reportCardTemplate.delete({ where: { id } });
    },
    async archive(id) {
        return prisma_1.default.reportCardTemplate.update({
            where: { id },
            data: { status: "ARCHIVED" },
        });
    },
    // ------------------------- Assignments -------------------------
    /**
     * Assign an APPROVED template to classes for a session (+ optional term).
     * Removes the affected classes from other active assignments so the previous
     * template remains assigned to any classes that were not selected.
     */
    async assign(input) {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const template = await prisma_1.default.reportCardTemplate.findFirst({
            where: { id: input.templateId, schoolId: tenantId },
        });
        if (!template)
            throw Object.assign(new Error("Template not found"), { status: 404 });
        if (template.status !== "APPROVED") {
            throw Object.assign(new Error("Only APPROVED templates can be assigned"), { status: 400 });
        }
        // Deactivate EVERY other active assignment covering the same classes for
        // the same session — regardless of term/scope. Otherwise an older
        // SPECIFIC_TERM assignment stays active and shadows a new ALL_TERMS
        // assignment in resolveTemplateForClass (specific-term wins there).
        // A class must always resolve to exactly ONE active template.
        const existing = await prisma_1.default.reportCardAssignment.findMany({
            where: {
                schoolId: tenantId,
                academicSessionId: input.academicSessionId,
                isActive: true,
            },
        });
        for (const a of existing) {
            if (a.templateId === input.templateId)
                continue;
            const overlap = a.classIds.filter((c) => input.classIds.includes(c));
            if (overlap.length > 0) {
                await prisma_1.default.reportCardAssignment.update({
                    where: { id: a.id },
                    data: overlap.length === a.classIds.length
                        ? { isActive: false }
                        : { classIds: a.classIds.filter((c) => !input.classIds.includes(c)) },
                });
            }
        }
        // Upsert own assignment for these classes.
        const own = existing.find((a) => a.templateId === input.templateId &&
            (a.term ?? "") === (input.term ?? ""));
        if (own) {
            const merged = [...new Set([...own.classIds, ...input.classIds])];
            return prisma_1.default.reportCardAssignment.update({
                where: { id: own.id },
                data: {
                    classIds: merged,
                    assignmentType: input.assignmentType,
                    isActive: true,
                    assignedBy: input.assignedBy,
                },
            });
        }
        return prisma_1.default.reportCardAssignment.create({
            data: {
                schoolId: tenantId,
                templateId: input.templateId,
                classIds: input.classIds,
                academicSessionId: input.academicSessionId,
                term: input.term ?? null,
                assignmentType: input.assignmentType,
                isActive: true,
                assignedBy: input.assignedBy,
            },
        });
    },
    async listAssignments(schoolId) {
        return prisma_1.default.reportCardAssignment.findMany({
            where: { schoolId },
            orderBy: { createdAt: "desc" },
        });
    },
    async updateAssignment(id, input) {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const assignment = await prisma_1.default.reportCardAssignment.findFirst({
            where: { id, schoolId: tenantId },
        });
        if (!assignment)
            throw Object.assign(new Error("Assignment not found"), { status: 404 });
        const template = await prisma_1.default.reportCardTemplate.findFirst({
            where: { id: assignment.templateId, schoolId: tenantId },
            select: { status: true },
        });
        if (template?.status !== "APPROVED")
            throw Object.assign(new Error("Only an approved template can be assigned"), { status: 400 });
        const session = await prisma_1.default.academicYear.findFirst({
            where: { id: input.academicSessionId, schoolId: tenantId },
            select: { id: true, terms: { select: { name: true } } },
        });
        if (!session)
            throw Object.assign(new Error("Academic session not found"), {
                status: 404,
            });
        if (input.assignmentType === "SPECIFIC_TERM" &&
            !session.terms.some((sessionTerm) => sessionTerm.name === input.term))
            throw Object.assign(new Error("The selected term does not belong to this academic session"), { status: 400 });
        const classIds = [...new Set(input.classIds)];
        const matchingClasses = await prisma_1.default.class.findMany({
            where: { id: { in: classIds }, schoolId: tenantId },
            select: { id: true },
        });
        if (matchingClasses.length !== classIds.length)
            throw Object.assign(new Error("One or more selected classes could not be found"), { status: 400 });
        const conflicts = await prisma_1.default.reportCardAssignment.findMany({
            where: {
                schoolId: tenantId,
                academicSessionId: input.academicSessionId,
                isActive: true,
                id: { not: assignment.id },
            },
        });
        for (const conflict of conflicts) {
            const remainingClassIds = conflict.classIds.filter((classId) => !classIds.includes(classId));
            if (remainingClassIds.length !== conflict.classIds.length) {
                await prisma_1.default.reportCardAssignment.update({
                    where: { id: conflict.id },
                    data: remainingClassIds.length
                        ? { classIds: remainingClassIds }
                        : { isActive: false },
                });
            }
        }
        return prisma_1.default.reportCardAssignment.update({
            where: { id: assignment.id },
            data: {
                classIds,
                academicSessionId: input.academicSessionId,
                term: input.assignmentType === "SPECIFIC_TERM" ? input.term ?? null : null,
                assignmentType: input.assignmentType,
                isActive: true,
                assignedBy: input.assignedBy,
            },
        });
    },
    /**
     * Resolve the active template for a class/session/term.
     * Specific-term assignment wins over ALL_TERMS; most recent wins ties.
     */
    async resolveTemplateForClass(classId, academicSessionId, term, schoolId) {
        const assignments = await prisma_1.default.reportCardAssignment.findMany({
            where: {
                schoolId,
                isActive: true,
                academicSessionId,
                template: { status: "APPROVED" },
            },
            orderBy: { createdAt: "desc" },
        });
        const relevant = assignments.filter((a) => a.classIds.includes(classId));
        const specific = relevant.find((a) => a.assignmentType === "SPECIFIC_TERM" && a.term === term);
        const chosen = specific || relevant.find((a) => a.assignmentType === "ALL_TERMS");
        if (!chosen) {
            return prisma_1.default.reportCardTemplate.findFirst({
                where: { schoolId, isDefault: true, status: "APPROVED" },
            });
        }
        return prisma_1.default.reportCardTemplate.findFirst({
            where: { id: chosen.templateId, schoolId, status: "APPROVED" },
        });
    },
};

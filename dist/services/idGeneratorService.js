"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports.idGeneratorService = exports.DEFAULT_ID_FORMATS = exports.ID_ROLES = void 0;
exports.renderId = renderId;
exports.formatHasCounter = formatHasCounter;
exports.extractCounter = extractCounter;
const prisma_1 = require("../config/prisma");
const tenantContext_1 = require("../utils/tenantContext");
// ===================== AUTO ID GENERATOR =====================
// Roles supported out of the box. The UI offers these plus any custom roles.
exports.ID_ROLES = [
    "STUDENT",
    "TEACHER",
    "PARENT",
    "ADMIN",
    "PRINCIPAL",
    "BURSAR",
    "ACCOUNTANT",
    "LIBRARIAN",
];
exports.DEFAULT_ID_FORMATS = {
    STUDENT: "STU-{YEAR}-{####}",
    TEACHER: "TCH-{###}",
    PARENT: "PAR-{###}",
    ADMIN: "ADM-{###}",
    PRINCIPAL: "PRN-{###}",
    BURSAR: "BUR-{###}",
    ACCOUNTANT: "ACC-{###}",
    LIBRARIAN: "LIB-{###}",
};
/**
 * Render an ID from a format string.
 * Tokens: {####} → counter zero-padded to 4 digits (any run of #'s sets
 * padding width), {YEAR} → 4-digit year, {ROLE} → role name.
 * A format without #'s still works (e.g. "{ROLE}-{YEAR}-0001" is fixed text).
 */
function renderId(format, counter, role, year = new Date().getFullYear()) {
    // Explicit {###} token: substitute the zero-padded counter there.
    if (/\{#+\}/.test(format)) {
        return format
            .replace(/\{(#+)\}/g, (_m, hashes) => String(counter).padStart(hashes.length, "0"))
            .replace(/\{YEAR\}/g, String(year))
            .replace(/\{ROLE\}/g, role);
    }
    // No {###} token but the format contains digits (e.g. "GLS/STU/26/0001"):
    // the LAST digit run is the incrementing counter; everything else stays
    // literal — including a 2-digit year like "26" which is NOT the counter.
    const m = format.match(/(\d+)(?!.*\d)/); // last digit run
    if (!m || m.index === undefined)
        return format; // pure literal, no counter
    const pad = Math.max(m[1].length, 3, String(counter).length);
    return (format.slice(0, m.index) +
        String(counter).padStart(pad, "0") +
        format.slice(m.index + m[1].length));
}
/** True when the format contains a counter: an explicit {###} token or a digit run. */
function formatHasCounter(format) {
    return /\{#+\}/.test(format) || /\d+(?!.*\d)/.test(format);
}
/**
 * Upper bound for a plausible sequence counter (9,999,999). Values above this
 * are rejected so legacy timestamp-based IDs can't inflate the counter.
 */
const MAX_VALID_COUNTER = 9999999;
/**
 * Extract the numeric counter from a manually entered ID, given the role's
 * format. Matches the numeric part that corresponds to the {###...} token so
 * "STU-2025-0123" with format "STU-{YEAR}-{####}" yields 123. Falls back to
 * the last number group in the string when the exact shape doesn't match.
 */
function extractCounter(manualId, format) {
    // Build a regex from the format: escape literals, {###+} → (\d+), {YEAR} → \d{4}
    const pattern = format
        .replace(/[.*+?^${}()|[\]\\]/g, "\\$&") // escape regex chars (also escapes {})
        .replace(/\\\{(#+)\\\}/g, (_m, hashes) => `(\\d{${hashes.length},})`)
        .replace(/\\\{YEAR\\\}/g, "\\d{4}")
        .replace(/\\\{ROLE\\\}/g, ".+");
    let parsed = null;
    try {
        const re = new RegExp(`^${pattern}$`);
        const m = manualId.trim().match(re);
        if (m && m[1])
            parsed = parseInt(m[1], 10);
    }
    catch {
        /* invalid pattern — fall through */
    }
    // Fallback: last number group in the string
    if (parsed === null) {
        const nums = manualId.trim().match(/\d+/g);
        if (nums && nums.length)
            parsed = parseInt(nums[nums.length - 1], 10);
    }
    // Sanity guard: anything larger than MAX_VALID_COUNTER is almost certainly
    // a timestamp (e.g. Date.now() = 1789126841882) or other garbage that once
    // leaked into an ID — NOT a legitimate sequence counter. Ignoring it keeps
    // it from poisoning the stored counter / used-floor via Math.max().
    if (parsed !== null && parsed > MAX_VALID_COUNTER)
        return null;
    return parsed;
}
/**
 * Compute the highest counter value already in use for a role, by scanning
 * the actual issued IDs (student admission numbers for STUDENT, user codes
 * otherwise). Self-heals a stale/stuck stored counter so new IDs always
 * increment past the last registration instead of repeating a fixed value.
 */
async function computeUsedFloorCounter(tenantId, role, format) {
    let max = 0;
    const bump = (id) => {
        if (!id)
            return;
        const n = extractCounter(id, format);
        if (n !== null && n > max)
            max = n;
    };
    if (role === "STUDENT") {
        const students = await prisma_1.prisma.student.findMany({
            where: { schoolId: tenantId, admissionNumber: { not: null } },
            select: { admissionNumber: true },
        });
        for (const s of students)
            bump(s.admissionNumber);
    }
    const users = await prisma_1.prisma.user.findMany({
        where: { schoolId: tenantId, role: role, userIdCode: { not: null } },
        select: { userIdCode: true },
    });
    for (const u of users)
        bump(u.userIdCode);
    return max;
}
exports.idGeneratorService = {
    /**
     * Highest counter value already in use for a role in the given school.
     * Exposed so bulk callers (e.g. onboarding batch registration) can compute
     * the floor ONCE and pass it into claimNextId instead of re-scanning all
     * rows per student.
     */
    computeUsedFloorCounter,
    /** All configs for the current school, keyed by role. */
    getAllConfigs: async () => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const configs = await prisma_1.prisma.idGeneratorConfig.findMany({
            where: { schoolId: tenantId },
            orderBy: { role: "asc" },
        });
        return configs;
    },
    /** Save (upsert) a role's format. Counter is only set explicitly by admin. */
    saveConfig: async (data) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const format = data.format.trim();
        if (!format)
            throw new Error("Format is required");
        if (!/\{#+\}|\d/.test(format)) {
            throw new Error("Format must include a counter token ({###}) or digits");
        }
        const existing = await prisma_1.prisma.idGeneratorConfig.findUnique({
            where: { schoolId_role: { schoolId: tenantId, role: data.role } },
        });
        return prisma_1.prisma.idGeneratorConfig.upsert({
            where: { schoolId_role: { schoolId: tenantId, role: data.role } },
            update: {
                format,
                ...(data.resetCounter ? { counter: 0, lastResetYear: null } : {}),
                ...(data.counter !== undefined && !data.resetCounter
                    ? // Never allow the admin to LOWER the counter below what's used.
                        { counter: Math.max(data.counter, existing?.counter ?? 0) }
                    : {}),
            },
            create: {
                schoolId: tenantId,
                role: data.role,
                format,
                counter: data.counter ?? 0,
            },
        });
    },
    /** Preview the next ID for a role WITHOUT consuming it. */
    previewNextId: async (role) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const config = await prisma_1.prisma.idGeneratorConfig.findUnique({
            where: { schoolId_role: { schoolId: tenantId, role } },
        });
        const format = config?.format ?? exports.DEFAULT_ID_FORMATS[role] ?? "{ROLE}-{####}";
        const year = new Date().getFullYear();
        // Yearly reset: when the format uses {YEAR} and the counter was last
        // reset in a previous year, the preview starts from 1 again.
        if (!formatHasCounter(format)) {
            throw new Error(`ID format "${format}" has no counter token ({###}) — every generated ID would be identical. Fix it in Settings → ID Generator.`);
        }
        // Floor from actually-issued IDs so a stale stored counter can't make
        // new IDs repeat a fixed/already-used value.
        const floor = await computeUsedFloorCounter(tenantId, role, format);
        // A stored counter above MAX_VALID_COUNTER is legacy garbage (e.g. a
        // timestamp bumped in by an old manual ID) — ignore it, start from the floor.
        const stored = config?.counter ?? 0;
        const safeStored = stored > MAX_VALID_COUNTER ? 0 : stored;
        let counter = Math.max(safeStored, floor);
        // Yearly reset: mirror claimNextId exactly — when the config exists and
        // hasn't been reset in the current year, the counter restarts at 0. This
        // keeps the preview in sync with what the next claim will actually issue.
        if (/\{YEAR\}/.test(format) && config && config.lastResetYear !== year) {
            counter = 0;
        }
        return {
            format,
            nextId: renderId(format, counter + 1, role, year),
            counter,
        };
    },
    /**
     * Atomically claim the next ID for a role. Runs inside a transaction and
     * upserts the config, incrementing the counter — safe under concurrency
     * because the increment is computed from the row read inside the same
     * transaction and MongoDB applies the transaction's write atomically.
     * Handles optional yearly reset when the format contains {YEAR}.
     */
    claimNextId: async (role, opts) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const year = new Date().getFullYear();
        return prisma_1.prisma.$transaction(async (tx) => {
            let config = await tx.idGeneratorConfig.findUnique({
                where: { schoolId_role: { schoolId: tenantId, role } },
            });
            const format = config?.format ?? exports.DEFAULT_ID_FORMATS[role] ?? "{ROLE}-{####}";
            if (!formatHasCounter(format)) {
                throw new Error(`ID format "${format}" has no counter token ({###}) — every generated ID would be identical. Fix it in Settings → ID Generator.`);
            }
            let counter = config?.counter ?? 0;
            // Yearly reset support: if the format uses {YEAR} and we haven't
            // reset in the current year, start from 0 again.
            let resetYear = null;
            if (/\{YEAR\}/.test(format) && config && config.lastResetYear !== year) {
                counter = 0;
                resetYear = year;
            }
            // Self-heal: never issue an ID at or below a number already in use.
            // This keeps admission numbers auto-incrementing past the last
            // registration even when the stored counter is stale/stuck.
            // An explicit floor (precomputed by a bulk caller) skips the expensive
            // full-table scan — see computeUsedFloorCounter.
            const floor = opts?.floor ?? (await computeUsedFloorCounter(tenantId, role, format));
            // Same stale/timestamp guard as in previewNextId.
            if (counter > MAX_VALID_COUNTER)
                counter = 0;
            counter = Math.max(counter, floor);
            const next = counter + 1;
            const id = renderId(format, next, role, year);
            await tx.idGeneratorConfig.upsert({
                where: { schoolId_role: { schoolId: tenantId, role } },
                update: {
                    counter: next,
                    // Persist the reset year when a yearly reset fires; otherwise keep
                    // the existing value. Without this, a config whose lastResetYear is
                    // still null would "reset" on every claim and issue the same ID.
                    ...(resetYear !== null
                        ? { lastResetYear: resetYear }
                        : config?.lastResetYear
                            ? { lastResetYear: config.lastResetYear }
                            : {}),
                },
                create: {
                    schoolId: tenantId,
                    role,
                    format,
                    counter: next,
                    lastResetYear: year,
                },
            });
            return id;
        });
    },
    /**
     * Manual-ID path: check uniqueness across User (email-independent) custom
     * IDs AND student admission numbers; bump the role counter if the entered
     * number is higher than the stored counter (never lower it).
     * Throws on duplicates.
     */
    registerManualId: async (role, manualId) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error("Tenant context missing");
        const id = manualId.trim();
        if (!id)
            throw new Error("ID is required");
        // Duplicate check against existing custom IDs and admission numbers.
        const dupUser = await prisma_1.prisma.user.findFirst({
            where: { schoolId: tenantId, userIdCode: id },
            select: { id: true },
        });
        if (dupUser)
            throw new Error(`ID "${id}" is already in use`);
        if (role === "STUDENT") {
            const dupStudent = await prisma_1.prisma.student.findFirst({
                where: { schoolId: tenantId, admissionNumber: id },
                select: { id: true },
            });
            if (dupStudent)
                throw new Error(`ID "${id}" is already in use`);
        }
        const format = (await prisma_1.prisma.idGeneratorConfig.findUnique({
            where: { schoolId_role: { schoolId: tenantId, role } },
        }))?.format ??
            exports.DEFAULT_ID_FORMATS[role] ??
            "{ROLE}-{####}";
        if (formatHasCounter(format)) {
            // Advance the role counter when the manual number is higher than the
            // stored counter — never decrease it. The whole check-and-set runs in
            // one transaction so concurrent registrations can't race it backwards.
            const parsed = extractCounter(id, format);
            if (parsed !== null) {
                await prisma_1.prisma.$transaction(async (tx) => {
                    const config = await tx.idGeneratorConfig.findUnique({
                        where: { schoolId_role: { schoolId: tenantId, role } },
                    });
                    const current = config?.counter ?? 0;
                    await tx.idGeneratorConfig.upsert({
                        where: { schoolId_role: { schoolId: tenantId, role } },
                        update: { counter: Math.max(parsed, current) },
                        create: { schoolId: tenantId, role, format, counter: parsed },
                    });
                });
            }
        }
        return id;
    },
};

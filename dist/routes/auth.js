"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const zod_1 = require("zod");
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const jsonwebtoken_1 = __importDefault(require("jsonwebtoken"));
const prisma_1 = require("../config/prisma");
const authValidation_1 = require("../validations/authValidation");
const auth_1 = require("../middleware/auth");
const tenantContext_1 = require("../utils/tenantContext");
const roles_1 = require("./roles");
const auditService_1 = require("../services/auditService");
const idGeneratorService_1 = require("../services/idGeneratorService");
const roles_2 = require("./roles");
const crypto_1 = __importDefault(require("crypto"));
const router = (0, express_1.Router)();
// ============================ Password reset endpoints ============================
// Emails the reset link through the school's PHP mailer at pkluster.online
// (same SMTP transport as the OTP mailer). The backend stores a hashed,
// single-use, 1-hour token on the user record; the PHP script only sends.
const PASSWORD_MAILER_URL = process.env.PASSWORD_RESET_MAILER_URL ||
    'https://pkluster.online/smartedufy/password_reset_mailer.php';
// Frontend page that consumes the reset link (token in the query string).
const RESET_PASSWORD_PAGE_URL = process.env.RESET_PASSWORD_PAGE_URL || 'https://smartedufy.ng/reset-password';
async function sendResetLinkEmail(email, resetLink) {
    const res = await fetch(PASSWORD_MAILER_URL, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ email, reset_link: resetLink }),
    });
    if (!res.ok) {
        const text = await res.text().catch(() => '');
        throw new Error(`Reset mailer responded ${res.status}: ${text.slice(0, 200)}`);
    }
    const data = (await res.json().catch(() => null));
    if (!data?.success) {
        throw new Error(data?.error || 'Reset mailer failed');
    }
}
// POST /api/auth/forgot-password { email } — always 200 (never reveals whether
// the email exists). Sends the reset link when the account exists.
router.post('/forgot-password', async (req, res, next) => {
    try {
        const { email } = zod_1.z
            .object({ email: zod_1.z.string().email('A valid email is required') })
            .parse(req.body);
        const normalised = email.toLowerCase().trim();
        const user = await prisma_1.prisma.user.findUnique({ where: { email: normalised } });
        if (user?.isActive) {
            // Single-use random token; only its SHA-256 hash is stored.
            const token = crypto_1.default.randomBytes(32).toString('hex');
            const hashed = crypto_1.default.createHash('sha256').update(token).digest('hex');
            await prisma_1.prisma.user.update({
                where: { id: user.id },
                data: {
                    resetToken: hashed,
                    resetTokenExpiry: new Date(Date.now() + 60 * 60 * 1000), // 1 hour
                },
            });
            const link = `${RESET_PASSWORD_PAGE_URL}?token=${token}&email=${encodeURIComponent(normalised)}`;
            try {
                await sendResetLinkEmail(normalised, link);
            }
            catch (mailErr) {
                console.error('Forgot-password mail error:', mailErr?.message || mailErr);
                return res.status(502).json({
                    error: 'Could not send the reset email right now. Please try again shortly.',
                });
            }
        }
        // Same response either way — no account enumeration.
        res.json({
            message: 'If an account exists for that email, a password reset link has been sent. Check your inbox (and spam folder).',
        });
    }
    catch (err) {
        next(err);
    }
});
// POST /api/auth/reset-password { token, email, password } — consumes the token.
router.post('/reset-password', async (req, res, next) => {
    try {
        const { token, email, password } = zod_1.z
            .object({
            token: zod_1.z.string().min(10),
            email: zod_1.z.string().email(),
            password: zod_1.z.string().min(6, 'Password must be at least 6 characters'),
        })
            .parse(req.body);
        const user = await prisma_1.prisma.user.findUnique({ where: { email: email.toLowerCase().trim() } });
        const hashed = crypto_1.default.createHash('sha256').update(token).digest('hex');
        if (!user ||
            !user.resetToken ||
            user.resetToken !== hashed ||
            !user.resetTokenExpiry ||
            user.resetTokenExpiry.getTime() < Date.now()) {
            return res.status(400).json({ error: 'This reset link is invalid or has expired. Please request a new one.' });
        }
        const hashedPassword = await bcryptjs_1.default.hash(password, 10);
        await prisma_1.prisma.user.update({
            where: { id: user.id },
            data: {
                password: hashedPassword,
                resetToken: null,
                resetTokenExpiry: null,
            },
        });
        (0, auditService_1.logActivity)({
            schoolId: user.schoolId,
            userId: user.id,
            userName: user.name,
            userEmail: user.email,
            userRole: user.role,
            action: 'PASSWORD_RESET',
            entity: 'User',
            entityId: user.id,
            description: 'Password reset via email link',
            method: 'POST',
            path: '/api/auth/reset-password',
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
        });
        res.json({ message: 'Password reset successfully. You can now log in with your new password.' });
    }
    catch (err) {
        next(err);
    }
});
// Public: list active schools for the teacher registration page's
// school picker (no auth required – only exposes id + name).
router.get('/schools', async (_req, res, next) => {
    try {
        const schools = await prisma_1.prisma.school.findMany({
            where: { isActive: true },
            select: { id: true, name: true },
            orderBy: { name: 'asc' },
        });
        res.json({ schools });
    }
    catch (err) {
        next(err);
    }
});
// Public email availability check for live sign-up validation. Returns only
// whether the email is already registered (no account details are exposed).
router.get('/check-email', async (req, res, next) => {
    try {
        const email = String(req.query.email || '').toLowerCase().trim();
        if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
            return res.status(400).json({ error: 'A valid email is required' });
        }
        const existing = await prisma_1.prisma.user.findUnique({ where: { email }, select: { id: true } });
        res.json({ exists: !!existing });
    }
    catch (err) {
        next(err);
    }
});
// School self-signup: creates a NEW school (tenant) together with its first
// ADMIN account in one atomic operation. Public – no auth required.
router.post('/register-school', async (req, res, next) => {
    try {
        const schoolSchema = zod_1.z.object({
            schoolName: zod_1.z.string().min(2, 'School name is required').max(120),
            adminName: zod_1.z.string().min(2, 'Admin name is required').max(120),
            email: zod_1.z.string().email(),
            phone: zod_1.z.string().max(30).optional(),
            password: zod_1.z.string().min(6, 'Password must be at least 6 characters'),
        });
        const data = schoolSchema.parse(req.body);
        const existingSchool = await prisma_1.prisma.school.findFirst({
            where: { name: { equals: data.schoolName, mode: 'insensitive' } },
        });
        const existingUser = await prisma_1.prisma.user.findUnique({ where: { email: data.email } });
        if (existingUser) {
            return res.status(409).json({ error: 'An account with this email already exists. Please log in instead.' });
        }
        // Registering an admin into an EXISTING school: the account is only
        // auto-valid if the school has no active admin yet (they become the
        // first admin). Otherwise the new admin is created INACTIVE and must be
        // approved/activated by an existing admin before their login works.
        if (existingSchool) {
            const adminCount = await prisma_1.prisma.user.count({
                where: { schoolId: existingSchool.id, role: 'ADMIN', isActive: true },
            });
            if (adminCount === 0) {
                // No active admin — this signup becomes the school's first admin.
                const hashedPassword = await bcryptjs_1.default.hash(data.password, 10);
                const admin = await (0, tenantContext_1.runWithTenant)(existingSchool.id, async () => {
                    const userIdCode = await idGeneratorService_1.idGeneratorService.claimNextId('ADMIN');
                    return prisma_1.prisma.user.create({
                        data: {
                            name: data.adminName,
                            email: data.email,
                            phone: data.phone || null,
                            password: hashedPassword,
                            role: 'ADMIN',
                            isActive: true,
                            schoolId: existingSchool.id,
                            userIdCode,
                        },
                    });
                });
                await (0, roles_2.ensureSystemRoles)(existingSchool.id);
                (0, auditService_1.logActivity)({
                    schoolId: existingSchool.id,
                    userId: admin.id,
                    userName: admin.name,
                    userEmail: admin.email,
                    userRole: 'ADMIN',
                    action: 'ADMIN_SIGNUP',
                    entity: 'User',
                    entityId: admin.id,
                    description: `Admin account ${admin.email} registered for existing school "${existingSchool.name}" (first admin)`,
                    method: 'POST',
                    path: '/api/auth/register-school',
                    ipAddress: req.ip,
                    userAgent: req.headers['user-agent'],
                });
                const token = jsonwebtoken_1.default.sign({ id: admin.id, role: 'ADMIN', roles: ['ADMIN'], schoolId: existingSchool.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
                return res.status(201).json({
                    token,
                    pendingApproval: false,
                    school: { id: existingSchool.id, name: existingSchool.name },
                    user: {
                        id: admin.id,
                        name: admin.name,
                        email: admin.email,
                        role: 'ADMIN',
                        roles: ['ADMIN'],
                        isActive: true,
                        schoolId: existingSchool.id,
                        userIdCode: admin.userIdCode,
                    },
                });
            }
            // School already has an active admin → the new admin account is
            // created inactive and needs approval before login is valid.
            const hashedPassword = await bcryptjs_1.default.hash(data.password, 10);
            const admin = await (0, tenantContext_1.runWithTenant)(existingSchool.id, async () => {
                const userIdCode = await idGeneratorService_1.idGeneratorService.claimNextId('ADMIN');
                return prisma_1.prisma.user.create({
                    data: {
                        name: data.adminName,
                        email: data.email,
                        phone: data.phone || null,
                        password: hashedPassword,
                        role: 'ADMIN',
                        isActive: false,
                        schoolId: existingSchool.id,
                        userIdCode,
                    },
                });
            });
            (0, auditService_1.logActivity)({
                schoolId: existingSchool.id,
                userId: admin.id,
                userName: admin.name,
                userEmail: admin.email,
                userRole: 'ADMIN',
                action: 'ADMIN_SIGNUP_PENDING',
                entity: 'User',
                entityId: admin.id,
                description: `Admin account ${admin.email} registered for "${existingSchool.name}" — pending approval by an existing admin`,
                method: 'POST',
                path: '/api/auth/register-school',
                ipAddress: req.ip,
                userAgent: req.headers['user-agent'],
            });
            return res.status(201).json({
                pendingApproval: true,
                message: 'Registration received. Your account will be valid once an existing administrator approves it.',
                user: {
                    id: admin.id,
                    name: admin.name,
                    email: admin.email,
                    role: 'ADMIN',
                    isActive: false,
                    schoolId: existingSchool.id,
                },
            });
        }
        const hashedPassword = await bcryptjs_1.default.hash(data.password, 10);
        // Derive a unique subdomain slug from the school name (the column is
        // globally unique, and Mongo treats nulls as duplicates too).
        const baseSlug = data.schoolName
            .toLowerCase()
            .replace(/[^a-z0-9]+/g, '-')
            .replace(/^-+|-+$/g, '')
            .slice(0, 40) || 'school';
        let subdomain = baseSlug;
        for (let i = 2; i < 100; i++) {
            const taken = await prisma_1.prisma.school.findUnique({ where: { subdomain } });
            if (!taken)
                break;
            subdomain = `${baseSlug}-${i}`;
        }
        // Create the school tenant first, then the admin user inside its tenant
        // context so the ID generator can assign an ADMIN code.
        const school = await prisma_1.prisma.school.create({ data: { name: data.schoolName, subdomain } });
        let admin;
        try {
            admin = await (0, tenantContext_1.runWithTenant)(school.id, async () => {
                const userIdCode = await idGeneratorService_1.idGeneratorService.claimNextId('ADMIN');
                return prisma_1.prisma.$transaction(async (tx) => {
                    const createdAdmin = await tx.user.create({
                        data: {
                            name: data.adminName,
                            email: data.email,
                            phone: data.phone || null,
                            password: hashedPassword,
                            role: 'ADMIN',
                            isActive: true,
                            schoolId: school.id,
                            userIdCode,
                        },
                    });
                    return createdAdmin;
                });
            });
            // Seed ALL default system roles with their real privilege sets
            // (ADMIN gets every page, TEACHER/STUDENT/PARENT get theirs). Without
            // this the admin logs in with zero privileges and the app bounces
            // them straight back to /login. ensureSystemRoles is idempotent and
            // is the same seeder the roles page uses.
            await (0, roles_2.ensureSystemRoles)(school.id);
        }
        catch (err) {
            // Roll the new school back so a half-created tenant isn't left behind
            await prisma_1.prisma.school.delete({ where: { id: school.id } }).catch(() => { });
            throw err;
        }
        (0, auditService_1.logActivity)({
            schoolId: school.id,
            userId: admin.id,
            userName: admin.name,
            userEmail: admin.email,
            userRole: 'ADMIN',
            action: 'SCHOOL_SIGNUP',
            entity: 'School',
            entityId: school.id,
            description: `School "${school.name}" registered with admin account ${admin.email}`,
            method: 'POST',
            path: '/api/auth/register-school',
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
        });
        const token = jsonwebtoken_1.default.sign({ id: admin.id, role: 'ADMIN', roles: ['ADMIN'], schoolId: school.id }, process.env.JWT_SECRET, { expiresIn: '7d' });
        res.status(201).json({
            token,
            school: { id: school.id, name: school.name },
            user: {
                id: admin.id,
                name: admin.name,
                email: admin.email,
                role: 'ADMIN',
                roles: ['ADMIN'],
                isActive: true,
                schoolId: school.id,
                userIdCode: admin.userIdCode,
            },
        });
    }
    catch (err) {
        if (err?.name === 'ZodError') {
            return res.status(400).json({ error: err.issues?.[0]?.message || 'Invalid input' });
        }
        next(err);
    }
});
// Register a new user (staff/admin – not for students)
router.post('/register', async (req, res, next) => {
    try {
        const data = authValidation_1.registerSchema.parse(req.body);
        const hashedPassword = await bcryptjs_1.default.hash(data.password, 10);
        const { schoolId } = data;
        if (!schoolId) {
            return res.status(400).json({ error: 'schoolId is required' });
        }
        // Friendly duplicate-email error instead of a raw Prisma unique violation
        const existing = await prisma_1.prisma.user.findUnique({ where: { email: data.email } });
        if (existing) {
            return res.status(409).json({ error: 'An account with this email already exists. Please log in instead.' });
        }
        const school = await prisma_1.prisma.school.findUnique({ where: { id: schoolId } });
        if (!school) {
            return res.status(400).json({ error: 'Invalid school' });
        }
        // ----- Auto / Manual ID assignment (AUTO is the default) -----
        // Create the user and their role-specific profile record atomically
        // so all necessary tables are populated together.
        // Auth routes are public (mounted before the global tenant middleware),
        // so we establish the tenant context explicitly — the ID generator reads
        // the tenant via AsyncLocalStorage and would otherwise throw
        // "Tenant context missing".
        const user = await (0, tenantContext_1.runWithTenant)(schoolId, async () => {
            const idMode = data.idMode === 'MANUAL' ? 'MANUAL' : 'AUTO';
            const customId = data.customId;
            let userIdCode;
            if (idMode === 'MANUAL' && customId?.trim()) {
                userIdCode = await idGeneratorService_1.idGeneratorService.registerManualId(data.role, customId);
            }
            else {
                userIdCode = await idGeneratorService_1.idGeneratorService.claimNextId(data.role);
            }
            return prisma_1.prisma.$transaction(async (tx) => {
                const createdUser = await tx.user.create({
                    data: {
                        name: data.name,
                        email: data.email,
                        password: hashedPassword,
                        role: data.role,
                        // Self-registered teachers may log in to complete their profile
                        // setup, but their registration stays PENDING until an admin
                        // approves it (see teacherRegistrationService.approve).
                        // Admins registering into a school with an active admin are
                        // created inactive (pendingApproval path); the first admin of a
                        // school activates instantly.
                        isActive: data.role === 'ADMIN' ? false : true,
                        schoolId,
                        userIdCode,
                    },
                });
                if (data.role === 'STUDENT') {
                    await tx.student.create({
                        data: {
                            userId: createdUser.id,
                            name: data.name,
                            gender: data.gender || '',
                            dateOfBirth: data.dateOfBirth ? new Date(data.dateOfBirth) : null,
                            address: data.address,
                            classId: data.classId || '',
                            armId: data.armId || '',
                            schoolId,
                            admissionNumber: userIdCode,
                        },
                    });
                }
                else if (data.role === 'TEACHER') {
                    await tx.teacher.create({
                        data: {
                            userId: createdUser.id,
                            name: data.name,
                            email: data.email,
                            gender: data.gender || null,
                            phone: data.phone || '',
                            schoolId,
                            registrationStatus: 'PENDING',
                        },
                    });
                }
                else if (data.role === 'PARENT') {
                    await tx.parent.create({
                        data: {
                            userId: createdUser.id,
                            name: data.name,
                            email: data.email,
                            phone: data.phone || '',
                            schoolId,
                        },
                    });
                }
                return createdUser;
            });
        });
        // A pending-approval admin must NOT receive a session — they are told
        // their account awaits approval by an existing admin instead.
        if (!user.isActive) {
            return res.status(201).json({
                pendingApproval: true,
                message: 'Registration received. Your account will be valid once an existing administrator approves it.',
                user: {
                    id: user.id,
                    name: user.name,
                    email: user.email,
                    role: user.role,
                    isActive: user.isActive,
                    schoolId,
                },
            });
        }
        const token = jsonwebtoken_1.default.sign({ id: user.id, role: user.role, roles: user.roles || [user.role], schoolId }, process.env.JWT_SECRET, { expiresIn: '7d' });
        res.status(201).json({
            token,
            pendingApproval: false,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role,
                roles: user.roles || [user.role],
                isActive: user.isActive,
                schoolId,
                allowedPages: user.allowedPages || [],
                userIdCode: user.userIdCode,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
// Login – no schoolId in request; derived from the user record
router.post('/login', async (req, res, next) => {
    try {
        const { email, password } = authValidation_1.loginSchema.parse(req.body);
        const user = await prisma_1.prisma.user.findUnique({
            where: { email },
            include: {
                student: true,
                teacher: true,
                parent: true,
            },
        });
        if (!user)
            return res.status(401).json({ error: 'Invalid credentials' });
        const valid = await bcryptjs_1.default.compare(password, user.password);
        if (!valid)
            return res.status(401).json({ error: 'Invalid credentials' });
        // Active status checks
        if (user.role === 'STUDENT' && user.student && !user.student.isActive) {
            return res.status(403).json({ error: 'Your student account is suspended. Contact admin.' });
        }
        if (user.role === 'TEACHER' && user.teacher && !user.teacher.isActive) {
            const status = user.teacher.registrationStatus;
            return res.status(403).json({
                error: status === 'REJECTED'
                    ? 'Your registration was rejected. Contact the school admin.'
                    : 'Your teacher account is suspended. Contact admin.',
            });
        }
        if (!user.isActive) {
            return res.status(403).json({ error: 'Your account is inactive. Contact admin.' });
        }
        // Normalize roles: always include the legacy primary role
        const roles = Array.from(new Set([...(user.roles || []), user.role]));
        const rolePrivileges = await (0, roles_1.resolvePrivileges)(user.schoolId, roles);
        // If the admin saved an explicit page list for this user, that list IS
        // their access (override). Otherwise they fall back to role defaults.
        const privileges = (user.allowedPages || []).length > 0
            ? Array.from(new Set(user.allowedPages))
            : rolePrivileges;
        const token = jsonwebtoken_1.default.sign({
            id: user.id,
            role: user.role,
            roles,
            privileges,
            schoolId: user.schoolId,
            name: user.name,
            email: user.email,
        }, process.env.JWT_SECRET, { expiresIn: '7d' });
        // Audit: successful login
        (0, auditService_1.logActivity)({
            schoolId: user.schoolId,
            userId: user.id,
            userName: user.name,
            userEmail: user.email,
            userRole: user.role,
            action: 'LOGIN',
            entity: 'Auth',
            description: `Logged in`,
            method: 'POST',
            path: '/api/auth/login',
            ipAddress: req.ip,
            userAgent: req.headers['user-agent'],
        });
        res.json({
            token,
            user: {
                id: user.id,
                name: user.name,
                email: user.email,
                role: user.role,
                roles,
                privileges,
                isActive: user.isActive,
                schoolId: user.schoolId,
                allowedPages: user.allowedPages || [],
            },
        });
    }
    catch (err) {
        next(err);
    }
});
// Student login using admission number + armId
// (schoolId is derived from the student record)
router.post('/student-login', async (req, res, next) => {
    try {
        const { admissionNumber, armId } = req.body;
        if (!admissionNumber || !armId) {
            return res.status(400).json({ error: 'Admission number and arm ID are required' });
        }
        const student = await prisma_1.prisma.student.findFirst({
            where: {
                admissionNumber,
                armId,
            },
            include: {
                arm: { include: { class: true } },
                school: { select: { id: true, name: true } },
            },
        });
        if (!student) {
            return res.status(404).json({ error: 'Student not found in this arm' });
        }
        if (!student.isActive) {
            return res.status(403).json({ error: 'Your account is suspended. Please contact the administrator.' });
        }
        const token = jsonwebtoken_1.default.sign({
            id: student.id,
            role: 'STUDENT',
            admissionNumber: student.admissionNumber,
            schoolId: student.schoolId,
        }, process.env.JWT_SECRET, { expiresIn: '2h' });
        res.json({
            token,
            student: {
                id: student.id,
                name: student.name,
                admissionNumber: student.admissionNumber,
                className: student.arm?.class?.name,
                armLetter: student.arm?.letter,
                schoolId: student.schoolId,
                schoolName: student.school?.name,
            },
        });
    }
    catch (err) {
        next(err);
    }
});
// Get current authenticated user (for staff/admin)
router.get('/me', auth_1.authMiddleware, async (req, res, next) => {
    try {
        const userId = req.user?.id;
        if (!userId)
            return res.status(401).json({ error: 'Unauthorized' });
        const user = await prisma_1.prisma.user.findUnique({
            where: { id: userId },
            include: {
                student: true,
                teacher: true,
                parent: true,
                school: { select: { id: true, name: true } },
            },
        });
        if (!user)
            return res.status(404).json({ error: 'User not found' });
        // The school's assigned subscription (stored by schoolId on Subscription).
        const subscription = user.schoolId
            ? await prisma_1.prisma.subscription.findUnique({
                where: { schoolId: user.schoolId },
                include: { plan: true },
            })
            : null;
        // Effective bundled tokens: per-assignment override if the super admin set
        // one at assign time, otherwise the plan's default allowance.
        const effectiveTokenAllowance = subscription
            ? (subscription.aiTokenAllowance ?? subscription.plan.aiTokenAllowance)
            : 0;
        const profile = user.student || user.teacher || user.parent;
        // Resolve roles + effective privileges fresh from the DB so that role or
        // privilege changes made by an admin apply without requiring a re-login.
        const roles = Array.from(new Set([...(user.roles || []), user.role]));
        // Explicit allowedPages list saved by an admin overrides role defaults.
        const privileges = (user.allowedPages || []).length > 0
            ? Array.from(new Set(user.allowedPages))
            : await (0, roles_1.resolvePrivileges)(user.schoolId, roles);
        res.json({
            id: user.id,
            name: profile?.name || user.name,
            email: user.email,
            role: user.role,
            roles,
            privileges,
            allowedPages: user.allowedPages || [],
            isActive: user.isActive,
            schoolId: user.schoolId,
            school: user.school,
            // The school's assigned subscription plan — drives the school-facing
            // billing view. STUDENT_BASED plans show price = snapshot × rate.
            subscription: subscription
                ? {
                    planName: subscription.plan.name,
                    planType: subscription.plan.type,
                    perStudentRate: subscription.plan.perStudentRate,
                    // Effective bundled tokens: assignment override ?? plan default
                    aiTokenAllowance: effectiveTokenAllowance,
                    tokenIsOverride: subscription.aiTokenAllowance != null,
                    billingCycle: subscription.billingCycle,
                    pricePerCycle: subscription.pricePerCycle,
                    studentSnapshotCount: subscription.studentSnapshotCount,
                    status: subscription.status,
                    trial: subscription.trial,
                    endDate: subscription.endDate,
                }
                : null,
            profile,
        });
    }
    catch (err) {
        next(err);
    }
});
// Public-ish plans catalogue for the signed-in school (admin/teacher portal):
// shows the ONE canonical ACTIVE plan (Pay Per Student) so the school can see
// what billing applies to it. NOTE: school-management features are FREE until
// the platform assigns this plan; Edufy AI is always gated by the token
// wallet regardless of plan. Marketing-safe fields only.
router.get('/plans', auth_1.authMiddleware, async (req, res, next) => {
    try {
        const plans = await prisma_1.prisma.subscriptionPlan.findMany({
            where: { isActive: true },
            orderBy: [{ monthlyPrice: 'asc' }, { createdAt: 'asc' }],
            select: {
                id: true,
                name: true,
                description: true,
                tagline: true,
                type: true,
                monthlyPrice: true,
                perStudentRate: true,
                aiTokenAllowance: true,
                maxStudents: true,
                features: true,
                featured: true,
                gracePeriodDays: true,
            },
        });
        res.json({ plans });
    }
    catch (err) {
        next(err);
    }
});
exports.default = router;

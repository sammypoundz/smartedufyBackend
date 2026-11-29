"use strict";
var __importDefault = (this && this.__importDefault) || function (mod) {
    return (mod && mod.__esModule) ? mod : { "default": mod };
};
Object.defineProperty(exports, "__esModule", { value: true });
exports.staffService = exports.ensureArmForClass = exports.buildStaffResponse = void 0;
const db_1 = __importDefault(require("../config/db"));
const bcryptjs_1 = __importDefault(require("bcryptjs"));
const tenantContext_1 = require("../utils/tenantContext");
// ---------- Helper: build staff response ----------
const buildStaffResponse = async (user) => {
    // Multi-role aware: a user may hold TEACHER as a secondary role
    // (e.g. roles = [ACCOUNTANT, TEACHER]), not just as the primary role.
    const heldRoles = Array.from(new Set([...(user.roles || []), user.role])).filter(Boolean);
    let teacherData = null;
    if (heldRoles.includes('TEACHER')) {
        teacherData = await db_1.default.teacher.findUnique({
            where: { userId: user.id },
            include: {
                arms: { include: { class: true } },
                subjectArms: { include: { subject: true, arm: { include: { class: true } } } },
            },
        });
    }
    const staff = {
        id: user.id,
        name: user.name || '',
        email: user.email,
        role: user.role,
        roles: heldRoles,
        isActive: user.isActive,
        createdAt: user.createdAt,
    };
    if (heldRoles.includes('TEACHER') && teacherData) {
        const arms = teacherData.arms || [];
        const subjectArms = teacherData.subjectArms || [];
        staff.teacherType = arms.length > 0 ? 'class_teacher' :
            (subjectArms.length > 0 ? 'subject_teacher' : null);
        staff.assignedClass = arms[0]?.class?.name || null;
        staff.assignedSubjects = subjectArms.map((sa) => ({
            subject: sa.subject.name,
            class: sa.arm?.class?.name || '',
        }));
    }
    else {
        staff.teacherType = null;
        staff.assignedClass = null;
        staff.assignedSubjects = [];
    }
    return staff;
};
exports.buildStaffResponse = buildStaffResponse;
// Helper to ensure an arm exists for a class name, creating a default
// "A" arm when the class has none yet. Returns the arm id (or null when the
// class itself doesn't exist). Keeps form-teacher / subject-teacher
// assignment working even for freshly registered classes without arms.
const ensureArmForClass = async (db, className, schoolId) => {
    if (!className)
        return null;
    const klass = await db.class.findFirst({
        where: { name: className, schoolId },
    });
    if (!klass)
        return null;
    let arm = await db.arm.findFirst({
        where: { classId: klass.id, schoolId },
    });
    if (!arm) {
        arm = await db.arm.create({
            data: { letter: 'A', classId: klass.id, schoolId },
        });
    }
    return arm.id;
};
exports.ensureArmForClass = ensureArmForClass;
// Helper to safely parse assignedSubjects (for bulk upload)
const parseAssignedSubjects = (subjects) => {
    if (!subjects)
        return [];
    if (Array.isArray(subjects))
        return subjects;
    if (typeof subjects === 'string') {
        try {
            const parsed = JSON.parse(subjects);
            return Array.isArray(parsed) ? parsed : [];
        }
        catch {
            return [];
        }
    }
    return [];
};
// ---------- Service ----------
exports.staffService = {
    // Get all staff (users with staff roles) – middleware adds schoolId
    getAllStaff: async () => {
        const STAFF_ROLES = ['ADMIN', 'TEACHER', 'PRINCIPAL', 'BURSAR', 'ACCOUNTANT', 'LIBRARIAN'];
        // Multi-role aware: include users whose primary role OR any secondary
        // role (in `roles`) is a staff role — including custom roles created on
        // the Roles & Privileges page (they are neither parents nor students).
        const users = await db_1.default.user.findMany({
            where: {
                AND: [
                    { role: { notIn: ['PARENT', 'STUDENT'] } },
                    {
                        OR: [
                            { role: { in: STAFF_ROLES } },
                            { roles: { hasSome: STAFF_ROLES } },
                            // Custom-role-only users: they hold at least one role that is
                            // not a system role (parent/student were excluded above).
                            // Prisma has no NOT-hasSome on scalars, so fetch everyone with
                            // a roles array and filter custom-role-only users in memory.
                            {
                                roles: { isEmpty: false },
                            },
                        ],
                    },
                ],
            },
            orderBy: { createdAt: 'desc' },
        });
        // Drop users whose roles contain ONLY system roles not in STAFF_ROLES
        // (e.g. PARENT/STUDENT as secondary roles) — they are not staff.
        const ALL_SYSTEM = ['ADMIN', 'TEACHER', 'PRINCIPAL', 'VICE_PRINCIPAL', 'BURSAR', 'ACCOUNTANT', 'LIBRARIAN', 'PARENT', 'STUDENT'];
        const filtered = users.filter((u) => {
            const held = [...(u.roles || []), u.role].filter(Boolean);
            const staffRoles = held.filter((r) => STAFF_ROLES.includes(r));
            if (staffRoles.length)
                return true;
            // No staff system role: keep only if they hold a custom (non-system) role.
            return held.some((r) => !ALL_SYSTEM.includes(r));
        });
        return Promise.all(filtered.map(exports.buildStaffResponse));
    },
    getStaffById: async (id) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error('Tenant context missing');
        const user = await db_1.default.user.findUnique({
            where: { id, schoolId: tenantId },
        });
        if (!user)
            return null;
        return (0, exports.buildStaffResponse)(user);
    },
    createStaff: async (data) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error('Tenant context missing');
        const { name, email, role, roles: explicitRoles, extraRoles, hashedPassword, teacherType, assignedClass, assignedSubjects } = data;
        // Dual-role support: secondary roles chosen in the staff form (e.g. an
        // Accountant who also teaches) are stored in User.roles so privilege
        // resolution, the Teachers page and teacher functions all see them.
        // When `roles` is provided explicitly (custom primary role), use it.
        const roles = explicitRoles
            ? Array.from(new Set([...explicitRoles, role]))
            : Array.from(new Set([...(extraRoles || []), role]));
        const isTeacher = roles.includes('TEACHER');
        // Create the user and any role-specific records atomically
        const user = await db_1.default.$transaction(async (tx) => {
            const createdUser = await tx.user.create({
                data: {
                    name,
                    email,
                    password: hashedPassword,
                    role,
                    roles,
                    isActive: true,
                    schoolId: tenantId,
                },
            });
            if (isTeacher) {
                const teacher = await tx.teacher.create({
                    data: {
                        name: name || '',
                        email,
                        userId: createdUser.id,
                        schoolId: tenantId,
                    },
                });
                if (teacherType === 'class_teacher' && assignedClass) {
                    // Auto-create a default "A" arm when the class has none yet so the
                    // form teacher always lands on a concrete arm.
                    const armId = await (0, exports.ensureArmForClass)(tx, assignedClass, tenantId);
                    if (armId) {
                        await tx.arm.update({
                            where: { id: armId, schoolId: tenantId },
                            data: { teacherId: teacher.id },
                        });
                    }
                }
                if (teacherType === 'subject_teacher' && assignedSubjects?.length) {
                    for (const subj of assignedSubjects) {
                        const subject = await tx.subject.findFirst({
                            where: { name: subj.subject, schoolId: tenantId },
                        });
                        // Auto-create a default "A" arm when the class has none yet.
                        const armId = await (0, exports.ensureArmForClass)(tx, subj.class, tenantId);
                        if (subject && armId) {
                            // Upsert so an already-existing SubjectArm row (e.g. created
                            // for another teacher) doesn't violate the unique constraint.
                            await tx.subjectArm.upsert({
                                where: {
                                    schoolId_subjectId_armId: {
                                        schoolId: tenantId,
                                        subjectId: subject.id,
                                        armId,
                                    },
                                },
                                update: { teacherId: teacher.id },
                                create: {
                                    subjectId: subject.id,
                                    armId,
                                    teacherId: teacher.id,
                                    schoolId: tenantId,
                                },
                            });
                        }
                    }
                }
            }
            return createdUser;
        });
        return (0, exports.buildStaffResponse)(user);
    },
    updateStaff: async (id, data) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error('Tenant context missing');
        const { name, email, role, roles: explicitRoles, extraRoles, teacherType, assignedClass, assignedSubjects } = data;
        const user = await db_1.default.user.findUnique({
            where: { id, schoolId: tenantId },
        });
        if (!user)
            throw new Error('Staff not found');
        const userUpdateData = {};
        if (name !== undefined)
            userUpdateData.name = name;
        if (email !== undefined)
            userUpdateData.email = email;
        if (role !== undefined)
            userUpdateData.role = role;
        // Dual-role support: `extraRoles` carries the secondary roles chosen in
        // the staff form. When provided, rebuild the full roles array (always
        // including the effective primary role) so editing a user keeps every
        // role they hold.
        if (explicitRoles !== undefined) {
            // Explicit roles array (custom-role aware) wins when provided.
            userUpdateData.roles = Array.from(new Set([...explicitRoles, ...(role !== undefined ? [role] : [])]));
        }
        else if (extraRoles !== undefined) {
            const primary = role !== undefined ? role : user.role;
            userUpdateData.roles = Array.from(new Set([...(extraRoles || []), primary]));
        }
        const updatedUser = await db_1.default.user.update({
            where: { id, schoolId: tenantId },
            data: userUpdateData,
        });
        // Handle teacher sync — TEACHER may be primary or a secondary role.
        const effectiveRoles = Array.from(new Set([...(userUpdateData.roles || []), userUpdateData.role || user.role])).filter(Boolean);
        if (effectiveRoles.includes('TEACHER')) {
            let teacher = await db_1.default.teacher.findUnique({
                where: { userId: id, schoolId: tenantId },
            });
            if (!teacher) {
                teacher = await db_1.default.teacher.create({
                    data: {
                        name: (name !== undefined ? name : user.name) || '',
                        email: (email !== undefined ? email : user.email) || '',
                        userId: id,
                        schoolId: tenantId,
                    },
                });
            }
            else {
                const teacherUpdateData = {};
                if (name !== undefined)
                    teacherUpdateData.name = name;
                if (email !== undefined)
                    teacherUpdateData.email = email;
                if (Object.keys(teacherUpdateData).length > 0) {
                    teacher = await db_1.default.teacher.update({
                        where: { id: teacher.id, schoolId: tenantId },
                        data: teacherUpdateData,
                    });
                }
            }
            // Clear existing assignments (tenant-scoped).
            // NOTE: SubjectArm rows are detached (teacherId set to null) rather than
            // deleted — the subject+arm row itself must survive because it carries
            // the unique (schoolId, subjectId, armId) identity used elsewhere.
            await db_1.default.arm.updateMany({
                where: { teacherId: teacher.id, schoolId: tenantId },
                data: { teacherId: null },
            });
            await db_1.default.subjectArm.updateMany({
                where: { teacherId: teacher.id, schoolId: tenantId },
                data: { teacherId: null },
            });
            // Class teacher assignment (auto-creates a default "A" arm when the
            // class has none yet so the form teacher always lands on a real arm)
            if (teacherType === 'class_teacher' && assignedClass) {
                const armId = await (0, exports.ensureArmForClass)(db_1.default, assignedClass, tenantId);
                if (armId) {
                    await db_1.default.arm.update({
                        where: { id: armId, schoolId: tenantId },
                        data: { teacherId: teacher.id },
                    });
                }
            }
            // Subject teacher assignments
            if (teacherType === 'subject_teacher' && assignedSubjects?.length) {
                for (const subj of assignedSubjects) {
                    const subject = await db_1.default.subject.findFirst({
                        where: { name: subj.subject, schoolId: tenantId },
                    });
                    // Auto-create a default "A" arm when the class has none yet.
                    const armId = await (0, exports.ensureArmForClass)(db_1.default, subj.class, tenantId);
                    if (subject && armId) {
                        // Upsert: a SubjectArm row for this subject+arm may already exist
                        // (unassigned or held by another teacher). Creating it again would
                        // violate @@unique([schoolId, subjectId, armId]) and 500 the
                        // request — attach this teacher to the row instead.
                        await db_1.default.subjectArm.upsert({
                            where: {
                                schoolId_subjectId_armId: {
                                    schoolId: tenantId,
                                    subjectId: subject.id,
                                    armId,
                                },
                            },
                            update: { teacherId: teacher.id },
                            create: {
                                subjectId: subject.id,
                                armId,
                                teacherId: teacher.id,
                                schoolId: tenantId,
                            },
                        });
                    }
                }
            }
        }
        else if (role !== undefined) {
            // Only remove the Teacher profile when the primary role was EXPLICITLY
            // changed away from TEACHER. The else-branch used to run on every
            // update (even a simple name edit of a non-teacher), silently deleting
            // the Teacher profile of dual-role users (e.g. ACCOUNTANT + TEACHER).
            const heldRoles = Array.from(new Set([...(updatedUser.roles || []), updatedUser.role])).filter(Boolean);
            if (!heldRoles.includes('TEACHER')) {
                const teacher = await db_1.default.teacher.findUnique({
                    where: { userId: id, schoolId: tenantId },
                });
                if (teacher) {
                    await db_1.default.teacher.delete({
                        where: { id: teacher.id, schoolId: tenantId },
                    });
                }
            }
        }
        return (0, exports.buildStaffResponse)(updatedUser);
    },
    deleteStaff: async (id) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error('Tenant context missing');
        const user = await db_1.default.user.findUnique({
            where: { id, schoolId: tenantId },
        });
        if (!user)
            throw new Error('Staff not found');
        // Delete all related records atomically so no orphaned rows remain
        // (Payroll has onDelete: Cascade and cleans itself up)
        await db_1.default.$transaction(async (tx) => {
            if (user.role === 'TEACHER') {
                const teacher = await tx.teacher.findUnique({
                    where: { userId: id, schoolId: tenantId },
                });
                if (teacher) {
                    // Release arms and subject-arm assignments
                    await tx.arm.updateMany({
                        where: { teacherId: teacher.id, schoolId: tenantId },
                        data: { teacherId: null },
                    });
                    await tx.subjectArm.updateMany({
                        where: { teacherId: teacher.id, schoolId: tenantId },
                        data: { teacherId: null },
                    });
                    await tx.subjectTeacher.deleteMany({
                        where: { teacherId: teacher.id, schoolId: tenantId },
                    });
                    await tx.teacher.delete({
                        where: { id: teacher.id, schoolId: tenantId },
                    });
                }
            }
            await tx.user.delete({
                where: { id, schoolId: tenantId },
            });
        });
        return { message: 'Staff deleted successfully' };
    },
    bulkCreateStaff: async (rows) => {
        const tenantId = (0, tenantContext_1.getCurrentTenantId)();
        if (!tenantId)
            throw new Error('Tenant context missing');
        const results = {
            created: [],
            errors: [],
        };
        const STAFF_ROLES = ['ADMIN', 'TEACHER', 'PRINCIPAL', 'BURSAR', 'ACCOUNTANT', 'LIBRARIAN'];
        const roleMap = {
            Principal: 'PRINCIPAL',
            Teacher: 'TEACHER',
            Accountant: 'ACCOUNTANT',
            Admin: 'ADMIN',
            Librarian: 'LIBRARIAN',
            Bursar: 'BURSAR',
        };
        for (const row of rows) {
            try {
                const { name, email, role, teacherType, assignedClass, assignedSubjects } = row;
                if (!name || !email || !role) {
                    results.errors.push({ row, error: 'Missing required fields' });
                    continue;
                }
                const enumRole = roleMap[role];
                if (!enumRole || !STAFF_ROLES.includes(enumRole)) {
                    results.errors.push({ row, error: 'Invalid role' });
                    continue;
                }
                const hashedPassword = await bcryptjs_1.default.hash('password123', 10);
                const subjectsArray = parseAssignedSubjects(assignedSubjects);
                const user = await exports.staffService.createStaff({
                    name,
                    email,
                    role: enumRole,
                    hashedPassword,
                    teacherType,
                    assignedClass,
                    assignedSubjects: subjectsArray,
                });
                results.created.push(user);
            }
            catch (err) {
                results.errors.push({ row, error: err.message });
            }
        }
        return results;
    },
};

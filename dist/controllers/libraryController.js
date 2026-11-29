"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
exports._iso = exports.libraryController = exports.pushToFeesSchema = exports.assignBookFeeSchema = exports.issueBookSchema = exports.updateBookSchema = exports.createBookSchema = void 0;
const zod_1 = require("zod");
const prisma_1 = require("../config/prisma");
const tenantContext_1 = require("../utils/tenantContext");
// Express query values can be string | string[] | undefined.
const qs = (v) => typeof v === "string" && v.length > 0 ? v : undefined;
// ---------- Validation schemas ----------
exports.createBookSchema = zod_1.z.object({
    title: zod_1.z.string().min(1),
    author: zod_1.z.string().optional(),
    isbn: zod_1.z.string().optional(),
    category: zod_1.z.string().optional(),
    price: zod_1.z.coerce.number().min(0).default(0),
    totalCopies: zod_1.z.coerce.number().int().min(0).default(0),
});
exports.updateBookSchema = exports.createBookSchema.partial();
exports.issueBookSchema = zod_1.z.object({
    bookId: zod_1.z.string().min(1),
    studentId: zod_1.z.string().min(1),
    dueDate: zod_1.z.coerce.date(),
    notes: zod_1.z.string().optional(),
});
exports.assignBookFeeSchema = zod_1.z.object({
    bookId: zod_1.z.string().min(1),
    classId: zod_1.z.string().min(1),
    amount: zod_1.z.coerce.number().min(0).optional(), // defaults to book price
});
exports.pushToFeesSchema = zod_1.z.object({
    bookId: zod_1.z.string().min(1),
    feeStructureId: zod_1.z.string().min(1),
    onlyPaid: zod_1.z.coerce.boolean().default(true),
});
const iso = (d) => d.toISOString();
exports.libraryController = {
    // ================= BOOKS =================
    // GET /api/library/books?search=&page=&limit=
    getBooks: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const search = qs(req.query.search) || "";
            const page = Math.max(1, parseInt(req.query.page) || 1);
            const limit = Math.min(200, parseInt(req.query.limit) || 50);
            const where = { schoolId: tenantId };
            if (search) {
                where.OR = [
                    { title: { contains: search, mode: "insensitive" } },
                    { author: { contains: search, mode: "insensitive" } },
                    { isbn: { contains: search, mode: "insensitive" } },
                ];
            }
            const [data, total] = await Promise.all([
                prisma_1.prisma.book.findMany({
                    where,
                    orderBy: { createdAt: "desc" },
                    skip: (page - 1) * limit,
                    take: limit,
                }),
                prisma_1.prisma.book.count({ where }),
            ]);
            res.json({
                data,
                total,
                page,
                limit,
                totalPages: Math.ceil(total / limit),
            });
        }
        catch (err) {
            console.error("[library.getBooks]", err);
            res.status(500).json({ error: "Failed to fetch books" });
        }
    },
    // POST /api/library/books
    createBook: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const data = exports.createBookSchema.parse(req.body);
            const book = await prisma_1.prisma.book.create({
                data: {
                    ...data,
                    schoolId: tenantId,
                    availableCopies: data.totalCopies,
                },
            });
            res.status(201).json(book);
        }
        catch (err) {
            if (err.name === "ZodError")
                return res.status(400).json({ error: err.errors });
            console.error("[library.createBook]", err);
            res.status(500).json({ error: "Failed to create book" });
        }
    },
    // PUT /api/library/books/:id
    updateBook: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const data = exports.updateBookSchema.parse(req.body);
            const existing = await prisma_1.prisma.book.findUnique({
                where: { id: qs(req.params.id) },
            });
            if (!existing || existing.schoolId !== tenantId) {
                return res.status(404).json({ error: "Book not found" });
            }
            // Adjust availability when totalCopies changes.
            let availableCopies = existing.availableCopies;
            if (data.totalCopies !== undefined) {
                const onLoan = existing.totalCopies - existing.availableCopies;
                availableCopies = Math.max(0, data.totalCopies - onLoan);
            }
            const book = await prisma_1.prisma.book.update({
                where: { id: qs(req.params.id) },
                data: { ...data, availableCopies },
            });
            res.json(book);
        }
        catch (err) {
            if (err.name === "ZodError")
                return res.status(400).json({ error: err.errors });
            console.error("[library.updateBook]", err);
            res.status(500).json({ error: "Failed to update book" });
        }
    },
    // DELETE /api/library/books/:id
    deleteBook: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const book = await prisma_1.prisma.book.findUnique({
                where: { id: qs(req.params.id) },
            });
            if (!book || book.schoolId !== tenantId) {
                return res.status(404).json({ error: "Book not found" });
            }
            const activeLoans = await prisma_1.prisma.bookLoan.count({
                where: { bookId: qs(req.params.id), status: "ON_LOAN" },
            });
            if (activeLoans > 0) {
                return res
                    .status(400)
                    .json({
                    error: `Cannot delete: ${activeLoans} copy/copies still on loan`,
                });
            }
            await prisma_1.prisma.bookLoan.deleteMany({ where: { bookId: qs(req.params.id) } });
            await prisma_1.prisma.bookFee.deleteMany({ where: { bookId: qs(req.params.id) } });
            await prisma_1.prisma.book.delete({ where: { id: qs(req.params.id) } });
            res.status(204).send();
        }
        catch (err) {
            console.error("[library.deleteBook]", err);
            res.status(500).json({ error: "Failed to delete book" });
        }
    },
    // ================= LENDING =================
    // GET /api/library/loans?status=ON_LOAN|RETURNED|OVERDUE&classId=&studentId=
    getLoans: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const { status, classId, studentId } = req.query;
            const where = { schoolId: tenantId };
            if (status === "OVERDUE") {
                where.status = "ON_LOAN";
                where.dueDate = { lt: new Date() };
            }
            else if (status) {
                where.status = status;
            }
            if (studentId)
                where.studentId = studentId;
            if (classId)
                where.student = { classId };
            const loans = await prisma_1.prisma.bookLoan.findMany({
                where,
                orderBy: { issuedAt: "desc" },
                take: 500,
                include: {
                    book: { select: { title: true, author: true, category: true } },
                    student: {
                        select: {
                            name: true,
                            admissionNumber: true,
                            studentCode: true,
                            classId: true,
                            class: { select: { name: true } },
                        },
                    },
                },
            });
            res.json(loans);
        }
        catch (err) {
            console.error("[library.getLoans]", err);
            res.status(500).json({ error: "Failed to fetch loans" });
        }
    },
    // POST /api/library/loans — issue a book
    issueBook: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const data = exports.issueBookSchema.parse(req.body);
            const book = await prisma_1.prisma.book.findUnique({ where: { id: data.bookId } });
            if (!book || book.schoolId !== tenantId) {
                return res.status(404).json({ error: "Book not found" });
            }
            if (book.availableCopies <= 0) {
                return res
                    .status(400)
                    .json({ error: "No copies available for this book" });
            }
            const student = await prisma_1.prisma.student.findUnique({
                where: { id: data.studentId },
            });
            if (!student || student.schoolId !== tenantId) {
                return res.status(404).json({ error: "Student not found" });
            }
            const [loan] = await prisma_1.prisma.$transaction([
                prisma_1.prisma.bookLoan.create({
                    data: {
                        schoolId: tenantId,
                        bookId: data.bookId,
                        studentId: data.studentId,
                        dueDate: data.dueDate,
                        notes: data.notes || null,
                    },
                    include: {
                        book: { select: { title: true, author: true } },
                        student: { select: { name: true, admissionNumber: true } },
                    },
                }),
                prisma_1.prisma.book.update({
                    where: { id: data.bookId },
                    data: { availableCopies: { decrement: 1 } },
                }),
            ]);
            res.status(201).json(loan);
        }
        catch (err) {
            if (err.name === "ZodError")
                return res.status(400).json({ error: err.errors });
            console.error("[library.issueBook]", err);
            res.status(500).json({ error: "Failed to issue book" });
        }
    },
    // PUT /api/library/loans/:id/return — mark a loan returned
    returnBook: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const loan = await prisma_1.prisma.bookLoan.findUnique({
                where: { id: qs(req.params.id) },
            });
            if (!loan || loan.schoolId !== tenantId) {
                return res.status(404).json({ error: "Loan not found" });
            }
            if (loan.status === "RETURNED") {
                return res.status(400).json({ error: "Book already returned" });
            }
            const updated = await prisma_1.prisma.$transaction([
                prisma_1.prisma.bookLoan.update({
                    where: { id: qs(req.params.id) },
                    data: { status: "RETURNED", returnedAt: new Date() },
                }),
                prisma_1.prisma.book.update({
                    where: { id: loan.bookId },
                    data: { availableCopies: { increment: 1 } },
                }),
            ]);
            res.json(updated[0]);
        }
        catch (err) {
            console.error("[library.returnBook]", err);
            res.status(500).json({ error: "Failed to return book" });
        }
    },
    // ================= BOOK FEES =================
    // GET /api/library/book-fees?classId=&paid=&bookId=
    // Returns per-student book fee status, optionally filtered by class.
    getBookFees: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const { classId, paid, bookId } = { classId: qs(req.query.classId), paid: qs(req.query.paid), bookId: qs(req.query.bookId) };
            const where = { schoolId: tenantId };
            if (bookId)
                where.bookId = bookId;
            if (paid === "true")
                where.paid = true;
            if (paid === "false")
                where.paid = false;
            if (classId)
                where.student = { classId };
            const fees = await prisma_1.prisma.bookFee.findMany({
                where,
                orderBy: { createdAt: "desc" },
                take: 500,
                include: {
                    book: { select: { title: true, author: true, price: true } },
                    student: {
                        select: {
                            name: true,
                            admissionNumber: true,
                            studentCode: true,
                            classId: true,
                            class: { select: { name: true } },
                        },
                    },
                },
            });
            res.json(fees);
        }
        catch (err) {
            console.error("[library.getBookFees]", err);
            res.status(500).json({ error: "Failed to fetch book fees" });
        }
    },
    // POST /api/library/book-fees/assign — assign a book fee to a whole class
    assignBookFeeToClass: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const data = exports.assignBookFeeSchema.parse(req.body);
            const book = await prisma_1.prisma.book.findUnique({ where: { id: data.bookId } });
            if (!book || book.schoolId !== tenantId) {
                return res.status(404).json({ error: "Book not found" });
            }
            const students = await prisma_1.prisma.student.findMany({
                where: { schoolId: tenantId, classId: data.classId, isActive: true },
                select: { id: true },
            });
            const amount = data.amount ?? book.price;
            const created = await Promise.all(students.map((s) => prisma_1.prisma.bookFee.upsert({
                where: { studentId_bookId: { studentId: s.id, bookId: book.id } },
                create: {
                    schoolId: tenantId,
                    bookId: book.id,
                    studentId: s.id,
                    amount,
                },
                update: { amount },
            })));
            res.status(201).json({ assigned: created.length, amount });
        }
        catch (err) {
            if (err.name === "ZodError")
                return res.status(400).json({ error: err.errors });
            console.error("[library.assignBookFeeToClass]", err);
            res.status(500).json({ error: "Failed to assign book fees" });
        }
    },
    // PUT /api/library/book-fees/:id — mark a single charge paid/unpaid
    setBookFeePaid: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const fee = await prisma_1.prisma.bookFee.findUnique({
                where: { id: qs(req.params.id) },
            });
            if (!fee || fee.schoolId !== tenantId) {
                return res.status(404).json({ error: "Book fee not found" });
            }
            const paid = req.body?.paid === true;
            const updated = await prisma_1.prisma.bookFee.update({
                where: { id: qs(req.params.id) },
                data: { paid, paidAt: paid ? new Date() : null },
                include: {
                    book: { select: { title: true } },
                    student: { select: { name: true } },
                },
            });
            res.json(updated);
        }
        catch (err) {
            console.error("[library.setBookFeePaid]", err);
            res.status(500).json({ error: "Failed to update book fee" });
        }
    },
    // POST /api/library/book-fees/push-to-school-fees
    // Pushes book charges into the school fees system (StudentFee + FeePayment)
    // so they appear on the student's fee account. Idempotent per charge via
    // pushedToFeesAt — a charge can never be pushed twice.
    pushBookFeesToSchoolFees: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const data = exports.pushToFeesSchema.parse(req.body);
            const book = await prisma_1.prisma.book.findUnique({ where: { id: data.bookId } });
            if (!book || book.schoolId !== tenantId) {
                return res.status(404).json({ error: "Book not found" });
            }
            const feeStructure = await prisma_1.prisma.feeStructure.findUnique({
                where: { id: data.feeStructureId },
            });
            if (!feeStructure || feeStructure.schoolId !== tenantId) {
                return res.status(404).json({ error: "Fee structure not found" });
            }
            // All charges for this book (regardless of pushed state) — used for the
            // breakdown sync and the "already pushed" count in the response.
            const allBookCharges = await prisma_1.prisma.bookFee.findMany({
                where: { schoolId: tenantId, bookId: data.bookId },
                include: { student: { select: { name: true } } },
            });
            // Only unpushed charges get a StudentFee/FeePayment row.
            const charges = allBookCharges.filter((c) => c.pushedToFeesAt === null &&
                (!data.onlyPaid || c.paid));
            const alreadyPushed = allBookCharges.length - allBookCharges.filter((c) => c.pushedToFeesAt === null).length;
            // ALWAYS sync the class fee structure's breakdown, even when there is
            // nothing new to push: charges pushed before the breakdown sync existed
            // are already marked pushed but were never added to the fee breakdown.
            // This also covers the "No unpushed charges match the filter" case.
            const bookItemName = `Book: ${book.title}`;
            const breakdown = Array.isArray(feeStructure.breakdown)
                ? [...(feeStructure.breakdown || [])]
                : [];
            if (!breakdown.some((i) => i.name === bookItemName)) {
                const sampleAmount = allBookCharges.find((c) => c.amount > 0)?.amount ?? 0;
                breakdown.push({ name: bookItemName, amount: sampleAmount });
                const perStudentAmount = breakdown.reduce((s, i) => s + (i.amount || 0), 0);
                const studentCount = await prisma_1.prisma.student.count({
                    where: {
                        schoolId: tenantId,
                        isActive: true,
                        class: { name: feeStructure.className },
                    },
                });
                await prisma_1.prisma.feeStructure.update({
                    where: { id: feeStructure.id },
                    data: {
                        breakdown: breakdown,
                        totalAmount: perStudentAmount * studentCount,
                    },
                });
            }
            if (!charges.length) {
                return res.json({
                    pushed: 0,
                    alreadyPushed,
                    message: alreadyPushed
                        ? `No new charges to push — ${alreadyPushed} charge(s) for this book were already pushed. The "${bookItemName}" item has been added to the fee breakdown.`
                        : data.onlyPaid
                            ? "No charges match the filter — nothing is marked as paid yet (uncheck 'Only push charges already marked as paid' to push owing ones)."
                            : `No book charges exist for this book yet — charge a class first on the Library page.`,
                });
            }
            let pushed = 0;
            const errors = [];
            for (const charge of charges) {
                try {
                    // Reuse the school fee payment flow: record a payment for the
                    // student against the chosen fee structure (books are charged as
                    // an item on the fee account).
                    await prisma_1.prisma.studentFee.upsert({
                        where: {
                            studentId_feeStructureId: {
                                studentId: charge.studentId,
                                feeStructureId: data.feeStructureId,
                            },
                        },
                        create: {
                            schoolId: tenantId,
                            studentId: charge.studentId,
                            feeStructureId: data.feeStructureId,
                            amountAssigned: charge.amount,
                            amountPaid: charge.paid ? charge.amount : 0,
                            status: charge.paid ? "PAID" : "PENDING",
                        },
                        update: {
                            amountPaid: { increment: charge.paid ? charge.amount : 0 },
                        },
                    });
                    if (charge.paid) {
                        // Sync the PAID/PARTIAL status after the increment.
                        const sf = await prisma_1.prisma.studentFee.findUnique({
                            where: {
                                studentId_feeStructureId: {
                                    studentId: charge.studentId,
                                    feeStructureId: data.feeStructureId,
                                },
                            },
                        });
                        if (sf) {
                            const status = sf.amountPaid >= sf.amountAssigned
                                ? "PAID"
                                : sf.amountPaid > 0
                                    ? "PARTIAL"
                                    : "PENDING";
                            await prisma_1.prisma.studentFee.update({
                                where: { id: sf.id },
                                data: { status },
                            });
                        }
                        await prisma_1.prisma.feePayment.create({
                            data: {
                                schoolId: tenantId,
                                studentId: charge.studentId,
                                feeStructureId: data.feeStructureId,
                                amountPaid: charge.amount,
                                paymentDate: new Date(),
                                paymentMethod: "BOOK_FEE",
                                reference: `BOOK-${charge.bookId.slice(-6)}`,
                                // Key must be `itemName` — the Fees page (getItemOwedAmounts)
                                // and feeService.recordPayment both read item.itemName.
                                breakdownItems: [
                                    { itemName: bookItemName, amount: charge.amount },
                                ],
                                status: "PAID",
                            },
                        });
                    }
                    await prisma_1.prisma.bookFee.update({
                        where: { id: charge.id },
                        data: { pushedToFeesAt: new Date() },
                    });
                    pushed += 1;
                }
                catch (e) {
                    errors.push(`${charge.student?.name || charge.studentId}: ${e.message}`);
                }
            }
            res.json({ pushed, alreadyPushed, errors });
        }
        catch (err) {
            if (err.name === "ZodError")
                return res.status(400).json({ error: err.errors });
            console.error("[library.pushBookFeesToSchoolFees]", err);
            res
                .status(500)
                .json({ error: "Failed to push book fees to school fees" });
        }
    },
    // ================= DASHBOARD =================
    // GET /api/library/stats — headline numbers + per-class breakdown
    getStats: async (req, res) => {
        try {
            const tenantId = (0, tenantContext_1.getCurrentTenantId)();
            if (!tenantId)
                return res.status(403).json({ error: "Tenant context missing" });
            const [totalBooks, onLoan, overdueRaw, unpaidFees, paidFees] = await Promise.all([
                prisma_1.prisma.book.aggregate({
                    where: { schoolId: tenantId },
                    _sum: { totalCopies: true },
                }),
                prisma_1.prisma.bookLoan.count({
                    where: { schoolId: tenantId, status: "ON_LOAN" },
                }),
                prisma_1.prisma.bookLoan.findMany({
                    where: {
                        schoolId: tenantId,
                        status: "ON_LOAN",
                        dueDate: { lt: new Date() },
                    },
                    select: { id: true },
                }),
                prisma_1.prisma.bookFee.count({ where: { schoolId: tenantId, paid: false } }),
                prisma_1.prisma.bookFee.count({ where: { schoolId: tenantId, paid: true } }),
            ]);
            const classes = await prisma_1.prisma.class.findMany({
                where: { schoolId: tenantId },
                select: { id: true, name: true },
            });
            const perClass = await Promise.all(classes.map(async (c) => {
                const [students, issued, owing] = await Promise.all([
                    prisma_1.prisma.student.count({
                        where: { schoolId: tenantId, classId: c.id, isActive: true },
                    }),
                    prisma_1.prisma.bookLoan.count({
                        where: {
                            schoolId: tenantId,
                            status: "ON_LOAN",
                            student: { classId: c.id },
                        },
                    }),
                    prisma_1.prisma.bookFee.count({
                        where: {
                            schoolId: tenantId,
                            paid: false,
                            student: { classId: c.id },
                        },
                    }),
                ]);
                return { classId: c.id, className: c.name, students, issued, owing };
            }));
            res.json({
                totalCopies: totalBooks._sum.totalCopies || 0,
                onLoan,
                overdue: overdueRaw.length,
                unpaidFees,
                paidFees,
                perClass,
            });
        }
        catch (err) {
            console.error("[library.getStats]", err);
            res.status(500).json({ error: "Failed to fetch library stats" });
        }
    },
};
// Re-export the ISO helper for consumers that need it (kept for API parity).
exports._iso = iso;

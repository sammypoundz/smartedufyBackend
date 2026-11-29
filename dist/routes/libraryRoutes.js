"use strict";
Object.defineProperty(exports, "__esModule", { value: true });
const express_1 = require("express");
const libraryController_1 = require("../controllers/libraryController");
const auth_1 = require("../middleware/auth");
const roleGuard_1 = require("../middleware/roleGuard");
const router = (0, express_1.Router)();
// All routes require authentication; the whole library surface requires the
// 'library' privilege (ADMIN/PRINCIPAL pass implicitly, LIBRARIAN holds it
// by default via SYSTEM_ROLE_PRIVILEGES).
router.use(auth_1.authMiddleware);
router.use((0, roleGuard_1.privilegeGuard)('library'));
// ---------- Dashboard ----------
router.get('/stats', libraryController_1.libraryController.getStats);
// ---------- Books ----------
router.get('/books', libraryController_1.libraryController.getBooks);
router.post('/books', libraryController_1.libraryController.createBook);
router.put('/books/:id', libraryController_1.libraryController.updateBook);
router.delete('/books/:id', libraryController_1.libraryController.deleteBook);
// ---------- Lending ----------
router.get('/loans', libraryController_1.libraryController.getLoans);
router.post('/loans', libraryController_1.libraryController.issueBook);
router.put('/loans/:id/return', libraryController_1.libraryController.returnBook);
// ---------- Book fees ----------
router.get('/book-fees', libraryController_1.libraryController.getBookFees);
router.post('/book-fees/assign', libraryController_1.libraryController.assignBookFeeToClass);
router.put('/book-fees/:id', libraryController_1.libraryController.setBookFeePaid);
router.post('/book-fees/push-to-school-fees', libraryController_1.libraryController.pushBookFeesToSchoolFees);
exports.default = router;

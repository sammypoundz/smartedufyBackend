import express from 'express';
import cors from 'cors';
import dotenv from 'dotenv';
import path from 'path';

// Import routes
import authRoutes from './routes/auth';
import classRoutes from './routes/classes';
import armRoutes from './routes/arms';
import subjectRoutes from './routes/subjects';
import skillRoutes from './routes/skills';
import attendanceRoutes from './routes/attendance';
import timetableRoutes from './routes/timetable';
import studentRoutes from './routes/students';
import parentRoutes from './routes/parents';
import resultRoutes from './routes/results';
import teacherRoutes from './routes/teachers';
import teacherRegistrationRoutes from './routes/teacherRegistrationRoutes';
import userRoutes from './routes/users';
import roleRoutes from './routes/roles';
import lessonPlanRoutes from './routes/lessonPlanRoutes';
import assessmentFormatRoutes from './routes/assessmentFormatRoutes';
import academicRoutes from './routes/academicRoutes';
import promotionRoutes from './routes/promotionRoutes';
import testRoutes from './routes/testRoutes';
import questionRoutes from './routes/questionRoutes';
import testAttemptRoutes from './routes/testAttemptRoutes';
import feeRoutes from './routes/feeRoutes';
import expenseRoutes from './routes/expenseRoutes';
import budgetRoutes from './routes/budgetRoutes';
import payrollRoutes from './routes/payrollRoutes';
import staffRoutes from './routes/staff';
import messageRoutes from './routes/messageRoutes';
import inventoryRoutes from './routes/inventoryRoutes';
import libraryRoutes from './routes/libraryRoutes';
import settingsRoutes from './routes/settingsRoutes';
import auditLogRoutes from './routes/auditLogs';
import questionDocRoutes from './routes/questionDocRoutes';
import offlineRoutes from './routes/offlineRoutes';
import aiScanRoutes from './routes/aiScanRoutes';
import platformRoutes from './routes/platformRoutes';
import platformOnboardingRoutes from './routes/platformOnboardingRoutes';
import tokenRoutes from './routes/tokenRoutes';
import reportTemplateRoutes from './routes/reportTemplateRoutes';
import schoolOnboardingRoutes from './routes/schoolOnboardingRoutes';
import { billingService } from './services/billingService';


// Import middleware
import { errorHandler } from './middleware/errorHandler';
import { authMiddleware } from './middleware/auth';
import { tenantMiddleware } from './middleware/tenant';
import { auditMiddleware } from './middleware/audit';
import { bandwidthMiddleware } from './middleware/bandwidth';
import prisma from './config/db';

dotenv.config();

const app = express();
const port = process.env.PORT || 5000;

// CORS configuration (development)
app.use(cors({
  origin: '*',
  methods: ['GET', 'POST', 'PUT', 'DELETE', 'PATCH', 'OPTIONS'],
  allowedHeaders: ['Content-Type', 'Authorization', 'X-Tenant-ID'],
}));

// Request logging
app.use((req, res, next) => {
  console.log(`${req.method} ${req.url}`);
  next();
});

app.use(
  express.json({
    // Capture the raw body for webhook HMAC verification (Paystack signs the
    // exact bytes sent; a re-serialized JSON string would not match).
    verify: (req: any, _res, buf) => {
      (req as any).rawBody = Buffer.from(buf);
    },
  }),
);

// Serve uploaded files
app.use('/uploads', express.static(path.join(__dirname, '../uploads')));
// Explicit scoresheet route (defensive — the static middleware above already covers it)
app.use('/uploads/scoresheets', express.static(path.join(__dirname, '../uploads/scoresheets')));

// ---------- Public routes (no authentication required) ----------
app.get('/api/health', (req, res) => {
  res.json({ status: 'OK', message: 'SmartEdufy API is running' });
});
app.use('/api/auth', authRoutes); // login, register, etc.

// Result checker e-Pins — /check is public (no auth); admin routes carry
// their own authMiddleware inside the router.
import epinRoutes from './routes/epinRoutes';
app.use('/api/epins', epinRoutes);

// ---------- Paystack webhook — PUBLIC, must bypass auth/tenant ----------
// (the webhook body is HMAC-verified with PAYSTACK_SECRET_KEY, then only
// triggers a server-side re-verify — it can never credit tokens directly)
import paystackWebhookRoutes from './routes/paymentRoutes';
// mounted at /api/v1 so the router's '/webhooks/paystack' path resolves to
// /api/v1/webhooks/paystack — the same router is also mounted at /api/payments
// below for the authenticated payment endpoints.
app.use('/api/v1', paystackWebhookRoutes);

// ---------- Super Admin console — SEPARATE auth realm ----------
// Mounted BEFORE the global auth/tenant middleware: platform routes use their
// own JWT realm (platformAuth) and platform users have no school tenant, so
// they must not pass through authMiddleware (which demands a token on every
// request) or tenantMiddleware (which demands an X-Tenant-ID header).
app.use('/api/platform', platformRoutes);
app.use('/api/platform/onboarding', platformOnboardingRoutes);
import platformScoresheetRoutes from './routes/platformScoresheetRoutes';
app.use('/api/platform/scoresheet-imports', platformScoresheetRoutes);
import platformAiSubjectRoutes from './routes/platformAiSubjectRoutes';
app.use('/api/platform/ai-subjects', platformAiSubjectRoutes);

// ---------- Global authentication & tenant middleware ----------
app.use(authMiddleware);      // sets req.user
app.use(tenantMiddleware);    // sets tenant context & validates user belongs to tenant
app.use(auditMiddleware);     // logs every mutating request
app.use(bandwidthMiddleware); // counts per-school response bytes (bandwidth)

// ---------- Protected routes (require authentication & tenant) ----------

app.use('/api/classes', classRoutes);
app.use('/api/arms', armRoutes);
app.use('/api/subjects', subjectRoutes);
app.use('/api/skills', skillRoutes);
app.use('/api/attendance', attendanceRoutes);
app.use('/api/timetable', timetableRoutes);
app.use('/api/students', studentRoutes);
app.use('/api/parents', parentRoutes);
app.use('/api/results', resultRoutes);
app.use('/api/teachers', teacherRoutes);
app.use('/api/teacher-registrations', teacherRegistrationRoutes);
app.use('/api/users', userRoutes);
app.use('/api/roles', roleRoutes);
app.use('/api/lesson-plans', lessonPlanRoutes);
app.use('/api/assessment-formats', assessmentFormatRoutes);
app.use('/api', academicRoutes);
app.use('/api', promotionRoutes);
app.use('/api/tests', testRoutes);
app.use('/api/questions', questionRoutes);
app.use('/api/test-attempts', testAttemptRoutes);
app.use('/api/fees', feeRoutes);
app.use('/api/expenses', expenseRoutes);
app.use('/api/budgets', budgetRoutes);
app.use('/api/payroll', payrollRoutes);
app.use('/api/staff', staffRoutes);
app.use('/api/messages', messageRoutes);
app.use('/api/inventory', inventoryRoutes);
app.use('/api/library', libraryRoutes);
app.use('/api/settings', settingsRoutes)
app.use('/api/audit-logs', auditLogRoutes);
app.use('/api/question-docs', questionDocRoutes);
app.use('/api/offline', offlineRoutes);
app.use('/api/ai-scan', aiScanRoutes);
import edufyRoutes from './routes/edufyRoutes';
app.use('/api/edufy', edufyRoutes);
app.use('/api/tokens', tokenRoutes);
import paymentRoutes from './routes/paymentRoutes';
app.use('/api/payments', paymentRoutes);
import timetableWorkflowRoutes from './routes/timetableWorkflowRoutes';
import parentLinkRoutes from './routes/parentLinkRoutes';
app.use('/api/timetable-workflow', timetableWorkflowRoutes);
app.use('/api/parent-links', parentLinkRoutes);
app.use('/api', reportTemplateRoutes); // /api/report-templates + /api/report-cards

// School SELF-ONBOARDING wizard — the school's admin sets up their own school
app.use('/api/onboarding', schoolOnboardingRoutes);

// Error handler
app.use(errorHandler);

app.listen(port, () => {
  console.log(`🚀 Server running on port ${port}`);
  console.log(`CORS enabled for all origins`);
  console.log(`📁 Static files served from /uploads`);

  // ---------- Billing cron (every 15 minutes) ----------
  // Expiry sweeps, auto-invoice generation & monthly token allocation.
  // All operations are idempotent (BillingEvent/ledger unique keys), so a
  // re-run can never double-invoice or double-allocate.
  const BILLING_CRON_INTERVAL_MS = 15 * 60 * 1000;
  const runBillingCron = async () => {
    try {
      const r = await billingService.runBillingCron();
      if (r.expired || r.invoices || r.allocated) {
        console.log(
          `⏱  billing cron: ${r.expired} expired, ${r.invoices} invoiced, ${r.allocated} allocated`,
        );
      }
    } catch (e) {
      console.error('billing cron failed:', (e as Error).message);
    }
  };
  setTimeout(runBillingCron, 10_000); // shortly after boot
  const billingCronTimer = setInterval(runBillingCron, BILLING_CRON_INTERVAL_MS);
  billingCronTimer.unref?.();

  // One-time backfill: rows created before the createdAt field existed (e.g.
  // from the seed or imports) would otherwise break queries that order by it.
  // Raw collection update avoids the Prisma client's non-nullable DateTime.
  setTimeout(async () => {
    const backfill = async (model: string) => {
      try {
        const res = await (prisma as any).$runCommandRaw({
          update: model,
          updates: [
            {
              // $runCommandRaw serialises arguments as JSON, so a JS Date would
              // be stored as a string — which Prisma can't read back. $currentDate
              // is evaluated by Mongo itself and stores a proper BSON date.
              q: {
                $or: [
                  { createdAt: { $exists: false } },
                  { createdAt: null },
                  { createdAt: { $type: "string" } },
                ],
              },
              u: { $currentDate: { createdAt: true } },
              multi: true,
            },
          ],
        });
        const modified = (res as any)?.nModified ?? (res as any)?.modifiedCount ?? 0;
        if (modified > 0) console.log(`🛠  Backfilled createdAt on ${modified} ${model} docs`);
      } catch (e) {
        console.warn(`createdAt backfill skipped for ${model}:`, (e as Error).message);
      }
    };
    await backfill('Teacher');
    await backfill('User');
  }, 3000);
});
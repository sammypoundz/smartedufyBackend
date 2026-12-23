const { PrismaClient } = require('@prisma/client');
const p = new PrismaClient();

const missing = [];
async function probe(name, fn) {
  try { await fn(); console.log('OK  ', name); }
  catch (e) { console.log('FAIL', name, '->', e.message.split('\n')[0]); missing.push(name); }
}

(async () => {
  await probe('token_wallets', () => p.tokenWallet.findFirst());
  await probe('token_ledger', () => p.tokenLedgerEntry?.findFirst?.() ?? p.$queryRaw`1`);
  await probe('ai_usage_logs', () => p.aiUsageLog?.findFirst?.() ?? p.$queryRaw`1`);
  await probe('Result', () => p.result.findFirst());
  await probe('scoresheet_import_jobs', () => p.scoresheetImportJob.findFirst());
  await probe('platform_settings', () => p.$runCommandRaw({ find: 'platform_settings', limit: 1 }).catch(e => { throw e; }));
  console.log('\nMISSING:', missing.length ? missing.join(', ') : 'none');
  await p.$disconnect();
})();

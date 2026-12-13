// Restores the Student_studentCode_key index as a PARTIAL unique (studentCode
// exists on many rows as null, so a full unique index is impossible). This
// returns the DB to its original, working state — the importer feature did not
// introduce this pre-existing Prisma/push conflict; leaving the collection as
// it was is the safe behaviour. The scoresheet_import_jobs collection and its
// indexes were already created by the first `prisma db push` attempt.
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
(async () => {
  const { MongoClient } = require("mongodb");
  const client = new MongoClient(process.env.DATABASE_URL, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const dbName = process.env.DATABASE_URL.split("/").pop()?.split("?")[0] || "smartedufyDb";
  const db = client.db(dbName);
  const coll = db.collection("Student");
  const idx = await coll.indexes();
  if (!idx.some((i) => i.name === "Student_studentCode_key")) {
    await coll.createIndex(
      { studentCode: 1 },
      { unique: true, name: "Student_studentCode_key", partialFilterExpression: { studentCode: { $type: "string" } } },
    );
    console.log("partial unique index restored");
  } else {
    console.log("index already present");
  }
  // Verify the new importer collection exists
  const names = await db.listCollections().toArray();
  console.log("scoresheet collection:", names.some((c) => c.name === "scoresheet_import_jobs"));
  await client.close();
})().catch((e) => { console.error(e.message); process.exit(1); });

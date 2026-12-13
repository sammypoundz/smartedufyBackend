// Debug listIndexes raw shape via a raw Mongo URL with the mongodb driver
// ($runCommandRaw on Atlas complains about "Unknown tagged value" — likely the
// free-tier proxy; use the driver directly against the same connection).
require("dotenv").config({ path: require("path").join(__dirname, "..", ".env") });
const url = process.env.DATABASE_URL.replace(/^mongodb(\+srv)?:\/\//, "mongodb+srv://");
(async () => {
  const { MongoClient } = require("mongodb");
  const client = new MongoClient(process.env.DATABASE_URL, { serverSelectionTimeoutMS: 10000 });
  await client.connect();
  const dbName = process.env.DATABASE_URL.split("/").pop()?.split("?")[0] || "smartedufyDb";
  const coll = client.db(dbName).collection("Student");
  const idx = await coll.indexes();
  for (const i of idx) console.log(i.name, "|", i.unique ? "unique" : "", i.partialFilterExpression ? "partial" : "");
  await client.close();
})().catch((e) => { console.error(e.message); process.exit(1); });

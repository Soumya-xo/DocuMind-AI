// Tests for persisted chunk embeddings + FAISS rebuilds from MongoDB.
//
// Fully offline: MongoDB is mongodb-memory-server, and the embedding API is
// replaced by FakeEmbeddings (via setEmbeddingsFactoryForTesting), which
// counts every call so tests can PROVE that rebuild paths make none.
//
// Run: npm test   (from Backend/)
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { execFile } from "child_process";
import fs from "fs";
import os from "os";
import path from "path";
import { fileURLToPath } from "url";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Embeddings } from "@langchain/core/embeddings";
import { FaissStore } from "@langchain/community/vectorstores/faiss";
import { Document } from "@langchain/core/documents";

// Must be set before ragService.js is imported (read at module load).
const VECTORSTORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "documind-vs-"));
process.env.VECTORSTORE_DIR = VECTORSTORE_DIR;
process.env.AI_EMBEDDING_PROVIDER = "gemini";
delete process.env.GEMINI_EMBEDDING_MODEL;

const MODEL = "gemini-embedding-001";
const DIMS = 8;

const { setEmbeddingsFactoryForTesting } = await import(
  "../services/embeddingProvider.js"
);
const rag = await import("../utils/ragService.js");
const { default: PDF } = await import("../models/PDF.js");
const { default: Chunk, encodeVector, decodeVector } = await import(
  "../models/Chunk.js"
);
const { default: User } = await import("../models/User.js");
const { deleteUserEverything } = await import("../services/userService.js");
const { runMigration, parseArgs } = await import("../scripts/migrateEmbeddings.js");

// ── Fake embedding API ────────────────────────────────────────────────────

const quotaError = () =>
  Object.assign(
    new Error(
      '{"error":{"code":429,"message":"You exceeded your current quota","status":"RESOURCE_EXHAUSTED"}}',
    ),
    { status: 429 },
  );

// Deterministic vector per text, so the same text always embeds the same.
const vectorFor = (text) => {
  let hash = 2166136261;
  for (const ch of text) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  return Array.from({ length: DIMS }, (_, i) => ((hash >>> i) % 1000) / 1000 + i);
};

// Options:
//   failOnCall: n   → call n and every later call throws a 429
//   failOn(n)       → call n throws a 429 when this returns true
//   onCall(n)       → awaited before call n returns/fails (lets a test pause
//                     an attempt mid-embedding, or act while it's in flight)
//   alwaysFail      → any call throws (proves a path makes no calls)
class FakeEmbeddings extends Embeddings {
  constructor(calls, { failOnCall = null, failOn = null, onCall = null, alwaysFail = false } = {}) {
    super({});
    this.calls = calls;
    this.failOn = failOn ?? (failOnCall !== null ? (n) => n >= failOnCall : () => false);
    this.onCall = onCall;
    this.alwaysFail = alwaysFail;
  }

  async _record(kind, size) {
    const n = this.calls.push({ kind, n: size });
    if (this.alwaysFail) throw new Error("Embedding API must not be called here");
    if (this.onCall) await this.onCall(n);
    if (this.failOn(n)) throw quotaError();
  }

  async embedDocuments(texts) {
    await this._record("documents", texts.length);
    return texts.map(vectorFor);
  }

  async embedQuery(text) {
    await this._record("query", 1);
    return vectorFor(text);
  }
}

let calls = [];
const useEmbeddings = (opts = {}) => {
  calls = [];
  setEmbeddingsFactoryForTesting(() => new FakeEmbeddings(calls, opts));
};

// ── Fixtures ──────────────────────────────────────────────────────────────

let mongod;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Chunk.init(); // build the unique index before any test relies on it
});

after(async () => {
  setEmbeddingsFactoryForTesting(null);
  await mongoose.disconnect();
  await mongod.stop();
  fs.rmSync(VECTORSTORE_DIR, { recursive: true, force: true });
});

beforeEach(() => useEmbeddings());

const newUserId = () => new mongoose.Types.ObjectId();

// ~2,400 chars per page → several 1000/200 chunks per page.
const pageText = (label) =>
  Array.from({ length: 60 }, (_, i) => `${label} sentence ${i} about inventory models.`).join(" ");

const createPdf = (
  userId,
  name,
  { pageCount = 2, embedding = { status: "pending" }, uploadedAt } = {},
) => {
  const pages = Array.from({ length: pageCount }, (_, i) => ({
    pageNumber: i + 1,
    text: pageText(`${name}-p${i + 1}`),
  }));

  return PDF.create({
    userId,
    fileName: `${name}.pdf`,
    originalName: `${name}.pdf`,
    filePath: `/nonexistent/${name}.pdf`,
    extractedText: pages.map((p) => p.text).join("\n"),
    pages,
    pageCount,
    ...(embedding ? { embedding } : {}),
    ...(uploadedAt ? { uploadedAt } : {}),
  });
};

const storePathFor = (userId) =>
  path.join(VECTORSTORE_DIR, `user_${userId}`, "gemini");

const readStoreBytes = (userId) => {
  const dir = storePathFor(userId);
  return ["faiss.index", "docstore.json", "embedding-meta.json"].map((f) =>
    fs.readFileSync(path.join(dir, f)),
  );
};

const loadStore = (userId) =>
  FaissStore.load(storePathFor(userId), new FakeEmbeddings([], { alwaysFail: true }));

const readMeta = (userId) =>
  JSON.parse(fs.readFileSync(path.join(storePathFor(userId), "embedding-meta.json"), "utf-8"));

const docstoreEntries = async (userId) => [...(await loadStore(userId)).getDocstore()._docs];

// ── Tests ─────────────────────────────────────────────────────────────────

test("1. vectors round-trip through Float32 storage", () => {
  const values = [0.1, -2.5, 3.14159, 1e-8, 123456.789];
  const decoded = decodeVector(encodeVector(values));

  assert.deepEqual(decoded, values.map(Math.fround));
  assert.equal(encodeVector(values).length, values.length * 4);

  // BSON Binary shape (what .lean() returns) is accepted too.
  const binaryLike = { _bsontype: "Binary", buffer: encodeVector(values) };
  assert.deepEqual(decodeVector(binaryLike), values.map(Math.fround));

  assert.throws(() => decodeVector(Buffer.alloc(5)), /malformed/);
});

test("2. upload saves chunk embeddings, marks ready, and indexes them in FAISS", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "first");

  const result = await rag.indexNewDocument(pdf);

  const saved = await PDF.findById(pdf._id).lean();
  const rows = await Chunk.find({ pdfId: pdf._id }).sort({ chunkIndex: 1 }).lean();

  assert.equal(saved.embedding.status, "ready");
  assert.equal(saved.embedding.provider, "gemini");
  assert.equal(saved.embedding.model, MODEL);
  assert.equal(saved.embedding.dimensions, DIMS);
  assert.equal(saved.embedding.chunkCount, rows.length);
  assert.equal(result.chunks, rows.length);
  assert.ok(rows.length >= 4, "expected several chunks across two pages");

  // chunkIndex runs 0..n-1 across pages, pages are recorded.
  assert.deepEqual(rows.map((r) => r.chunkIndex), rows.map((_, i) => i));
  assert.deepEqual([...new Set(rows.map((r) => r.pageNumber))], [1, 2]);
  assert.ok(rows.every((r) => r.embeddingDimensions === DIMS));

  // Exactly one embedding call for the whole document.
  assert.deepEqual(calls, [{ kind: "documents", n: rows.length }]);

  // FAISS holds exactly those chunks, keyed by chunk _id.
  const store = await loadStore(userId);
  assert.equal(store.index.ntotal(), rows.length);
  assert.deepEqual(
    [...store.getDocstore()._docs.keys()].sort(),
    rows.map((r) => r._id.toString()).sort(),
  );

  const meta = readMeta(userId);
  assert.equal(meta.source, "mongo-embeddings");
  assert.equal(meta.embeddingModel, MODEL);
  assert.equal(meta.embeddingDimensions, DIMS);
  assert.equal(meta.chunkCount, rows.length);

  // Retrieval still works end-to-end, with the same citation metadata.
  const target = rows[2];
  const { sources } = await rag.getRelevantContext(userId, target.text);
  assert.equal(sources[0].documentId, pdf._id.toString());
  assert.equal(sources[0].pageNumber, target.pageNumber);
  assert.equal(sources[0].fileName, "first.pdf");
});

test("3. a 429 during upload keeps the record as failed, saves no chunks, and leaves FAISS untouched", async () => {
  const userId = newUserId();
  await rag.indexNewDocument(await createPdf(userId, "good"));
  const before = readStoreBytes(userId);

  useEmbeddings({ failOnCall: 1 }); // the very next embedding call returns 429
  const bad = await createPdf(userId, "bad");

  await assert.rejects(() => rag.indexNewDocument(bad), (err) => err.status === 429);

  const saved = await PDF.findById(bad._id).lean();
  assert.equal(saved.embedding.status, "failed");
  assert.match(saved.embedding.lastError, /429|quota/i);
  assert.ok(saved.extractedText.length > 0, "text kept for a later retry");
  assert.equal(await Chunk.countDocuments({ pdfId: bad._id }), 0);
  assert.equal(calls.length, 1, "no retry after a 429");

  assert.deepEqual(readStoreBytes(userId), before, "FAISS files unchanged");
});

test("3b. a 429 on a later batch saves nothing for that document", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "batched", { pageCount: 3 });

  useEmbeddings({ failOnCall: 2 });

  await assert.rejects(
    () => rag.embedAndPersistDocument(pdf, { batchSize: 2 }),
    (err) => err.status === 429,
  );

  assert.equal(calls.length, 2, "stopped on the first 429, no retry");
  assert.equal(await Chunk.countDocuments({ pdfId: pdf._id }), 0);
  assert.equal((await PDF.findById(pdf._id).lean()).embedding.status, "failed");
});

test("4. rebuilding from saved embeddings makes zero embedding API calls", async () => {
  const userId = newUserId();
  await rag.indexNewDocument(await createPdf(userId, "a"));
  await rag.indexNewDocument(await createPdf(userId, "b"));
  const expected = await Chunk.countDocuments({ userId });

  // Simulate the Render restart: disk wiped.
  fs.rmSync(path.join(VECTORSTORE_DIR, `user_${userId}`), { recursive: true, force: true });

  useEmbeddings({ alwaysFail: true });
  const result = await rag.reindexActiveProvider(userId);

  assert.equal(calls.length, 0);
  assert.equal(result.chunks, expected);
  assert.equal(result.pendingDocuments, 0);
  assert.equal((await loadStore(userId)).index.ntotal(), expected);
});

test("5. chunks for another model, or with mismatched dimensions, are never mixed in", async () => {
  const userId = newUserId();
  const good = await createPdf(userId, "current");
  await rag.indexNewDocument(good);
  const goodCount = await Chunk.countDocuments({ pdfId: good._id });

  // A document embedded under a different model.
  const otherModel = await createPdf(userId, "other-model", {
    embedding: { status: "ready", provider: "gemini", model: "older-model", dimensions: DIMS, chunkCount: 1, attemptId: "old" },
  });
  await Chunk.create({
    userId, pdfId: otherModel._id, chunkIndex: 0, fileName: "other-model.pdf", text: "x",
    vector: encodeVector(vectorFor("x")), embeddingProvider: "gemini",
    embeddingModel: "older-model", embeddingDimensions: DIMS, attemptId: "old",
  });

  // A "ready" document whose saved vectors have the wrong dimensionality.
  const wrongDims = await createPdf(userId, "wrong-dims", {
    embedding: { status: "ready", provider: "gemini", model: MODEL, dimensions: 4, chunkCount: 1, attemptId: "dims" },
  });
  await Chunk.create({
    userId, pdfId: wrongDims._id, chunkIndex: 0, fileName: "wrong-dims.pdf", text: "y",
    vector: encodeVector([1, 2, 3, 4]), embeddingProvider: "gemini",
    embeddingModel: MODEL, embeddingDimensions: 4, attemptId: "dims",
  });

  useEmbeddings({ alwaysFail: true });
  const result = await rag.reindexActiveProvider(userId);

  assert.equal(result.chunks, goodCount);
  assert.deepEqual(result.skipped.map((s) => s.fileName), ["wrong-dims.pdf"]);

  const pdfIds = new Set((await docstoreEntries(userId)).map(([, d]) => d.metadata.pdfId));
  assert.deepEqual([...pdfIds], [good._id.toString()]);
});

test("6. rows left by an interrupted write are ignored, then replaced without duplicates", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "interrupted");

  // Leftover rows from a crash before the "ready" commit.
  await Chunk.create({
    userId, pdfId: pdf._id, chunkIndex: 0, fileName: "interrupted.pdf", text: "stale",
    vector: encodeVector(vectorFor("stale")), embeddingProvider: "gemini",
    embeddingModel: MODEL, embeddingDimensions: DIMS, attemptId: "crashed-attempt",
  });

  useEmbeddings({ alwaysFail: true });
  const rebuilt = await rag.reindexActiveProvider(userId);
  assert.equal(rebuilt.chunks, 0, "uncommitted rows are never indexed");
  assert.equal(rebuilt.pendingDocuments, 1);

  useEmbeddings();
  await rag.indexNewDocument(pdf);

  const rows = await Chunk.find({ pdfId: pdf._id }).lean();
  assert.ok(!rows.some((r) => r.text === "stale"), "stale row replaced");
  assert.equal(rows.length, (await PDF.findById(pdf._id).lean()).embedding.chunkCount);

  // The unique index rejects a duplicate chunk outright.
  await assert.rejects(
    () => Chunk.create({ ...rows[0], _id: new mongoose.Types.ObjectId() }),
    /duplicate key/,
  );
});

test("7. deleting a document removes its chunks from MongoDB and FAISS without API calls", async () => {
  const userId = newUserId();
  const keep = await createPdf(userId, "keep");
  const remove = await createPdf(userId, "remove");
  await rag.indexNewDocument(keep);
  await rag.indexNewDocument(remove);
  const keepCount = await Chunk.countDocuments({ pdfId: keep._id });

  useEmbeddings({ alwaysFail: true });

  // Same order as deletePDF in pdfController.js.
  await PDF.findByIdAndDelete(remove._id);
  await Chunk.deleteMany({ pdfId: remove._id });
  await rag.removePDFFromVectorStore(userId.toString(), remove._id.toString());

  assert.equal(calls.length, 0);
  assert.equal(await Chunk.countDocuments({ pdfId: remove._id }), 0);

  const entries = await docstoreEntries(userId);
  assert.equal(entries.length, keepCount);
  assert.ok(entries.every(([, d]) => d.metadata.pdfId === keep._id.toString()));
  assert.equal(readMeta(userId).chunkCount, keepCount);

  // Deleting the last document removes the index entirely.
  await PDF.findByIdAndDelete(keep._id);
  await Chunk.deleteMany({ pdfId: keep._id });
  await rag.removePDFFromVectorStore(userId.toString(), keep._id.toString());
  assert.equal(fs.existsSync(path.join(storePathFor(userId), "faiss.index")), false);
});

test("7b. deleting an account removes all of the user's chunks", async () => {
  const user = await User.create({
    name: "Test User", email: `t${Date.now()}@example.com`, password: "password123",
  });
  await rag.indexNewDocument(await createPdf(user._id, "acct"));
  assert.ok((await Chunk.countDocuments({ userId: user._id })) > 0);

  const uploads = fs.mkdtempSync(path.join(os.tmpdir(), "documind-up-"));
  await deleteUserEverything({
    userId: user._id.toString(),
    uploadsBasePath: uploads,
    vectorstoreBasePath: VECTORSTORE_DIR,
  });

  assert.equal(await Chunk.countDocuments({ userId: user._id }), 0);
  fs.rmSync(uploads, { recursive: true, force: true });
});

test("8. migration: dry run is free, stops on the first 429, and resumes without redoing work", async () => {
  const userId = newUserId();
  // Pre-existing documents: text in MongoDB, no embedding field at all.
  const docs = [];
  for (const name of ["m1", "m2", "m3"]) {
    docs.push(await createPdf(userId, name, { embedding: null }));
  }
  const quiet = { log: () => {}, error: () => {} };
  const base = parseArgs(["--user", userId.toString()]);

  // Dry run: no calls, nothing written.
  useEmbeddings({ alwaysFail: true });
  const dry = await runMigration({ ...base, dryRun: true }, quiet);
  assert.equal(calls.length, 0);
  assert.equal(dry.documentsToMigrate, 3);
  assert.ok(dry.totalChunks > 0);
  assert.equal(await Chunk.countDocuments({ userId }), 0);

  // Quota runs out on the second document's request.
  useEmbeddings({ failOnCall: 2 });
  const first = await runMigration(base, quiet);
  assert.equal(first.stopReason, "quota");
  assert.equal(first.migrated, 1);
  assert.equal(first.remaining, 2);
  assert.equal(calls.length, 2, "stopped immediately, no retry, third doc untouched");

  const statuses = await PDF.find({ userId }).sort({ uploadedAt: 1 }).lean();
  assert.deepEqual(
    statuses.map((p) => p.embedding?.status ?? "none"),
    ["ready", "failed", "none"],
  );

  // After the quota resets: only the two unfinished documents are embedded.
  useEmbeddings();
  const second = await runMigration(base, quiet);
  assert.equal(second.stopReason, null);
  assert.equal(second.migrated, 2);
  assert.equal(calls.length, 2);

  // A third run has nothing left to do.
  useEmbeddings({ alwaysFail: true });
  const third = await runMigration(base, quiet);
  assert.equal(third.documentsToMigrate, 0);
  assert.equal(calls.length, 0);
});

test("8b. migration respects --max-chunks", async () => {
  const userId = newUserId();
  await createPdf(userId, "budget1", { embedding: null });
  await createPdf(userId, "budget2", { embedding: null });
  const quiet = { log: () => {}, error: () => {} };

  const dry = await runMigration({ ...parseArgs(["--user", userId.toString()]), dryRun: true }, quiet);
  const perDoc = dry.totalChunks / 2;

  const run = await runMigration(
    parseArgs(["--user", userId.toString(), "--max-chunks", String(perDoc)]),
    quiet,
  );
  assert.equal(run.migrated, 1);
  assert.equal(run.stopReason, "max-chunks");
});

test("9. startup recovery rebuilds a wiped index from MongoDB with zero API calls", async () => {
  const userId = newUserId();
  await rag.indexNewDocument(await createPdf(userId, "restart"));
  const expected = await Chunk.countDocuments({ userId });

  fs.rmSync(path.join(VECTORSTORE_DIR, `user_${userId}`), { recursive: true, force: true });

  useEmbeddings({ alwaysFail: true });
  await rag.recoverVectorStoresOnStartup();

  assert.equal(calls.length, 0);
  assert.equal((await loadStore(userId)).index.ntotal(), expected);
});

test("9b. startup recovery rebuilds an index that is out of date with MongoDB", async () => {
  const userId = newUserId();
  await rag.indexNewDocument(await createPdf(userId, "drift1"));
  const before = readStoreBytes(userId);

  // A document committed in MongoDB but never added to FAISS (e.g. the
  // FAISS write failed after the commit).
  useEmbeddings();
  await rag.embedAndPersistDocument(await createPdf(userId, "drift2"));
  assert.deepEqual(readStoreBytes(userId), before);

  useEmbeddings({ alwaysFail: true });
  await rag.recoverVectorStoresOnStartup();

  assert.equal(calls.length, 0);
  assert.equal(
    (await loadStore(userId)).index.ntotal(),
    await Chunk.countDocuments({ userId }),
  );
});

test("10. a healthy pre-migration (legacy) index is kept while documents still lack saved embeddings", async () => {
  const userId = newUserId();
  const legacyPdf = await createPdf(userId, "legacy", { embedding: null });

  // Build a legacy-style index directly, as the old upload code did: no
  // `source` in its metadata, and no Chunk rows in MongoDB.
  const dir = storePathFor(userId);
  fs.mkdirSync(dir, { recursive: true });
  const store = new FaissStore(new FakeEmbeddings([]), {});
  await store.addVectors(
    [vectorFor("legacy text")],
    [new Document({ pageContent: "legacy text", metadata: { pdfId: legacyPdf._id.toString(), fileName: "legacy.pdf", pageNumber: 1, chunkIndex: 0 } })],
  );
  await store.save(dir);
  fs.writeFileSync(
    path.join(dir, "embedding-meta.json"),
    JSON.stringify({ embeddingProvider: "gemini", embeddingModel: MODEL }),
  );
  const before = readStoreBytes(userId);

  useEmbeddings({ alwaysFail: true });
  const result = await rag.reindexActiveProvider(userId);

  assert.equal(result.keptLegacyIndex, true);
  assert.equal(result.pendingDocuments, 1);
  assert.deepEqual(readStoreBytes(userId), before, "legacy index untouched");

  await rag.recoverVectorStoresOnStartup();
  assert.deepEqual(readStoreBytes(userId), before, "startup leaves it untouched too");
  assert.equal(calls.length, 0);
});

test("11. a store built with a different model is refused at query time", async () => {
  const userId = newUserId();
  await rag.indexNewDocument(await createPdf(userId, "model-check"));

  const metaPath = path.join(storePathFor(userId), "embedding-meta.json");
  const meta = readMeta(userId);
  fs.writeFileSync(metaPath, JSON.stringify({ ...meta, embeddingModel: "some-other-model" }));

  await assert.rejects(() => rag.getRelevantContext(userId, "anything"), /active model/);
});

// ── Concurrency safeguards (review Finding 1) ─────────────────────────────

// A promise plus the function that resolves it, for pausing an attempt.
const gate = () => {
  let open;
  const promise = new Promise((resolve) => (open = resolve));
  return { promise, open };
};

// Wait until `predicate()` is true (an attempt reached a given point).
const until = async (predicate) => {
  for (let i = 0; i < 500 && !predicate(); i++) {
    await new Promise((resolve) => setTimeout(resolve, 2));
  }
  assert.ok(predicate(), "condition never became true");
};

const savedState = async (pdfId) => {
  const pdf = await PDF.findById(pdfId).lean();
  const rows = await Chunk.find({ pdfId }).lean();
  return { pdf, rows };
};

test("12. regression: a document that becomes ready during a migration run is skipped, not re-embedded or wiped", async () => {
  const userId = newUserId();
  const quiet = { log: () => {}, error: () => {} };

  // B is first in the migration's plan; A is still mid-upload (pending)
  // when the plan is built.
  const b = await createPdf(userId, "plan-b", { embedding: null, uploadedAt: new Date(1000) });
  const a = await createPdf(userId, "plan-a", { uploadedAt: new Date(2000) });

  // While the migration is embedding B, A's upload completes. After that,
  // the quota is gone: any further embedding call returns 429.
  useEmbeddings({
    onCall: async (n) => {
      if (n === 1) await rag.indexNewDocument(a);
    },
    failOnCall: 3,
  });

  const summary = await runMigration(parseArgs(["--user", userId.toString()]), quiet);

  assert.equal(summary.documentsToMigrate, 2, "A was pending when the plan was built");
  assert.equal(summary.migrated, 1);
  assert.equal(summary.skipped.alreadyReady, 1);
  assert.equal(summary.failed, 0);
  assert.equal(summary.stopReason, null);
  assert.equal(calls.length, 2, "B's call + A's upload call; A was NOT re-embedded");

  const { pdf, rows } = await savedState(a._id);
  assert.equal(pdf.embedding.status, "ready");
  assert.equal(rows.length, pdf.embedding.chunkCount);
  assert.ok(rows.every((r) => r.attemptId === pdf.embedding.attemptId));
  assert.equal((await PDF.findById(b._id).lean()).embedding.status, "ready");
});

test("12b. migration skips a document an upload is still embedding (live claim)", async () => {
  const userId = newUserId();
  const quiet = { log: () => {}, error: () => {} };

  // Created exactly as uploadPDFs does: already holding the claim.
  const uploading = await createPdf(userId, "uploading", {
    embedding: rag.newEmbeddingClaim(),
  });

  useEmbeddings({ alwaysFail: true });
  const summary = await runMigration(parseArgs(["--user", userId.toString()]), quiet);

  assert.equal(summary.skipped.inProgress, 1);
  assert.equal(summary.migrated, 0);
  assert.equal(calls.length, 0);

  // The upload then finishes normally under its own claim.
  useEmbeddings();
  const result = await rag.indexNewDocument(await PDF.findById(uploading._id));
  assert.ok(result.chunks > 0);
  assert.equal((await PDF.findById(uploading._id).lean()).embedding.status, "ready");
});

test("13. a failed competing attempt never deletes embeddings another attempt saved", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "contested");
  const pause = gate();

  // Attempt 1 claims the document, then stalls inside its embedding call
  // and finally fails with a 429. Attempt 2's call succeeds.
  useEmbeddings({
    onCall: async (n) => {
      if (n === 1) await pause.promise;
    },
    failOn: (n) => n === 1,
  });

  const attempt1 = rag.embedAndPersistDocument(pdf);
  await until(() => calls.length === 1);

  // Attempt 1 looks abandoned (no heartbeat for longer than the stale
  // window), so attempt 2 legitimately takes over and commits.
  await PDF.updateOne({ _id: pdf._id }, { $set: { "embedding.claimedAt": new Date(0) } });
  const attempt2 = await rag.embedAndPersistDocument(pdf);
  assert.equal(attempt2.skipped, null);

  const before = await savedState(pdf._id);
  assert.equal(before.pdf.embedding.status, "ready");
  assert.equal(before.pdf.embedding.attemptId, attempt2.attemptId);

  // Attempt 1 now fails.
  pause.open();
  await assert.rejects(attempt1, (err) => err.status === 429);

  const after = await savedState(pdf._id);
  assert.equal(after.pdf.embedding.status, "ready", "not overwritten with failed");
  assert.equal(after.pdf.embedding.attemptId, attempt2.attemptId);
  assert.equal(after.rows.length, before.rows.length, "attempt 2's rows intact");
  assert.ok(after.rows.every((r) => r.attemptId === attempt2.attemptId));

  // And they're what a rebuild uses.
  useEmbeddings({ alwaysFail: true });
  const rebuilt = await rag.reindexActiveProvider(userId);
  assert.equal(rebuilt.chunks, after.rows.length);
});

test("13b. an attempt that loses its claim mid-way cannot commit, and removes only its own rows", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "takeover");
  const pause = gate();

  // Single-batch attempt: it finishes embedding AFTER losing the claim, so
  // the commit-time check is what stops it.
  useEmbeddings({
    onCall: async (n) => {
      if (n === 1) await pause.promise;
    },
  });

  const attempt1 = rag.embedAndPersistDocument(pdf);
  await until(() => calls.length === 1);

  await PDF.updateOne({ _id: pdf._id }, { $set: { "embedding.claimedAt": new Date(0) } });
  const attempt2 = await rag.embedAndPersistDocument(pdf);

  pause.open();
  await assert.rejects(attempt1, { name: "EmbeddingClaimLostError" });

  const { pdf: saved, rows } = await savedState(pdf._id);
  assert.equal(saved.embedding.status, "ready");
  assert.equal(saved.embedding.attemptId, attempt2.attemptId);
  assert.equal(rows.length, saved.embedding.chunkCount);
  assert.ok(rows.every((r) => r.attemptId === attempt2.attemptId), "no rows from attempt 1 left");
});

test("13c. a multi-batch attempt stops before its next request once its claim is lost", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "heartbeat", { pageCount: 3 });
  const pause = gate();

  useEmbeddings({
    onCall: async (n) => {
      if (n === 1) await pause.promise;
    },
  });

  const attempt1 = rag.embedAndPersistDocument(pdf, { batchSize: 2 });
  await until(() => calls.length === 1);

  await PDF.updateOne({ _id: pdf._id }, { $set: { "embedding.claimedAt": new Date(0) } });
  const attempt2 = await rag.embedAndPersistDocument(pdf);
  const callsAfterAttempt2 = calls.length;

  pause.open();
  await assert.rejects(attempt1, { name: "EmbeddingClaimLostError" });

  assert.equal(calls.length, callsAfterAttempt2, "attempt 1 made no further request");
  assert.equal((await PDF.findById(pdf._id).lean()).embedding.attemptId, attempt2.attemptId);
});

test("14. two concurrent attempts on the same document: exactly one embeds, the other is skipped", async () => {
  const userId = newUserId();
  const pdf = await createPdf(userId, "concurrent");

  useEmbeddings();
  const results = await Promise.all([
    rag.embedAndPersistDocument(pdf),
    rag.embedAndPersistDocument(pdf),
  ]);

  const winners = results.filter((r) => r.skipped === null);
  const losers = results.filter((r) => r.skipped !== null);

  assert.equal(winners.length, 1);
  assert.equal(losers.length, 1);
  // "in-progress" if the loser checked while the winner was still
  // embedding, "already-ready" if the winner had already committed —
  // both correct; which one depends only on timing.
  assert.ok(
    ["in-progress", "already-ready"].includes(losers[0].skipped),
    `unexpected skip reason: ${losers[0].skipped}`,
  );
  assert.equal(calls.length, 1, "only the winner called the embedding API");

  const { pdf: saved, rows } = await savedState(pdf._id);
  assert.equal(saved.embedding.status, "ready");
  assert.equal(saved.embedding.attemptId, winners[0].attemptId);
  assert.equal(rows.length, saved.embedding.chunkCount);
  assert.ok(rows.every((r) => r.attemptId === winners[0].attemptId));
});

test("14b. two concurrent migration runs embed each document once", async () => {
  const userId = newUserId();
  const quiet = { log: () => {}, error: () => {} };
  for (const name of ["c1", "c2", "c3"]) {
    await createPdf(userId, name, { embedding: null });
  }

  useEmbeddings();
  const args = parseArgs(["--user", userId.toString()]);
  const [run1, run2] = await Promise.all([runMigration(args, quiet), runMigration(args, quiet)]);

  assert.equal(run1.migrated + run2.migrated, 3);
  assert.equal(run1.failed + run2.failed, 0);
  assert.equal(calls.length, 3, "each document embedded exactly once");

  for (const pdf of await PDF.find({ userId }).lean()) {
    const rows = await Chunk.find({ pdfId: pdf._id }).lean();
    assert.equal(pdf.embedding.status, "ready");
    assert.equal(rows.length, pdf.embedding.chunkCount);
    assert.ok(rows.every((r) => r.attemptId === pdf.embedding.attemptId));
  }
});

// ── Dry run is strictly read-only (runs the real CLI) ─────────────────────

// The COMPLETE definition of an index, exactly as the server reports it —
// name, key, version (v) and every option (unique, sparse,
// partialFilterExpression, collation, expireAfterSeconds, …) — in a
// deterministic form: top-level fields in sorted order. The key spec is
// kept as an ordered list of [field, direction] pairs, because in a
// compound index the field order IS part of the definition. No field is
// dropped: none of them changes between reads of an unchanged index (the
// legacy `ns` field some older servers add is fixed per collection too).
const canonicalIndex = (index) => {
  const { key, ...rest } = index;
  const fields = Object.entries(rest).sort(([a], [b]) => a.localeCompare(b));
  return JSON.stringify([["key", Object.entries(key)], ...fields]);
};

// Everything in a database, for a before/after comparison: collection
// names, each collection's complete index definitions (ordered by index
// name, which is unique per collection), and every document.
const snapshotDatabase = async (db) => {
  const snapshot = {};
  const names = (await db.listCollections().toArray()).map((c) => c.name).sort();

  for (const name of names) {
    const collection = db.collection(name);
    const indexes = (await collection.indexes()).sort((a, b) => a.name.localeCompare(b.name));
    snapshot[name] = {
      indexes: indexes.map(canonicalIndex),
      documents: JSON.stringify(await collection.find({}).sort({ _id: 1 }).toArray()),
    };
  }

  return snapshot;
};

const runCli = (args, env, cwd) =>
  new Promise((resolve) => {
    execFile(process.execPath, [MIGRATION_SCRIPT, ...args], { env, cwd }, (error, stdout, stderr) =>
      resolve({ code: error ? error.code ?? 1 : 0, stdout, stderr }),
    );
  });

const MIGRATION_SCRIPT = path.join(
  path.dirname(fileURLToPath(import.meta.url)),
  "../scripts/migrateEmbeddings.js",
);

test("15. --dry-run creates no collections or indexes, changes no data, and makes no embedding calls", async () => {
  // A database the new code has never connected to: it has documents
  // (from the old code) but no `chunks` collection — like production
  // before this change is deployed. Seeded with the raw driver so Mongoose
  // doesn't create anything itself.
  const dbName = `dryrun_${Date.now()}`;
  const db = mongoose.connection.getClient().db(dbName);
  await db.collection("pdfs").insertOne({
    userId: new mongoose.Types.ObjectId(),
    fileName: "old.pdf",
    originalName: "old.pdf",
    filePath: "/nonexistent/old.pdf",
    extractedText: pageText("old"),
    pages: [{ pageNumber: 1, text: pageText("old") }],
    pageCount: 1,
    uploadedAt: new Date(),
  });

  const before = await snapshotDatabase(db);
  assert.deepEqual(Object.keys(before), ["pdfs"]);

  // Isolated child process: an empty working directory (so no .env file is
  // loaded) and a minimal environment. Gemini is the active provider but
  // has NO key, so any attempt to embed would throw and fail the run.
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), "documind-dryrun-"));
  const { code, stdout, stderr } = await runCli(["--dry-run"], {
    PATH: process.env.PATH,
    MONGODB_URI: mongod.getUri(dbName),
    AI_EMBEDDING_PROVIDER: "gemini",
    GEMINI_API_KEY: "",
    GROQ_API_KEY: "",
    VECTORSTORE_DIR: path.join(cwd, "vectorstore"),
  }, cwd);
  fs.rmSync(cwd, { recursive: true, force: true });

  assert.equal(code, 0, `dry run failed: ${stderr}`);
  assert.match(stdout, /Embedding signature: gemini\/gemini-embedding-001\. 1 document\(s\) need embedding/);
  assert.match(stdout, /Dry run: no embedding calls made, nothing written\./);

  const after = await snapshotDatabase(db);
  assert.deepEqual(after, before, "database unchanged: no new collections, indexes or data");
  assert.ok(!("chunks" in after), "no chunks collection created");

  await db.dropDatabase();
});

test("15b. the database snapshot detects index changes beyond the key pattern", async () => {
  // Guards test 15's comparison itself: changes that keep the same key
  // pattern (name, options, compound field order) must all be visible.
  const db = mongoose.connection.getClient().db(`snapshot_${Date.now()}`);
  const items = db.collection("items");
  await items.insertOne({ a: 1, b: 1 });

  const variants = [
    [{ a: 1, b: 1 }, { name: "ab" }],
    [{ a: 1, b: 1 }, { name: "renamed" }], // same key, different name
    [{ a: 1, b: 1 }, { name: "ab", unique: true }], // same key and name, new option
    [{ a: 1, b: 1 }, { name: "ab", partialFilterExpression: { a: { $gt: 0 } } }],
    [{ b: 1, a: 1 }, { name: "ab" }], // same fields, different compound order
  ];

  const snapshots = [];
  for (const [key, options] of variants) {
    await items.createIndex(key, options);
    snapshots.push(JSON.stringify(await snapshotDatabase(db)));
    assert.equal(snapshots.at(-1), JSON.stringify(await snapshotDatabase(db)), "deterministic");
    await items.dropIndex(options.name);
  }

  assert.equal(new Set(snapshots).size, variants.length, "every variant snapshots differently");

  await db.dropDatabase();
});

// HTTP-level regression tests for POST /api/pdf/upload.
//
// Exercises the real router (auth → multer → controller) over a real HTTP
// socket. Fully offline: MongoDB is mongodb-memory-server and the embedding
// API is replaced via setEmbeddingsFactoryForTesting, so no provider is
// called and no real data is touched.
//
// Guards the contract the frontend relies on: when every file fails, the
// response is 400 with a per-file `errors` array explaining why.
//
// Run: npm test   (from Backend/)
import { test, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";
import express from "express";
import jwt from "jsonwebtoken";
import mongoose from "mongoose";
import { MongoMemoryServer } from "mongodb-memory-server";
import { Embeddings } from "@langchain/core/embeddings";

// Must be set before ragService.js is imported (read at module load).
const VECTORSTORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "documind-upload-vs-"));
process.env.VECTORSTORE_DIR = VECTORSTORE_DIR;
process.env.AI_EMBEDDING_PROVIDER = "gemini";
process.env.JWT_SECRET = "test-only-secret";

const { setEmbeddingsFactoryForTesting } = await import(
  "../services/embeddingProvider.js"
);
const { default: pdfRoutes } = await import("../routes/pdfRoutes.js");
const { default: PDF } = await import("../models/PDF.js");
const { default: Chunk } = await import("../models/Chunk.js");
const { default: User } = await import("../models/User.js");

// ── Fake embedding API ────────────────────────────────────────────────────

const DIMS = 8;
const vectorFor = (text) => {
  let hash = 2166136261;
  for (const ch of text) hash = Math.imul(hash ^ ch.charCodeAt(0), 16777619) >>> 0;
  return Array.from({ length: DIMS }, (_, i) => ((hash >>> i) % 1000) / 1000 + i);
};

class FakeEmbeddings extends Embeddings {
  constructor(failWith = null) {
    super({});
    this.failWith = failWith;
  }
  async embedDocuments(texts) {
    if (this.failWith) throw this.failWith();
    return texts.map(vectorFor);
  }
  async embedQuery(text) {
    if (this.failWith) throw this.failWith();
    return vectorFor(text);
  }
}

const useEmbeddings = (failWith = null) =>
  setEmbeddingsFactoryForTesting(() => new FakeEmbeddings(failWith));

// ── Server + fixtures ─────────────────────────────────────────────────────

let mongod;
let server;
let baseUrl;
let token;

before(async () => {
  mongod = await MongoMemoryServer.create();
  await mongoose.connect(mongod.getUri());
  await Chunk.init();

  const user = await User.create({
    name: "Upload Tester",
    email: "upload-tester@example.test",
    password: "password123",
  });
  token = jwt.sign({ id: user._id }, process.env.JWT_SECRET);

  const app = express();
  app.use("/api/pdf", pdfRoutes);
  await new Promise((resolve) => {
    server = app.listen(0, "127.0.0.1", resolve);
  });
  baseUrl = `http://127.0.0.1:${server.address().port}`;
});

after(async () => {
  setEmbeddingsFactoryForTesting(null);
  // Remove any file a successful upload left in Backend/uploads.
  for (const pdf of await PDF.find({}, "filePath")) {
    if (pdf.filePath && fs.existsSync(pdf.filePath)) fs.unlinkSync(pdf.filePath);
  }
  await new Promise((resolve) => server.close(resolve));
  await mongoose.disconnect();
  await mongod.stop();
  fs.rmSync(VECTORSTORE_DIR, { recursive: true, force: true });
});

beforeEach(() => useEmbeddings());

const LONG_TEXT = Array.from(
  { length: 40 },
  (_, i) => `Line ${i}: DocuMind upload regression test content about retrieval.`,
).join("\n");

const upload = async (files, { auth = true } = {}) => {
  const form = new FormData();
  for (const { name, content } of files) {
    form.append("files", new Blob([content], { type: "text/plain" }), name);
  }
  const res = await fetch(`${baseUrl}/api/pdf/upload`, {
    method: "POST",
    headers: auth ? { Authorization: `Bearer ${token}` } : {},
    body: form,
  });
  return { status: res.status, body: await res.json() };
};

// ── Tests ─────────────────────────────────────────────────────────────────

test("rejects an upload without a token (401)", async () => {
  const { status, body } = await upload([{ name: "a.txt", content: LONG_TEXT }], {
    auth: false,
  });
  assert.equal(status, 401);
  assert.equal(body.success, false);
});

test("file with no readable text → 400 with a per-file reason", async () => {
  const { status, body } = await upload([{ name: "empty.txt", content: "  " }]);

  assert.equal(status, 400);
  assert.equal(body.success, false);
  assert.equal(body.message, "No files were processed successfully.");
  assert.ok(Array.isArray(body.errors));
  assert.equal(body.errors.length, 1);
  assert.match(body.errors[0], /^empty\.txt: .*little or no readable text/);
});

test("embedding provider failure → 400 whose errors carry the provider's reason", async () => {
  useEmbeddings(() =>
    Object.assign(new Error("Simulated embedding provider failure XYZ"), { status: 400 }),
  );

  const { status, body } = await upload([{ name: "notes.txt", content: LONG_TEXT }]);

  assert.equal(status, 400);
  assert.equal(body.success, false);
  assert.equal(body.message, "No files were processed successfully.");
  assert.equal(body.errors.length, 1);
  assert.match(body.errors[0], /^notes\.txt: /);
  assert.match(body.errors[0], /Simulated embedding provider failure XYZ/);
});

test("every failing file gets its own entry in errors", async () => {
  const { status, body } = await upload([
    { name: "one.txt", content: "" },
    { name: "two.txt", content: "tiny" },
  ]);

  assert.equal(status, 400);
  assert.equal(body.errors.length, 2);
  assert.match(body.errors[0], /^one\.txt: /);
  assert.match(body.errors[1], /^two\.txt: /);
});

test("successful upload → 201, document stored, no errors field", async () => {
  const { status, body } = await upload([{ name: "good.txt", content: LONG_TEXT }]);

  assert.equal(status, 201, JSON.stringify(body));
  assert.equal(body.success, true);
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].originalName, "good.txt");
  assert.equal(body.errors, undefined);

  const stored = await PDF.findById(body.files[0].id);
  assert.ok(stored, "document saved in MongoDB");
  assert.ok((await Chunk.countDocuments({ pdfId: stored._id })) > 0, "chunks saved");
});

test("mixed batch → 201 with the failed file listed in errors", async () => {
  const { status, body } = await upload([
    { name: "ok.txt", content: LONG_TEXT },
    { name: "blank.txt", content: "" },
  ]);

  assert.equal(status, 201);
  assert.equal(body.files.length, 1);
  assert.equal(body.files[0].originalName, "ok.txt");
  assert.equal(body.errors.length, 1);
  assert.match(body.errors[0], /^blank\.txt: /);
});

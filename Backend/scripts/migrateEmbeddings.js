#!/usr/bin/env node
/**
 * One-time migration: embed documents that have text in MongoDB but no
 * saved chunk embeddings for the ACTIVE embedding provider/model, and save
 * those embeddings to MongoDB (Chunk collection). After this, FAISS can be
 * rebuilt from MongoDB on every restart without calling the embedding API.
 *
 * Usage (from Backend/):
 *   npm run migrate:embeddings -- --dry-run
 *   npm run migrate:embeddings -- --yes [--user <id>] [--max-chunks N]
 *                                       [--batch-size N] [--delay-ms N]
 *                                       [--rebuild-index]
 *
 *   --dry-run        List what would be embedded and estimate API requests.
 *                    Strictly read-only: makes NO embedding calls, and
 *                    creates/changes nothing in MongoDB — not even the
 *                    collections and indexes Mongoose would normally create
 *                    automatically on connect (see DRY_RUN_CONNECT_OPTIONS).
 *   --yes            Required for a real run (guards against running it
 *                    against the wrong database by accident).
 *   --user <id>      Only migrate this user's documents.
 *   --max-chunks N   Stop before a document that would take this run past
 *                    N embedded chunks (stays inside a known quota budget).
 *   --batch-size N   Chunks per embedding request (default 100).
 *   --delay-ms N     Pause between requests (default 0).
 *   --rebuild-index  After embedding, rebuild the local FAISS index for each
 *                    migrated user from saved embeddings. Only useful when
 *                    run on the same machine as the server; otherwise the
 *                    server rebuilds on its next restart (or via Re-index).
 *
 * Quota policy: NO retries. The first 429 / quota error stops the run
 * immediately. Documents finished before it stay saved; the interrupted
 * one is marked "failed" with nothing half-saved. Re-running later picks
 * up where it stopped — finished documents are always skipped.
 *
 * Safe to run while the server is live: each document is re-read and
 * claimed atomically right before it's embedded, so a document that an
 * upload finished (or is still embedding) after this run started is
 * skipped, and a failing attempt only ever removes its own rows.
 */
import dotenv from "dotenv";
import mongoose from "mongoose";
import { fileURLToPath } from "url";
import PDF from "../models/PDF.js";
import {
  getActiveEmbeddingProviderName,
  getEmbeddingModelName,
} from "../services/embeddingProvider.js";
import {
  countChunksForDocument,
  embedAndPersistDocument,
  reindexActiveProvider,
  safeErrorMessage,
} from "../utils/ragService.js";

// Gemini's embedContent accepts at most this many inputs per request (see
// GEMINI_EMBED_BATCH_SIZE in embeddingProvider.js); larger --batch-size
// values are still split into requests of this size.
const MAX_INPUTS_PER_REQUEST = 100;

const isQuotaError = (error) =>
  error?.status === 429 ||
  /RESOURCE_EXHAUSTED|"code"\s*:\s*429\b|quota/i.test(error?.message || "");

// Errors that will fail identically for every remaining document, so
// carrying on would only repeat them.
const isConfigurationError = (error) =>
  [401, 403, 404].includes(error?.status) ||
  error?.name === "GeminiEmbeddingNotConfiguredError";

export const parseArgs = (argv) => {
  const options = {
    dryRun: false,
    yes: false,
    userId: null,
    maxChunks: null,
    batchSize: 100,
    delayMs: 0,
    rebuildIndex: false,
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    const next = () => {
      const value = argv[++i];
      if (value === undefined) throw new Error(`${arg} needs a value`);
      return value;
    };
    const positiveInt = (value) => {
      const n = Number(value);
      if (!Number.isInteger(n) || n < 0) throw new Error(`${arg} must be a whole number`);
      return n;
    };

    if (arg === "--dry-run") options.dryRun = true;
    else if (arg === "--yes") options.yes = true;
    else if (arg === "--user") options.userId = next();
    else if (arg === "--max-chunks") options.maxChunks = positiveInt(next());
    else if (arg === "--batch-size") options.batchSize = positiveInt(next()) || 100;
    else if (arg === "--delay-ms") options.delayMs = positiveInt(next());
    else if (arg === "--rebuild-index") options.rebuildIndex = true;
    else throw new Error(`Unknown option: ${arg}`);
  }

  return options;
};

// Documents with stored text but no committed embeddings for the active
// signature (never embedded, pending from an interrupted run, failed, or
// embedded under a different provider/model).
const findDocumentsToMigrate = ({ userId }, provider, model) =>
  PDF.find({
    ...(userId ? { userId } : {}),
    extractedText: { $exists: true, $ne: "" },
    $nor: [
      {
        "embedding.status": "ready",
        "embedding.provider": provider,
        "embedding.model": model,
      },
    ],
  }).sort({ uploadedAt: 1 });

const requestsFor = (chunks, batchSize) =>
  Math.ceil(chunks / Math.min(batchSize, MAX_INPUTS_PER_REQUEST));

/**
 * Runs the migration against the already-connected mongoose instance.
 * Returns a summary; `stopReason` is set when the run ended early.
 */
export const runMigration = async (options, log = console) => {
  const provider = getActiveEmbeddingProviderName();
  const model = getEmbeddingModelName(provider);
  const pdfs = await findDocumentsToMigrate(options, provider, model);

  const plan = [];
  for (const pdf of pdfs) {
    plan.push({ pdf, chunks: await countChunksForDocument(pdf) });
  }

  const totalChunks = plan.reduce((sum, item) => sum + item.chunks, 0);
  const totalRequests = plan.reduce(
    (sum, item) => sum + requestsFor(item.chunks, options.batchSize),
    0,
  );

  log.log(
    `Embedding signature: ${provider}/${model}. ${plan.length} document(s) need embedding: ${totalChunks} chunk(s), ~${totalRequests} embedding request(s).`,
  );

  const summary = {
    provider,
    model,
    documentsToMigrate: plan.length,
    totalChunks,
    totalRequests,
    migrated: 0,
    migratedChunks: 0,
    failed: 0,
    // Documents found in the plan but not embedded by this run, because
    // their CURRENT state (re-read just before embedding) made it
    // unnecessary or unsafe: finished meanwhile (e.g. an upload completed),
    // deleted, or owned by another live attempt.
    skipped: { alreadyReady: 0, deleted: 0, inProgress: 0 },
    remaining: plan.length,
    stopReason: null,
    usersMigrated: [],
  };

  if (options.dryRun) {
    for (const { pdf, chunks } of plan) {
      log.log(
        `  [dry-run] ${pdf._id} "${pdf.originalName}" (user ${pdf.userId}): ${chunks} chunk(s), status=${pdf.embedding?.status ?? "none"}`,
      );
    }
    log.log("Dry run: no embedding calls made, nothing written.");
    return summary;
  }

  const users = new Set();

  for (const { pdf, chunks } of plan) {
    if (
      options.maxChunks !== null &&
      summary.migratedChunks + chunks > options.maxChunks
    ) {
      summary.stopReason = "max-chunks";
      log.log(
        `Stopping: "${pdf.originalName}" (${chunks} chunk(s)) would exceed --max-chunks ${options.maxChunks}.`,
      );
      break;
    }

    try {
      // The plan was built at the start of the run; this document may have
      // been finished, deleted or claimed since. embedAndPersistDocument
      // re-reads its current state and claims it atomically, skipping it
      // (with no embedding call) unless it still needs embedding.
      const result = await embedAndPersistDocument(pdf, {
        batchSize: options.batchSize,
        delayMs: options.delayMs,
      });

      if (result.skipped) {
        const key = {
          "already-ready": "alreadyReady",
          deleted: "deleted",
          "in-progress": "inProgress",
        }[result.skipped];
        summary.skipped[key] += 1;
        log.log(`  – ${pdf._id} "${pdf.originalName}": skipped (${result.skipped})`);
        continue;
      }

      summary.migrated += 1;
      summary.migratedChunks += chunks;
      users.add(pdf.userId.toString());
      log.log(`  ✓ ${pdf._id} "${pdf.originalName}": ${chunks} chunk(s) saved`);
    } catch (error) {
      // Another attempt took the document over mid-way: not this run's
      // failure, and that attempt is responsible for finishing it.
      if (error?.name === "EmbeddingClaimLostError") {
        summary.skipped.inProgress += 1;
        log.log(`  – ${pdf._id} "${pdf.originalName}": skipped (taken over by another attempt)`);
        continue;
      }

      summary.failed += 1;
      log.error(`  ✗ ${pdf._id} "${pdf.originalName}": ${safeErrorMessage(error)}`);

      if (isQuotaError(error)) {
        summary.stopReason = "quota";
        log.error(
          "Stopping: embedding quota exhausted (429). Not retrying. Re-run after the quota resets; finished documents will be skipped.",
        );
        break;
      }

      if (isConfigurationError(error)) {
        summary.stopReason = "configuration";
        log.error("Stopping: embedding API configuration error (key/model).");
        break;
      }
    }
  }

  // Still needing embedding: everything not migrated, minus documents that
  // turned out to be finished or deleted by the time they were reached.
  summary.remaining =
    plan.length -
    summary.migrated -
    summary.skipped.alreadyReady -
    summary.skipped.deleted;
  summary.usersMigrated = [...users];

  if (options.rebuildIndex) {
    for (const userId of summary.usersMigrated) {
      const result = await reindexActiveProvider(userId);
      log.log(
        `  Rebuilt local index for user ${userId}: ${result.chunks} chunk(s)${result.keptLegacyIndex ? " (kept existing index: documents still pending)" : ""}`,
      );
    }
  }

  log.log(
    `Done: ${summary.migrated} migrated (${summary.migratedChunks} chunk(s)), ${summary.failed} failed, ` +
      `${summary.skipped.alreadyReady + summary.skipped.deleted + summary.skipped.inProgress} skipped ` +
      `(${summary.skipped.alreadyReady} already ready, ${summary.skipped.deleted} deleted, ${summary.skipped.inProgress} in progress elsewhere), ` +
      `${summary.remaining} remaining.`,
  );

  return summary;
};

// Mongoose normally creates each model's collection and indexes as soon as
// it connects (e.g. the empty `chunks` collection and its indexes, on a
// database the new server hasn't started against yet). A dry run must not
// change the database at all, so it connects with both turned off. Mongoose
// checks these only after the connection opens, so setting them here
// applies to models already loaded by the imports above. The real
// migration connects with Mongoose's defaults, unchanged.
export const DRY_RUN_CONNECT_OPTIONS = Object.freeze({
  autoIndex: false,
  autoCreate: false,
});

// Host only — never print credentials.
const describeDatabase = (uri) => {
  try {
    return new URL(uri).host;
  } catch {
    return "(unparseable URI)";
  }
};

const main = async () => {
  dotenv.config();

  const options = parseArgs(process.argv.slice(2));
  const uri = process.env.MONGODB_URI || process.env.MONGO_URI;

  if (!uri) throw new Error("MONGODB_URI is not set.");

  console.log(`Database: ${describeDatabase(uri)}`);

  if (!options.dryRun && !options.yes) {
    throw new Error(
      "This spends embedding quota and writes to the database above. Run with --dry-run first, then add --yes.",
    );
  }

  await mongoose.connect(
    uri,
    options.dryRun ? { ...DRY_RUN_CONNECT_OPTIONS } : undefined,
  );

  if (options.dryRun) {
    // Mongoose's connect-time model setup (collection/index creation) runs
    // in the background and could otherwise still be in flight when a quick
    // dry run disconnects. Wait for it here, so the read-only settings
    // above are what decide it — deterministically — rather than timing.
    // With those settings it does nothing.
    await Promise.all(
      mongoose.modelNames().map((name) => mongoose.model(name).init()),
    );
  }

  try {
    const summary = await runMigration(options);
    process.exitCode = summary.stopReason === "quota" ? 2 : summary.failed > 0 ? 1 : 0;
  } finally {
    await mongoose.disconnect();
  }
};

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`Migration failed: ${safeErrorMessage(error)}`);
    process.exitCode = 1;
  });
}

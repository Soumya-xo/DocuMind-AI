import { FaissStore } from "@langchain/community/vectorstores/faiss";
import { Document } from "@langchain/core/documents";
import { RecursiveCharacterTextSplitter } from "langchain/text_splitter";
import mongoose from "mongoose";
import path from "path";
import PDF from "../models/PDF.js";
import Chunk, { encodeVector, decodeVector } from "../models/Chunk.js";
import crypto from "crypto";
import fs from "fs";
import { fileURLToPath } from "url";
import { generateText, streamText } from "../services/aiProvider.js";
import {
  getActiveEmbeddingProviderName,
  getEmbeddings,
  getEmbeddingModelName,
  getEmbeddingSignature,
  NoEmbeddingCallsAllowed,
  OLLAMA_EMBEDDING_PROVIDER,
} from "../services/embeddingProvider.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Overridable so the test suite can use a throwaway directory instead of
// the real vectorstore/. Not part of the normal .env setup.
const VECTORSTORE_DIR =
  process.env.VECTORSTORE_DIR || path.join(__dirname, "../vectorstore");

if (!fs.existsSync(VECTORSTORE_DIR)) {
  fs.mkdirSync(VECTORSTORE_DIR, { recursive: true });
}

// Provider-specific FAISS storage. Nomic and Gemini vectors are different
// dimensionality/semantics and must never share an index (see
// embeddingProvider.js), so each provider gets its own store directory.
//
// LEGACY COMPATIBILITY: every vector store that existed before this
// abstraction lived flat at vectorstore/user_<id>/ and was always built
// with Ollama/Nomic. Rather than migrating those files (risking data loss
// for a working index), the flat path is simply recognized AS the Ollama
// store going forward. Any other provider (currently just Gemini) gets its
// own nested subdirectory instead, so it can never collide with the legacy
// path. No existing file is moved, renamed, or deleted by this change.
const getUserVectorStorePath = (userId, providerName) => {
  const userDir = path.join(VECTORSTORE_DIR, `user_${userId}`);

  return providerName === OLLAMA_EMBEDDING_PROVIDER
    ? userDir
    : path.join(userDir, providerName);
};

// Per-store metadata sidecar recording which embedding provider/model built
// it — written after every successful save, and checked before every load.
// Legacy Ollama stores predate this file, so a missing meta.json is treated
// as "assumed Ollama" rather than an error (see assertStoreProviderMatches),
// and gets a meta.json of its own the next time it's saved.
const METADATA_FILENAME = "embedding-meta.json";

const readStoreMetadata = (storePath) => {
  const metaPath = path.join(storePath, METADATA_FILENAME);

  if (!fs.existsSync(metaPath)) return null;

  try {
    return JSON.parse(fs.readFileSync(metaPath, "utf-8"));
  } catch {
    return null;
  }
};

// `source` in a store's metadata marks an index built entirely from chunk
// vectors saved in MongoDB (see buildFaissFromStoredChunksUnlocked). Such an
// index can be compared against MongoDB and rebuilt from it for free.
// Indexes without it are LEGACY: built by embedding text directly, before
// vectors were persisted, so they may hold documents MongoDB has no vectors
// for yet — those are never replaced while still healthy (see
// rebuildFromStoredChunksUnlocked).
const STORE_SOURCE_STORED_EMBEDDINGS = "mongo-embeddings";

// `extra` may carry { source, embeddingDimensions, chunkCount }. Undefined
// values are dropped by JSON.stringify, so passing through an existing
// store's (absent) source keeps a legacy store marked as legacy.
const writeStoreMetadata = (storePath, providerName, extra = {}) => {
  const metaPath = path.join(storePath, METADATA_FILENAME);

  fs.writeFileSync(
    metaPath,
    JSON.stringify(
      {
        embeddingProvider: providerName,
        embeddingModel: getEmbeddingModelName(providerName),
        ...extra,
        updatedAt: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
};

// Refuses to load a store whose recorded provider or model doesn't match
// the one about to query/rebuild it. This is the hard safety net against
// ever loading a Gemini index with Nomic embeddings (or vice versa, or two
// different models of one provider) — mismatched dimensionality would
// throw deep inside FAISS at best, or silently return garbage
// nearest-neighbors at worst. Returns the store's metadata (null if none).
const assertStoreProviderMatches = (storePath, providerName) => {
  const meta = readStoreMetadata(storePath);

  if (meta?.embeddingProvider && meta.embeddingProvider !== providerName) {
    throw new Error(
      `Vector store at "${storePath}" was built with embedding provider ` +
        `"${meta.embeddingProvider}" but the active provider is ` +
        `"${providerName}". Refusing to load it to avoid mixing incompatible ` +
        `embeddings. Set AI_EMBEDDING_PROVIDER back to "${meta.embeddingProvider}", ` +
        `or re-index this user's documents under the new provider.`,
    );
  }

  const activeModel = getEmbeddingModelName(providerName);

  if (meta?.embeddingModel && meta.embeddingModel !== activeModel) {
    throw new Error(
      `Vector store at "${storePath}" was built with embedding model ` +
        `"${meta.embeddingModel}" but the active model is "${activeModel}". ` +
        `Refusing to load it to avoid mixing incompatible embeddings.`,
    );
  }

  return meta;
};

const FAISS_INDEX_FILENAME = "faiss.index";
const FAISS_DOCSTORE_FILENAME = "docstore.json";

// A directory "existing" is not the same as a FAISS store existing at that
// path: the legacy Ollama path IS the shared user_<id> directory, which may
// exist purely because a Gemini store lives in a nested subfolder beneath
// it. Always check for the index file itself, never just the directory.
const hasVectorStore = (storePath) =>
  fs.existsSync(path.join(storePath, FAISS_INDEX_FILENAME));

// Deletes a provider's vector store without disturbing a sibling provider's
// data. The legacy Ollama store's path is the shared user_<id> directory
// (see getUserVectorStorePath) which may also hold another provider's
// nested subdirectory — so clearing it must remove only the Ollama store's
// own known files, never the whole directory. Any other provider's store
// lives in its own dedicated subdirectory, so removing that whole directory
// is safe and leaves the legacy Ollama files (one level up) untouched.
const removeVectorStore = (storePath, providerName) => {
  if (providerName === OLLAMA_EMBEDDING_PROVIDER) {
    for (const filename of [
      FAISS_INDEX_FILENAME,
      FAISS_DOCSTORE_FILENAME,
      METADATA_FILENAME,
    ]) {
      const filePath = path.join(storePath, filename);
      if (fs.existsSync(filePath)) fs.rmSync(filePath, { force: true });
    }
    return;
  }

  fs.rmSync(storePath, { recursive: true, force: true });
};

// Throws if the FAISS files in `dir` aren't structurally sound. Used both
// to verify a freshly-built store before it's swapped live (see
// saveVectorStoreAtomically) and to check an existing store on startup
// (see diagnoseVectorStore).
const verifyStoreFiles = (dir) => {
  const indexPath = path.join(dir, FAISS_INDEX_FILENAME);
  const docstorePath = path.join(dir, FAISS_DOCSTORE_FILENAME);

  if (!fs.existsSync(indexPath) || fs.statSync(indexPath).size === 0) {
    throw new Error("FAISS index file is missing or empty.");
  }

  let parsedDocstore;
  try {
    parsedDocstore = JSON.parse(fs.readFileSync(docstorePath, "utf-8"));
  } catch {
    throw new Error("FAISS docstore.json is missing or not valid JSON.");
  }

  if (!Array.isArray(parsedDocstore) || parsedDocstore.length !== 2) {
    throw new Error("FAISS docstore.json has an unexpected shape.");
  }
};

// ─────────────────────────────────────────────────────────────────────────
// Per-user index write lock. Every operation that writes a user's FAISS
// files (upload, delete-rebuild, re-index) runs through this, so two
// writers for the same user never interleave — e.g. an upload arriving
// while startup recovery is rebuilding that user's index waits for the
// rebuild instead of being overwritten by it. Different users never block
// each other. Purely in-process, which matches the single-instance deploy.
// ─────────────────────────────────────────────────────────────────────────
const userIndexLocks = new Map();

const withUserIndexLock = (userId, task) => {
  const key = userId.toString();
  const previous = userIndexLocks.get(key) || Promise.resolve();

  const run = previous.then(task);
  const tail = run.catch(() => {});

  userIndexLocks.set(key, tail);
  tail.then(() => {
    if (userIndexLocks.get(key) === tail) userIndexLocks.delete(key);
  });

  return run;
};

// Full rebuilds currently in flight, by userId. A second re-index request
// for the same user (manual endpoint + startup recovery, or two clicks)
// joins the running rebuild instead of starting another one.
const inFlightRebuilds = new Map();

// ─────────────────────────────────────────────────────────────────────────
// Chunking. One shared implementation for every path that turns document
// text into chunks, so uploads and migrations always produce identical
// chunk boundaries/metadata.
// ─────────────────────────────────────────────────────────────────────────
const createSplitter = () =>
  new RecursiveCharacterTextSplitter({
    chunkSize: 1000,
    chunkOverlap: 200,
  });

// The per-page text stored on a PDF record. Documents uploaded before
// per-page text existed fall back to their flat extractedText with a null
// pageNumber — a safe, non-destructive fallback, not a fabricated page.
const getDocumentPageTexts = (pdf) => {
  if (Array.isArray(pdf.pages) && pdf.pages.length > 0) {
    return pdf.pages.map((page) => ({
      pageNumber: page.pageNumber ?? null,
      text: page.text,
    }));
  }

  return pdf.extractedText?.trim()
    ? [{ pageNumber: null, text: pdf.extractedText }]
    : [];
};

// Chunk each page independently so a single chunk never straddles a page
// boundary — this is what makes pageNumber reliable per chunk, and as a
// side effect keeps each chunk topically coherent.
const buildChunkDocs = async (pageTexts, { pdfId, fileName, userId }) => {
  const splitter = createSplitter();
  const docs = [];
  let runningChunkIndex = 0;

  for (const page of pageTexts) {
    if (!page.text || page.text.trim().length === 0) continue;

    const pageDocs = await splitter.createDocuments(
      [page.text],
      [
        {
          pdfId,
          // documentId is an explicit alias for pdfId — this is the stable
          // Mongo _id used everywhere for per-document filtering.
          documentId: pdfId,
          fileName,
          userId,
          pageNumber: page.pageNumber ?? null,
        },
      ],
    );

    for (const doc of pageDocs) {
      doc.metadata.chunkIndex = runningChunkIndex;
      runningChunkIndex += 1;
      docs.push(doc);
    }
  }

  return docs;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Embeds `texts`, optionally in caller-sized slices with a pause between
// them (used by the migration script to stay inside per-minute limits).
// `beforeEachBatch` runs before every request after the first — used to
// confirm the caller still owns the document's claim. No retry of any
// kind: an error — including a 429 quota error — is thrown to the caller
// on its first occurrence.
const embedTexts = async (
  embeddings,
  texts,
  { batchSize, delayMs = 0, beforeEachBatch } = {},
) => {
  if (!batchSize || batchSize >= texts.length) {
    return embeddings.embedDocuments(texts);
  }

  const vectors = [];

  for (let i = 0; i < texts.length; i += batchSize) {
    if (i > 0) {
      if (delayMs > 0) await sleep(delayMs);
      if (beforeEachBatch) await beforeEachBatch();
    }

    const part = await embeddings.embedDocuments(texts.slice(i, i + batchSize));
    vectors.push(...part);
  }

  return vectors;
};

// Returns the common dimensionality, or throws if the embedding response
// doesn't line up with the chunks it's supposed to describe.
const validateVectors = (vectors, expectedCount) => {
  if (!Array.isArray(vectors) || vectors.length !== expectedCount) {
    throw new Error(
      `Embedding returned ${vectors?.length ?? 0} vector(s) for ${expectedCount} chunk(s).`,
    );
  }

  const dimensions = vectors[0]?.length;

  if (!Number.isInteger(dimensions) || dimensions <= 0) {
    throw new Error("Embedding returned an empty vector.");
  }

  for (const vector of vectors) {
    if (vector.length !== dimensions) {
      throw new Error("Embedding returned vectors of different lengths.");
    }

    for (const value of vector) {
      if (!Number.isFinite(value)) {
        throw new Error("Embedding returned a non-numeric vector value.");
      }
    }
  }

  return dimensions;
};

// ─────────────────────────────────────────────────────────────────────────
// Embedding claims. Exactly one attempt at a time may embed a document:
// it must first CLAIM the document (a conditional update that sets
// embedding.status = "pending" with its own attemptId), and every later
// write it makes is conditional on still holding that claim. A claim older
// than EMBEDDING_CLAIM_STALE_MS without a heartbeat is treated as abandoned
// (crashed worker) and may be taken over.
// ─────────────────────────────────────────────────────────────────────────
const EMBEDDING_CLAIM_STALE_MS = process.env.EMBEDDING_CLAIM_STALE_MS
  ? parseInt(process.env.EMBEDDING_CLAIM_STALE_MS, 10)
  : 15 * 60 * 1000;

const newAttemptId = () => crypto.randomUUID();

/**
 * The `embedding` value to create a new PDF record with, so an upload owns
 * its document's embedding claim from the moment the record exists — no
 * other worker (e.g. a concurrent migration run) can claim it in between.
 * Pass the record to indexNewDocument, which continues under this claim.
 */
export const newEmbeddingClaim = () => {
  const { provider, model } = getEmbeddingSignature();

  return {
    status: "pending",
    provider,
    model,
    attemptId: newAttemptId(),
    claimedAt: new Date(),
  };
};

class EmbeddingClaimLostError extends Error {
  constructor(message) {
    super(message);
    this.name = "EmbeddingClaimLostError";
  }
}

// A document is claimable unless it's already "ready" for this signature,
// or another attempt holds a live (non-stale) "pending" claim on it.
const claimableFilter = (pdfId, provider, model) => ({
  _id: pdfId,
  $nor: [
    {
      "embedding.status": "ready",
      "embedding.provider": provider,
      "embedding.model": model,
    },
    {
      "embedding.status": "pending",
      "embedding.attemptId": { $exists: true },
      "embedding.claimedAt": { $gt: new Date(Date.now() - EMBEDDING_CLAIM_STALE_MS) },
    },
  ],
});

// Why a claim couldn't be taken: "deleted", "already-ready" or
// "in-progress" (another live attempt owns it).
const explainUnclaimable = async (pdfId, provider, model) => {
  const current = await PDF.findById(pdfId).select("embedding").lean();

  if (!current) return "deleted";

  if (
    current.embedding?.status === "ready" &&
    current.embedding.provider === provider &&
    current.embedding.model === model
  ) {
    return "already-ready";
  }

  return "in-progress";
};

/**
 * Chunk a document, embed every chunk, and save the chunks WITH their
 * vectors to MongoDB. This is the only function that spends embedding-API
 * quota for document content, and it does so at most once per document per
 * embedding signature.
 *
 * Concurrency safety:
 *   1. CLAIM — re-checks the document's CURRENT state in MongoDB and takes
 *      ownership with one conditional update. Already-ready, deleted, or
 *      owned-by-a-live-attempt documents are skipped before any embedding
 *      call. (With `attemptId`, the caller already holds the claim — see
 *      newEmbeddingClaim — and it's only verified.)
 *   2. Chunk + embed entirely in memory; for multi-batch runs the claim is
 *      re-verified (and refreshed) before every further request.
 *   3. Insert rows tagged with this attemptId. They're invisible to rebuilds
 *      until step 4.
 *   4. COMMIT — status → "ready" only if this attempt still holds the claim.
 *   5. Remove rows of other attempts for this document+signature (they can
 *      never commit, since commit requires holding the claim).
 * Any failure → ONLY this attempt's rows are deleted, and status → "failed"
 * only if this attempt still holds the claim. A competing attempt's saved
 * embeddings are never touched.
 *
 * Returns { skipped: null, provider, model, dimensions, attemptId, chunks }
 * on success (chunks carry their saved row fields plus `values`), or
 * { skipped: "already-ready" | "deleted" | "in-progress" } without having
 * made any embedding call. Throws on embedding/validation/write failures,
 * and with name "EmbeddingClaimLostError" if the claim was taken over
 * mid-attempt.
 */
export const embedAndPersistDocument = async (
  pdf,
  { batchSize, delayMs, attemptId: existingAttemptId } = {},
) => {
  const { provider, model } = getEmbeddingSignature();
  const pdfId = pdf._id;
  const attemptId = existingAttemptId ?? newAttemptId();
  const ownedFilter = { _id: pdfId, "embedding.attemptId": attemptId };

  // 1. Claim (or verify an existing claim), refreshing claimedAt.
  const claimed = existingAttemptId
    ? await PDF.findOneAndUpdate(
        { ...ownedFilter, "embedding.status": "pending" },
        { $set: { "embedding.claimedAt": new Date() } },
        { new: true },
      )
    : await PDF.findOneAndUpdate(
        claimableFilter(pdfId, provider, model),
        {
          $set: {
            embedding: {
              status: "pending",
              provider,
              model,
              attemptId,
              claimedAt: new Date(),
            },
          },
        },
        { new: true },
      );

  if (!claimed) {
    return { skipped: await explainUnclaimable(pdfId, provider, model) };
  }

  // Heartbeat: confirms this attempt still owns the claim and refreshes it.
  const confirmClaim = async () => {
    const result = await PDF.updateOne(
      { ...ownedFilter, "embedding.status": "pending" },
      { $set: { "embedding.claimedAt": new Date() } },
    );

    if (result.matchedCount === 0) {
      throw new EmbeddingClaimLostError(
        "Another attempt took over this document (or it was deleted) while it was being embedded.",
      );
    }
  };

  try {
    // Chunk from the CURRENT record (re-read by the claim), not from a copy
    // the caller may have loaded earlier.
    const docs = await buildChunkDocs(getDocumentPageTexts(claimed), {
      pdfId: pdfId.toString(),
      fileName: claimed.originalName,
      userId: claimed.userId.toString(),
    });

    if (docs.length === 0) {
      throw new Error("Document has no text to embed.");
    }

    const embeddings = getEmbeddings(provider);
    const vectors = await embedTexts(
      embeddings,
      docs.map((doc) => doc.pageContent),
      { batchSize, delayMs, beforeEachBatch: confirmClaim },
    );
    const dimensions = validateVectors(vectors, docs.length);

    const rows = docs.map((doc, i) => ({
      _id: new mongoose.Types.ObjectId(),
      userId: claimed.userId,
      pdfId,
      chunkIndex: doc.metadata.chunkIndex,
      pageNumber: doc.metadata.pageNumber,
      fileName: claimed.originalName,
      text: doc.pageContent,
      vector: encodeVector(vectors[i]),
      embeddingProvider: provider,
      embeddingModel: model,
      embeddingDimensions: dimensions,
      attemptId,
    }));

    await Chunk.insertMany(rows, { ordered: true });

    // 4. Commit — only while still holding the claim.
    const committed = await PDF.updateOne(
      { ...ownedFilter, "embedding.status": "pending" },
      {
        $set: {
          embedding: {
            status: "ready",
            provider,
            model,
            dimensions,
            chunkCount: rows.length,
            embeddedAt: new Date(),
            attemptId,
          },
        },
      },
    );

    if (committed.matchedCount === 0) {
      throw new EmbeddingClaimLostError(
        "Another attempt took over this document (or it was deleted) before its embeddings could be committed.",
      );
    }

    // 5. Garbage-collect other attempts' rows (never committed, never will be).
    await Chunk.deleteMany({
      pdfId,
      embeddingProvider: provider,
      embeddingModel: model,
      attemptId: { $ne: attemptId },
    }).catch(() => {});

    console.log(
      `[Embeddings] Saved ${rows.length} chunk embedding(s) for "${claimed.originalName}" (${provider}/${model}, ${dimensions} dims)`,
    );

    return {
      skipped: null,
      provider,
      model,
      dimensions,
      attemptId,
      chunks: rows.map((row, i) => ({ ...row, values: vectors[i] })),
    };
  } catch (error) {
    // Only ever this attempt's own rows, and only this attempt's claim.
    await Chunk.deleteMany({ pdfId, attemptId }).catch(() => {});
    await PDF.updateOne(ownedFilter, {
      $set: {
        embedding: {
          status: "failed",
          provider,
          model,
          attemptId,
          lastError: safeErrorMessage(error),
        },
      },
    }).catch(() => {});

    throw error;
  }
};

// A saved chunk row → the LangChain Document stored in FAISS's docstore.
// Metadata matches exactly what retrieval/citations read (pdfId,
// documentId, fileName, userId, pageNumber, chunkIndex).
const toFaissDocument = (row) =>
  new Document({
    pageContent: row.text,
    metadata: {
      pdfId: row.pdfId.toString(),
      documentId: row.pdfId.toString(),
      fileName: row.fileName,
      userId: row.userId.toString(),
      pageNumber: row.pageNumber ?? null,
      chunkIndex: row.chunkIndex,
    },
  });

// Adds one freshly-persisted document's vectors to the user's existing
// index (no embedding calls — vectors come from embedAndPersistDocument).
// If the user has no index yet (first upload, or the disk was wiped), the
// whole index is built from MongoDB instead, so a lost index comes back
// complete rather than holding only the newest document.
const appendPersistedChunksUnlocked = async (userId, persisted) => {
  const { provider, dimensions, chunks } = persisted;
  const storePath = getUserVectorStorePath(userId, provider);

  if (!hasVectorStore(storePath)) {
    return rebuildFromStoredChunksUnlocked(userId, provider);
  }

  const meta = assertStoreProviderMatches(storePath, provider);
  const store = await FaissStore.load(storePath, new NoEmbeddingCallsAllowed());

  if (store.index.getDimension() !== dimensions) {
    throw new Error(
      `Existing index has ${store.index.getDimension()} dimensions but new vectors have ${dimensions}.`,
    );
  }

  await store.addVectors(
    chunks.map((chunk) => chunk.values),
    chunks.map(toFaissDocument),
    { ids: chunks.map((chunk) => chunk._id.toString()) },
  );

  await saveVectorStoreAtomically(store, storePath, provider, {
    source: meta?.source,
    embeddingDimensions: dimensions,
    chunkCount: store.index.ntotal(),
  });

  return { success: true, chunks: chunks.length };
};

/**
 * Index a newly uploaded document: persist its chunk embeddings to MongoDB
 * (the only step that calls the embedding API), then add those same
 * vectors to the user's FAISS index.
 *
 * If the record was created with newEmbeddingClaim(), the upload already
 * owns the document's claim and continues under it; otherwise it claims
 * the document first.
 *
 * Throws if embedding/persisting fails (the PDF is then left with
 * embedding.status "failed"). If persisting succeeds but updating FAISS
 * fails, MongoDB is already correct, so the index is rebuilt from stored
 * vectors — no further API calls — instead of failing the upload. If the
 * document was skipped (already ready, deleted, or owned by another live
 * attempt), nothing is embedded or indexed here.
 */
export const indexNewDocument = async (pdf) => {
  const userId = pdf.userId.toString();
  const ownsClaim =
    pdf.embedding?.status === "pending" && Boolean(pdf.embedding?.attemptId);

  const persisted = await embedAndPersistDocument(pdf, {
    attemptId: ownsClaim ? pdf.embedding.attemptId : undefined,
  });

  if (persisted.skipped) {
    console.warn(
      `[Embeddings] Not indexing "${pdf.originalName}" here: ${persisted.skipped}.`,
    );
    return { success: true, chunks: 0, skipped: persisted.skipped };
  }

  try {
    await withUserIndexLock(userId, () =>
      appendPersistedChunksUnlocked(userId, persisted),
    );
  } catch (error) {
    console.error(
      `[VectorStore] Embeddings for "${pdf.originalName}" are saved, but updating FAISS failed: ${safeErrorMessage(error)}. Rebuilding from saved embeddings...`,
    );

    await reindexActiveProvider(userId).catch((rebuildError) =>
      console.error(
        `[VectorStore] Rebuild from saved embeddings failed for user ${userId}: ${safeErrorMessage(rebuildError)}`,
      ),
    );
  }

  return { success: true, chunks: persisted.chunks.length };
};

/**
 * Retrieve and assemble relevant document context for a question, without
 * invoking any LLM. Factored out of queryVectorStore so other callers (e.g.
 * the vision/image chat path) can reuse the exact same retrieval, filtering,
 * dedup, and ordering logic instead of re-implementing or bypassing it.
 *
 * Returns { context: null, ... } when there's no vector store yet, or when
 * nothing relevant survives filtering — callers decide what to do in that
 * case (queryVectorStore falls back to AI-only / a "no match" message; the
 * vision path simply proceeds without document context).
 */
export const getRelevantContext = async (
  userId,
  question,
  selectedDocIds = [],
  { topK: topKOverride } = {},
) => {
  const hasDocFilter =
    Array.isArray(selectedDocIds) && selectedDocIds.length > 0;

  if (hasDocFilter) {
    console.log(`📌 Document filter active: ${selectedDocIds.join(", ")}`);
  }

  // If this user's index is being rebuilt right now (e.g. startup recovery
  // after Render wiped the disk), wait for it rather than answering as if
  // they had no documents. A failed rebuild falls through to the normal
  // "no vector store" handling below.
  const pendingRebuild = inFlightRebuilds.get(userId.toString());
  if (pendingRebuild) await pendingRebuild.catch(() => {});

  const providerName = getActiveEmbeddingProviderName();
  const storePath = getUserVectorStorePath(userId, providerName);

  if (!hasVectorStore(storePath)) {
    return { context: null, sourcePDFs: [], sources: [], hasDocFilter };
  }

  assertStoreProviderMatches(storePath, providerName);

  const isAnalysisQuery =
    question.toLowerCase().includes("compare") ||
    question.toLowerCase().includes("difference") ||
    question.toLowerCase().includes("diff") ||
    question.toLowerCase().includes("similar") ||
    question.toLowerCase().includes("common") ||
    question.toLowerCase().includes("analyze") ||
    question.toLowerCase().includes("summary");

  const embeddings = getEmbeddings(providerName);

  const vectorStore = await FaissStore.load(storePath, embeddings);

  const topK = topKOverride ?? (isAnalysisQuery ? 20 : 8);

  // NOTE: @langchain/community's FaissStore does not support native
  // metadata filtering in similaritySearch(). To restrict results to
  // specific document(s), we over-fetch a larger candidate pool and then
  // filter by doc.metadata.pdfId in application code before trimming back
  // down to the normal topK. When no filter is selected ("All Documents"),
  // the over-fetch pool is smaller since nothing needs to be discarded by
  // document.
  const overFetchK = hasDocFilter
    ? Math.max(topK * 15, 150)
    : Math.max(topK * 4, 40);

  // similaritySearchWithScore returns [Document, score][] where `score` is
  // the raw FAISS L2 distance (this store uses the default IndexFlatL2
  // index) — LOWER = MORE similar. It is NOT a 0–1 cosine similarity or
  // confidence value, so it must never be compared against a "> 0.7"-style
  // threshold. Results come back pre-sorted ascending by distance.
  const scoredCandidates = await vectorStore.similaritySearchWithScore(
    question,
    overFetchK,
  );

  // Log real scores so a relevance threshold can be tuned from actual data
  // instead of guessed. This is intentionally always-on (not a debug flag)
  // since there's no way to pick a good RAG_MAX_L2_DISTANCE value below
  // without first seeing what real distances look like for this corpus and
  // embedding model (nomic-embed-text).
  console.log(
    `📊 Top candidate L2 distances for "${question}" (lower = more relevant):`,
    scoredCandidates.slice(0, 10).map(([doc, score]) => ({
      file: doc.metadata.fileName,
      page: doc.metadata.pageNumber,
      distance: Number(score.toFixed(4)),
    })),
  );

  let candidates = scoredCandidates;

  if (hasDocFilter) {
    candidates = candidates.filter(([doc]) =>
      selectedDocIds.includes(doc.metadata.pdfId),
    );
  }

  // Optional relevance floor. OFF by default — we deliberately do not
  // invent a "confident" cutoff here. Once you've reviewed the logged
  // distances above for your real corpus, set RAG_MAX_L2_DISTANCE (an
  // env var, no code change needed) to start dropping candidates whose
  // distance exceeds it, e.g. RAG_MAX_L2_DISTANCE=1.8.
  const maxDistance = process.env.RAG_MAX_L2_DISTANCE
    ? parseFloat(process.env.RAG_MAX_L2_DISTANCE)
    : null;

  if (maxDistance !== null && !Number.isNaN(maxDistance)) {
    candidates = candidates.filter(([, score]) => score <= maxDistance);
  }

  // Relative relevance floor. A retrieved candidate must NOT automatically
  // become context/a citation just because topK slots exist — otherwise a
  // simple question against a small document (fewer genuinely relevant
  // chunks than topK) gets padded out with whatever the next-nearest, but
  // meaningfully worse, candidates happen to be, even from unrelated
  // documents. Anchoring the margin to THIS query's own best match (rather
  // than a fixed absolute distance) keeps it self-calibrating per query and
  // per embedding provider — nothing here is tuned to a specific document,
  // question, or embedding model, so it needs no retuning across
  // Ollama/Gemini. Analysis-style questions get a looser margin since they
  // legitimately need broader multi-document/multi-page coverage; ordinary
  // factual questions get a tight margin so one clearly-best page isn't
  // diluted by a padded-out topK.
  const RELEVANCE_MARGIN = isAnalysisQuery ? 0.5 : 0.15;

  if (candidates.length > 0) {
    const bestDistance = candidates[0][1];
    const relevanceCutoff = bestDistance * (1 + RELEVANCE_MARGIN);

    candidates = candidates.filter(([, score]) => score <= relevanceCutoff);
  }

  // Candidates are still ordered nearest-first here — select the final
  // top-K by relevance BEFORE any display reordering below, so relevance
  // (not filename/page order) is what decides which chunks make the cut.
  let selected = candidates.slice(0, topK);

  if (selected.length === 0) {
    console.log(
      hasDocFilter
        ? "No chunks matched the selected document(s) (or none passed the relevance floor)."
        : "No sufficiently relevant chunks found for this question.",
    );

    return { context: null, sourcePDFs: [], sources: [], hasDocFilter };
  }

  // Reduce redundant/near-duplicate chunks. With chunkOverlap: 200 on
  // 1000-char chunks, adjacent chunks legitimately repeat content, and
  // repeats cluster on the same page. Capping chunks-per-page keeps one
  // dense page from crowding out everything else, without needing an
  // embedding-similarity dedup pass.
  const MAX_CHUNKS_PER_PAGE = 3;
  const perPageCount = new Map();
  const deduped = [];

  for (const candidate of selected) {
    const [doc] = candidate;
    const pageKey = `${doc.metadata.fileName}::${doc.metadata.pageNumber}`;
    const count = perPageCount.get(pageKey) || 0;

    if (count >= MAX_CHUNKS_PER_PAGE) continue;

    perPageCount.set(pageKey, count + 1);
    deduped.push(candidate);
  }

  selected = deduped;

  // Order the final context naturally (fileName, then pageNumber, then
  // chunkIndex) so multi-page answers read in a coherent order for the
  // LLM. This happens strictly AFTER relevance-based selection above, so
  // it only changes presentation order, never which chunks were chosen.
  const ordered = [...selected].sort(([a], [b]) => {
    if (a.metadata.fileName !== b.metadata.fileName) {
      return a.metadata.fileName.localeCompare(b.metadata.fileName);
    }

    const pageA = a.metadata.pageNumber ?? -1;
    const pageB = b.metadata.pageNumber ?? -1;

    if (pageA !== pageB) return pageA - pageB;

    return (a.metadata.chunkIndex ?? 0) - (b.metadata.chunkIndex ?? 0);
  });

  const relevantDocs = ordered.map(([doc]) => doc);

  console.log(
    `Found ${relevantDocs.length} relevant chunks (after filtering + relevance + dedup)`,
  );

  const context = relevantDocs
    .map((doc, index) => {
      const pageLabel =
        doc.metadata.pageNumber != null
          ? ` (Page ${doc.metadata.pageNumber})`
          : "";

      return `

Document: ${doc.metadata.fileName}${pageLabel}

Chunk ${index + 1}:
${doc.pageContent}
`;
    })
    .join("\n\n----------------\n\n");

  const sourcePDFs = [
    ...new Set(relevantDocs.map((doc) => doc.metadata.fileName)),
  ];

  // Structured citations — built ONLY from the chunks that actually made
  // it into `context` above, never from anything the LLM itself claims.
  // Deduplicated by documentId + pageNumber, per spec.
  const sources = [];
  const seenSourceKeys = new Set();

  for (const doc of relevantDocs) {
    const sourceKey = `${doc.metadata.pdfId}::${doc.metadata.pageNumber}`;

    if (seenSourceKeys.has(sourceKey)) continue;
    seenSourceKeys.add(sourceKey);

    sources.push({
      fileName: doc.metadata.fileName,
      pageNumber: doc.metadata.pageNumber ?? null,
      documentId: doc.metadata.pdfId,
      chunkIndex: doc.metadata.chunkIndex,
    });
  }

  // One entry per numbered chunk that actually made it into `context`
  // (chunkNumber matches the "Chunk N" label used above), for callers that
  // want to narrow sources down to only the chunks the LLM's answer itself
  // references — see narrowSourcesByAnswer below. Purely additive; existing
  // callers that only destructure {context, sourcePDFs, sources, hasDocFilter}
  // are unaffected.
  const chunkMap = relevantDocs.map((doc, index) => ({
    chunkNumber: index + 1,
    fileName: doc.metadata.fileName,
    pageNumber: doc.metadata.pageNumber ?? null,
    documentId: doc.metadata.pdfId,
    chunkIndex: doc.metadata.chunkIndex,
  }));

  return { context, sourcePDFs, sources, hasDocFilter, chunkMap };
};

// A retrieved-and-relevance-passing candidate can still end up in `context`
// without the LLM actually relying on it to answer (it may have been
// included only for the model's own disambiguation). To guarantee sources
// reflect actual use — not just retrieval — buildGroundedPrompt requires
// the model to end every answer with a mandatory, machine-parseable marker
// line naming exactly which chunk numbers it relied on. An earlier version
// of this only asked the model to OPTIONALLY mention a chunk number in
// prose ("see Chunk 2") — that turned out unreliable in practice (the same
// question, asked twice, answered with and without a chunk mention), so
// the marker is now a required, fixed-format last line instead of a
// narrative aside.
// Lenient on purpose: small local models don't always reproduce the exact
// literal string (observed in testing: "CHUNKSUSED:" with the underscore
// dropped). Tolerates an optional underscore/space between the two words
// and optional markdown bold markers around the label — but keeps the
// colon mandatory, so an ordinary English sentence that happens to start
// with "chunks used" is never mistaken for the marker. A miss here means
// the marker leaks into the visible answer AND narrowing silently falls
// back to the unfiltered set, so it's worth recognizing more variants.
const CHUNKS_USED_MARKER_RE = /^\**CHUNKS[_\s]*USED\**\s*:\s*(.*)$/i;

// The "used chunk numbers" value has three distinct meanings, and they must
// stay distinct (conflating the first two once showed every retrieved page
// as a citation on a "the documents don't contain that" answer):
//   empty Set     → model explicitly wrote "CHUNKS_USED: none" → no citations
//   non-empty Set → model named chunk numbers → narrow to those
//   null          → unknown (marker missing or unreadable) → fall back to
//                   the full relevance-filtered set, as before
//
// Parses a single line as the marker. Returns null if the line isn't the
// marker at all (so the caller treats it as ordinary answer text);
// otherwise { usedChunkNumbers } with one of the three values above.
const parseChunksUsedLine = (line) => {
  const match = line.trim().match(CHUNKS_USED_MARKER_RE);

  if (!match) return null;

  // Strip bold markers left in the value when the model bolds the label
  // with the colon inside it ("**CHUNKS_USED:** none").
  const value = match[1].replace(/^\*+|\*+$/g, "").trim();

  if (/^none$/i.test(value)) return { usedChunkNumbers: new Set() };

  const numbers = new Set(
    value
      .split(",")
      .map((s) => parseInt(s.trim(), 10))
      .filter((n) => Number.isInteger(n)),
  );

  // Empty or garbled value (e.g. "CHUNKS_USED:" or "Chunk 1, Chunk 3"):
  // recognised as the marker (so it's still hidden), but meaning unknown.
  return { usedChunkNumbers: numbers.size > 0 ? numbers : null };
};

// Strips the trailing CHUNKS_USED marker line out of a complete (non
// -streamed) answer and returns the chunk numbers it named. Tolerates
// trailing blank lines after the marker. If the model didn't include a
// marker at all, returns the answer unchanged with usedChunkNumbers = null
// (unknown) — narrowSources then falls back to the full relevance-filtered
// set, so a non-compliant response never behaves worse than before.
const extractChunksUsedMarker = (rawAnswer) => {
  const lines = rawAnswer.split("\n");

  for (let i = lines.length - 1; i >= 0; i--) {
    const trimmedLine = lines[i].trim();

    if (trimmedLine === "") continue;

    const parsed = parseChunksUsedLine(trimmedLine);

    if (parsed) {
      return {
        cleanedAnswer: lines.slice(0, i).join("\n").trim(),
        usedChunkNumbers: parsed.usedChunkNumbers,
      };
    }

    break;
  }

  return { cleanedAnswer: rawAnswer.trim(), usedChunkNumbers: null };
};

// Builds the final sources/sourcePDFs from the chunk numbers the model
// actually claimed to use:
//   - explicit "none" (empty Set) → no citations at all
//   - unknown (null: no marker, or an empty/garbled value) → full
//     relevance-filtered set (fallback)
//   - named numbers → only those chunks; if none of them match a real
//     chunk, fall back to the full set
const narrowSources = (usedChunkNumbers, chunkMap, fallbackSourcePDFs, fallbackSources) => {
  if (!usedChunkNumbers) {
    return { sourcePDFs: fallbackSourcePDFs, sources: fallbackSources };
  }

  if (usedChunkNumbers.size === 0) {
    return { sourcePDFs: [], sources: [] };
  }

  const usedChunks = chunkMap.filter((c) => usedChunkNumbers.has(c.chunkNumber));

  if (usedChunks.length === 0) {
    return { sourcePDFs: fallbackSourcePDFs, sources: fallbackSources };
  }

  const sources = [];
  const seenSourceKeys = new Set();

  for (const c of usedChunks) {
    const sourceKey = `${c.documentId}::${c.pageNumber}`;

    if (seenSourceKeys.has(sourceKey)) continue;
    seenSourceKeys.add(sourceKey);

    sources.push({
      fileName: c.fileName,
      pageNumber: c.pageNumber,
      documentId: c.documentId,
      chunkIndex: c.chunkIndex,
    });
  }

  const sourcePDFs = [...new Set(sources.map((s) => s.fileName))];

  return { sourcePDFs, sources };
};

// Extracted verbatim from the inline template literals that used to live in
// queryVectorStore, so the streaming path (streamAnswer, below) can build the
// exact same prompts without duplicating/drifting from the non-streaming
// answer's wording, tone, or formatting rules.
const buildAIOnlyPrompt = (question) => `

You are a professional AI assistant.

Formatting Rules:

* Use markdown.
* Use headings when useful.
* Use bullet points.
* Use numbered lists.
* Use code blocks for code.
* Be clear and professional.

Question:
${question}
`;

const buildGroundedPrompt = (context, question) => `

You are a professional AI assistant with access to uploaded documents.

Rules:

1. Answer strictly and only from the information given in the DOCUMENT CONTEXT below.

2. If the specific answer is not present in the DOCUMENT CONTEXT, clearly say the documents don't contain that information. Do not guess, speculate, or fall back to your own outside knowledge.

3. If the user asks to compare documents, analyze ALL provided documents.

4. If the user asks for similarities, differences, summaries, strengths, weaknesses, or common points, perform a detailed analysis using only the given context.

5. Always use markdown formatting:

   * # Headings
   * ## Subheadings
   * Bullet points
   * Numbered lists
   * Tables when useful
   * Code blocks for code

6. Mention document names when comparing files.

7. Do not mention chunk numbers anywhere in your main answer text. Instead, after your complete answer, add one final new line, by itself, with nothing else on it, in exactly this format:
CHUNKS_USED: <comma-separated chunk numbers you actually relied on to answer, for example 1,3>
If you did not rely on any specific chunk to answer, write instead:
CHUNKS_USED: none
This final line is required in every response, even short ones.

DOCUMENT CONTEXT:

${context}

QUESTION:

${question}
`;

/**

* Query vector store
  */
export const queryVectorStore = async (userId, question, selectedDocIds = []) => {
  try {
    console.log(`🔍 queryVectorStore: userId=${userId}`);

    const { context, sourcePDFs, sources, hasDocFilter, chunkMap } =
      await getRelevantContext(userId, question, selectedDocIds);

    // NO DOCUMENTS UPLOADED
    if (
      context === null &&
      !hasVectorStore(getUserVectorStorePath(userId, getActiveEmbeddingProviderName()))
    ) {
      console.log("No vector store found. Using AI only.");

      const { text: answer, provider } = await generateText(buildAIOnlyPrompt(question));

      if (provider !== "ollama") console.log(`ℹ️ Answered via ${provider} fallback`);

      return {
        answer: answer.trim(),
        sourcePDFs: [],
        sources: [],
      };
    }

    if (context === null) {
      return {
        answer: hasDocFilter
          ? "I couldn't find relevant content in the document(s) you selected for this question. Try switching to **All Documents**, rephrasing your question, or selecting a different document."
          : "I couldn't find relevant content in your documents for this question. Try rephrasing it, or ask a general question instead.",
        sourcePDFs: [],
        sources: [],
      };
    }

    const { text: rawAnswer, provider } = await generateText(
      buildGroundedPrompt(context, question),
    );

    console.log(
      `✅ Answer generated successfully${provider !== "ollama" ? ` (via ${provider} fallback)` : ""}`,
    );

    const { cleanedAnswer, usedChunkNumbers } = extractChunksUsedMarker(rawAnswer);
    const narrowed = narrowSources(usedChunkNumbers, chunkMap, sourcePDFs, sources);

    return {
      answer: cleanedAnswer,
      sourcePDFs: narrowed.sourcePDFs,
      sources: narrowed.sources,
    };
  } catch (error) {
    console.error("❌ queryVectorStore error:", error.message);
    throw error;
  }
};

// The model's mandatory trailing "CHUNKS_USED: ..." marker (see
// buildGroundedPrompt) must never reach the visible stream. Since tokens
// don't arrive on line boundaries, buffer only up to the last completed
// line: a line is safe to yield the moment its own newline arrives
// (nothing before the true final line can be the marker, since the prompt
// requires it to be the very last line), while anything still pending when
// the stream ends is the candidate marker line itself.
//
// Yields { type: "chunk", text } for visible text, then exactly one final
// { type: "marker", usedChunkNumbers } (null = unknown; see
// parseChunksUsedLine for the three meanings).
async function* splitStreamedChunksUsedMarker(textStream) {
  let pending = "";
  let usedChunkNumbers = null;
  let markerFound = false;

  for await (const text of textStream) {
    pending += text;

    let newlineIndex;
    while ((newlineIndex = pending.indexOf("\n")) !== -1) {
      const line = pending.slice(0, newlineIndex + 1);
      pending = pending.slice(newlineIndex + 1);

      if (!markerFound) {
        const parsed = parseChunksUsedLine(line.trim());

        if (parsed) {
          usedChunkNumbers = parsed.usedChunkNumbers;
          markerFound = true;
          continue; // swallow the marker line — never yielded
        }
      }

      yield { type: "chunk", text: line };
    }
  }

  // Whatever's left has no trailing newline — normally the marker itself
  // (the model's last line, with the stream ending right after it).
  if (pending) {
    if (!markerFound) {
      const parsed = parseChunksUsedLine(pending.trim());

      if (parsed) {
        usedChunkNumbers = parsed.usedChunkNumbers;
        markerFound = true;
      }
    }

    if (!markerFound) {
      yield { type: "chunk", text: pending };
    }
  }

  yield { type: "marker", usedChunkNumbers };
}

// Exposed only so tests can exercise citation narrowing offline, without an
// LLM. Not part of the module's public API.
export const __testing = {
  extractChunksUsedMarker,
  splitStreamedChunksUsedMarker,
  narrowSources,
};

/**
 * Streaming counterpart to queryVectorStore, used by the SSE chat endpoint.
 * Same retrieval, same prompts, same grounding rules — the only difference
 * is that the LLM's response is yielded token-by-token as it's generated
 * instead of being awaited in full. An async generator so the controller
 * can `for await` it and write each piece straight to the response.
 *
 * Yields:
 *   { type: "chunk", text }                      — zero or more
 *   { type: "done", sourcePDFs, sources }         — exactly one, always last
 *
 * Throws on error (retrieval failure, Ollama failure, etc.) — the caller is
 * responsible for turning that into an SSE "error" event and for never
 * persisting a Chat row when a throw happens mid-stream.
 */
export async function* streamAnswer(userId, question, selectedDocIds = []) {
  console.log(`🔍 streamAnswer: userId=${userId}`);

  const { context, sourcePDFs, sources, hasDocFilter, chunkMap } =
    await getRelevantContext(userId, question, selectedDocIds);

  // NO DOCUMENTS UPLOADED — AI-only, but still streamed for a consistent
  // progressive-rendering experience regardless of which branch is taken.
  if (
    context === null &&
    !hasVectorStore(getUserVectorStorePath(userId, getActiveEmbeddingProviderName()))
  ) {
    console.log("No vector store found. Using AI only (streamed).");

    for await (const text of streamText(buildAIOnlyPrompt(question))) {
      yield { type: "chunk", text };
    }

    yield { type: "done", sourcePDFs: [], sources: [] };
    return;
  }

  // No relevant chunks found. This message is a fixed string, not
  // LLM-generated, so there's nothing to actually stream — it's sent as a
  // single chunk purely so the frontend can use one uniform code path.
  if (context === null) {
    const message = hasDocFilter
      ? "I couldn't find relevant content in the document(s) you selected for this question. Try switching to **All Documents**, rephrasing your question, or selecting a different document."
      : "I couldn't find relevant content in your documents for this question. Try rephrasing it, or ask a general question instead.";

    yield { type: "chunk", text: message };
    yield { type: "done", sourcePDFs: [], sources: [] };
    return;
  }

  let usedChunkNumbers = null;

  for await (const event of splitStreamedChunksUsedMarker(
    streamText(buildGroundedPrompt(context, question)),
  )) {
    if (event.type === "chunk") {
      yield event;
    } else {
      usedChunkNumbers = event.usedChunkNumbers;
    }
  }

  console.log("✅ Streamed answer completed successfully");

  const narrowed = narrowSources(usedChunkNumbers, chunkMap, sourcePDFs, sources);

  yield { type: "done", sourcePDFs: narrowed.sourcePDFs, sources: narrowed.sources };
}

// Takes a fully-built FAISS store (in memory), saves it to a throwaway temp
// location, verifies it looks structurally sound, and only THEN swaps it
// into `storePath` — one atomic rename() per known file. The existing store
// at `storePath` (if any) is never touched until the swap, so a
// crash/restart/kill at any point before that leaves it fully intact and
// queryable; the only leftover is a harmless temp directory.
//
// The temp dir is created INSIDE storePath itself, which is what makes this
// work identically for both store layouts: for the flat legacy Ollama path
// (storePath IS the shared user_<id>/ directory, which may also hold a
// nested "gemini/" subdirectory as a sibling) the temp dir is just another
// sibling of "gemini/" and never touches it; for the nested Gemini path
// (storePath is its own dedicated user_<id>/gemini/ directory) the temp dir
// is simply nested one level deeper, with nothing else around it.
const saveVectorStoreAtomically = async (
  newStore,
  storePath,
  providerName,
  metadataExtra = {},
) => {
  fs.mkdirSync(storePath, { recursive: true });

  const tmpDir = path.join(
    storePath,
    `.rebuild-tmp-${Date.now()}-${Math.random().toString(36).slice(2)}`,
  );
  fs.mkdirSync(tmpDir, { recursive: true });

  try {
    await newStore.save(tmpDir);
    writeStoreMetadata(tmpDir, providerName, metadataExtra);

    // Verify before touching anything live.
    try {
      verifyStoreFiles(tmpDir);
    } catch (err) {
      throw new Error(`Rebuilt store failed verification: ${err.message}`);
    }

    // Verified — swap. Each rename() is a single atomic syscall on the same
    // filesystem, so storePath only ever shows either the fully-old or
    // fully-new version of each file, never a partially-written one.
    for (const filename of [
      FAISS_INDEX_FILENAME,
      FAISS_DOCSTORE_FILENAME,
      METADATA_FILENAME,
    ]) {
      fs.renameSync(path.join(tmpDir, filename), path.join(storePath, filename));
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
};

// MongoDB filter for a user's documents whose chunk embeddings are saved
// (and committed) under the given provider/model.
const readyDocumentsFilter = (userId, providerName) => ({
  userId,
  "embedding.status": "ready",
  "embedding.provider": providerName,
  "embedding.model": getEmbeddingModelName(providerName),
});

/**
 * How many of a user's documents have text but NO saved embeddings for the
 * given provider/model — i.e. documents that are not searchable until
 * they're embedded (by the migration script, or a re-upload). Documents
 * with no stored text at all aren't counted: they can't be embedded
 * without the original file, and recovery already warns about them.
 */
export const countDocumentsWithoutStoredEmbeddings = (
  userId,
  providerName = getActiveEmbeddingProviderName(),
) =>
  PDF.countDocuments({
    userId,
    extractedText: { $exists: true, $ne: "" },
    $nor: [
      {
        "embedding.status": "ready",
        "embedding.provider": providerName,
        "embedding.model": getEmbeddingModelName(providerName),
      },
    ],
  });

// Total committed chunks MongoDB holds for a user under one signature —
// what an index built from stored embeddings should contain.
const countStoredReadyChunks = async (userId, providerName) => {
  const pdfs = await PDF.find(readyDocumentsFilter(userId, providerName))
    .select("embedding.chunkCount")
    .lean();

  return pdfs.reduce((sum, pdf) => sum + (pdf.embedding?.chunkCount || 0), 0);
};

/**
 * Builds a user's complete FAISS index for one provider purely from chunk
 * vectors saved in MongoDB. Makes NO embedding API calls — the FaissStore
 * is given a NoEmbeddingCallsAllowed stand-in, so any accidental attempt
 * throws instead of spending quota.
 *
 * Only documents committed as "ready" for the active provider/model are
 * used. A document whose saved rows don't match its own record (wrong row
 * count, or vectors whose dimensions differ from the rest) is skipped and
 * reported — never partially added.
 *
 * Caller must hold the user's index lock.
 */
const buildFaissFromStoredChunksUnlocked = async (userId, providerName) => {
  const model = getEmbeddingModelName(providerName);
  const storePath = getUserVectorStorePath(userId, providerName);

  const readyPdfs = await PDF.find(readyDocumentsFilter(userId, providerName))
    .select("_id originalName embedding")
    .sort({ uploadedAt: 1 })
    .lean();

  const vectors = [];
  const docs = [];
  const ids = [];
  const skipped = [];
  let dimensions = null;

  for (const pdf of readyPdfs) {
    // Only the committed attempt's rows; rows from any other attempt are
    // uncommitted leftovers and must never be indexed.
    const rows = await Chunk.find({
      pdfId: pdf._id,
      embeddingProvider: providerName,
      embeddingModel: model,
      attemptId: pdf.embedding.attemptId ?? { $exists: false },
    })
      .sort({ chunkIndex: 1 })
      .lean();

    const expectedDims = pdf.embedding.dimensions;
    let problem = null;
    let decoded = [];

    if (rows.length === 0 || rows.length !== pdf.embedding.chunkCount) {
      problem = `expected ${pdf.embedding.chunkCount} saved chunk(s), found ${rows.length}`;
    } else if (dimensions !== null && expectedDims !== dimensions) {
      problem = `${expectedDims}-dimension vectors, but this index uses ${dimensions}`;
    } else {
      try {
        decoded = rows.map((row) => decodeVector(row.vector));
      } catch (error) {
        problem = error.message;
      }

      if (
        !problem &&
        decoded.some(
          (vector, i) =>
            vector.length !== expectedDims ||
            rows[i].embeddingDimensions !== expectedDims,
        )
      ) {
        problem = "saved vectors don't match the recorded dimensions";
      }
    }

    if (problem) {
      skipped.push({ pdfId: pdf._id.toString(), fileName: pdf.originalName, problem });
      console.warn(
        `[VectorStore] Skipping "${pdf.originalName}" (${pdf._id}) when building index: ${problem}. Re-embed it to make it searchable.`,
      );
      continue;
    }

    dimensions ??= expectedDims;

    rows.forEach((row, i) => {
      vectors.push(decoded[i]);
      docs.push(toFaissDocument(row));
      ids.push(row._id.toString());
    });
  }

  if (vectors.length === 0) {
    // Nothing to index — this IS the correct final state, so clearing the
    // store directly (rather than through the atomic swap) is intentional:
    // there is no "new store" to protect against losing.
    removeVectorStore(storePath, providerName);

    return { success: true, chunks: 0, documents: 0, skipped };
  }

  const store = new FaissStore(new NoEmbeddingCallsAllowed(), {});
  await store.addVectors(vectors, docs, { ids });

  await saveVectorStoreAtomically(store, storePath, providerName, {
    source: STORE_SOURCE_STORED_EMBEDDINGS,
    embeddingDimensions: dimensions,
    chunkCount: vectors.length,
  });

  console.log(
    `[VectorStore] Built ${providerName} index for user ${userId} from saved embeddings: ${vectors.length} chunk(s), ${readyPdfs.length - skipped.length} document(s), 0 embedding API calls`,
  );

  return {
    success: true,
    chunks: vectors.length,
    documents: readyPdfs.length - skipped.length,
    skipped,
  };
};

/**
 * Rebuild entry point used by re-index, startup recovery, and as the
 * fallback when a delete/upload couldn't edit the index in place.
 *
 * Safety guard for LEGACY indexes (built before embeddings were saved —
 * e.g. an existing local Ollama index): if one exists, loads fine, and the
 * user still has documents with no saved embeddings, it is KEPT rather
 * than replaced — replacing it now would silently drop those documents
 * from search until they're migrated. It's replaced only once nothing
 * would be lost, or if it's missing/corrupted/mismatched.
 *
 * Caller must hold the user's index lock.
 */
const rebuildFromStoredChunksUnlocked = async (userId, providerName) => {
  const storePath = getUserVectorStorePath(userId, providerName);
  const pendingDocuments = await countDocumentsWithoutStoredEmbeddings(
    userId,
    providerName,
  );

  if (hasVectorStore(storePath) && pendingDocuments > 0) {
    const meta = readStoreMetadata(storePath);
    const isLegacy = meta?.source !== STORE_SOURCE_STORED_EMBEDDINGS;

    if (isLegacy && (await diagnoseVectorStore(storePath, providerName, userId)) === null) {
      console.warn(
        `[VectorStore] Keeping existing (pre-migration) ${providerName} index for user ${userId}: ${pendingDocuments} document(s) have no saved embeddings yet, and rebuilding now would drop them from search. Run the embedding migration first.`,
      );

      return {
        success: true,
        chunks: 0,
        documents: 0,
        skipped: [],
        pendingDocuments,
        keptLegacyIndex: true,
      };
    }
  }

  const result = await buildFaissFromStoredChunksUnlocked(userId, providerName);

  return { ...result, pendingDocuments, keptLegacyIndex: false };
};

/**
 * Remove a deleted document's chunks from the user's FAISS index in place,
 * by matching each stored chunk's pdfId metadata. No embedding calls, and
 * it works on legacy (pre-migration) indexes too, so deleting one document
 * never drops other, not-yet-migrated documents from search.
 *
 * Call this AFTER the PDF and its Chunk rows are deleted from MongoDB: if
 * editing the index fails, it falls back to a rebuild from saved
 * embeddings, which then naturally excludes the deleted document.
 */
export const removePDFFromVectorStore = async (userId, deletedPdfId) => {
  const providerName = getActiveEmbeddingProviderName();
  const storePath = getUserVectorStorePath(userId, providerName);
  const targetId = deletedPdfId.toString();

  // Never creates an index for a user/provider that doesn't have one, and
  // never touches another provider's store.
  if (!hasVectorStore(storePath)) {
    console.log(`No ${providerName} vector store found.`);
    return;
  }

  try {
    await withUserIndexLock(userId, async () => {
      const meta = assertStoreProviderMatches(storePath, providerName);
      const store = await FaissStore.load(storePath, new NoEmbeddingCallsAllowed());

      const idsToDelete = [];
      for (const [id, doc] of store.getDocstore()._docs) {
        if (doc?.metadata?.pdfId === targetId) idsToDelete.push(id);
      }

      if (idsToDelete.length === 0) return;

      if (idsToDelete.length === store.index.ntotal()) {
        removeVectorStore(storePath, providerName);
        console.log(`Removed last document. ${providerName} vector store removed.`);
        return;
      }

      await store.delete({ ids: idsToDelete });

      await saveVectorStoreAtomically(store, storePath, providerName, {
        source: meta?.source,
        embeddingDimensions: store.index.getDimension(),
        chunkCount: store.index.ntotal(),
      });

      console.log(
        `Removed ${idsToDelete.length} chunk(s) of document ${targetId} from the ${providerName} index.`,
      );
    });
  } catch (error) {
    console.error(
      `removePDFFromVectorStore error: ${safeErrorMessage(error)}. Rebuilding from saved embeddings...`,
    );

    await reindexActiveProvider(userId).catch((rebuildError) =>
      console.error(
        `[VectorStore] Rebuild after delete failed for user ${userId}: ${safeErrorMessage(rebuildError)}`,
      ),
    );
  }
};

/**
 * Rebuilds the ACTIVE embedding provider's FAISS index for a user from the
 * chunk embeddings saved in MongoDB. Makes no embedding API calls, so it's
 * safe to run on every restart (startup recovery), on demand
 * (POST /api/pdf/reindex), and as a fallback after an index edit fails.
 *
 * Documents without saved embeddings for the active provider/model are
 * NOT embedded here — they're reported via `pendingDocuments` and need the
 * one-time migration (scripts/migrateEmbeddings.js).
 *
 * Concurrent calls for the same user share one rebuild.
 */
export const reindexActiveProvider = (userId) => {
  const key = userId.toString();

  if (inFlightRebuilds.has(key)) return inFlightRebuilds.get(key);

  const providerName = getActiveEmbeddingProviderName();
  const rebuild = withUserIndexLock(key, () =>
    rebuildFromStoredChunksUnlocked(key, providerName),
  ).finally(() => inFlightRebuilds.delete(key));

  inFlightRebuilds.set(key, rebuild);
  return rebuild;
};

// Error messages from embedding SDKs/drivers are logged (and saved as a
// document's embedding.lastError), so scrub anything secret-shaped out of
// them first and cap the length (some SDK errors embed full response
// bodies).
export const safeErrorMessage = (error) => {
  let message = String(error?.message || error || "Unknown error");

  for (const secret of [
    process.env.GEMINI_API_KEY,
    process.env.GROQ_API_KEY,
    process.env.JWT_SECRET,
    process.env.MONGO_URI,
    process.env.MONGODB_URI,
  ]) {
    if (secret) message = message.split(secret).join("[redacted]");
  }

  return message
    .replace(/([?&](?:key|api_key|token|access_token)=)[^&\s]+/gi, "$1[redacted]")
    .replace(/Bearer\s+[\w.-]+/gi, "Bearer [redacted]")
    .slice(0, 300);
};

// Returns null if the active provider's store at `storePath` exists, is
// loadable, and (for indexes built from saved embeddings) holds exactly as
// many chunks as MongoDB says it should; otherwise a short human-readable
// reason it needs rebuilding. Reads files and MongoDB only — never embeds.
const diagnoseVectorStore = async (storePath, providerName, userId) => {
  if (!hasVectorStore(storePath)) return "missing";

  let meta;
  try {
    meta = assertStoreProviderMatches(storePath, providerName);
  } catch {
    return "built with a different embedding provider or model";
  }

  let vectorCount;
  try {
    verifyStoreFiles(storePath);

    const store = await FaissStore.load(storePath, new NoEmbeddingCallsAllowed());
    vectorCount = store.index.ntotal();
    const mappingCount = Object.keys(store.getMapping()).length;

    if (vectorCount === 0 || vectorCount !== mappingCount) {
      return "corrupted (index/docstore size mismatch)";
    }
  } catch {
    return "corrupted (could not be loaded)";
  }

  // Legacy indexes can't be compared against MongoDB (they may hold
  // documents that have no saved embeddings yet), so only indexes built
  // from saved embeddings get the count check.
  if (meta?.source === STORE_SOURCE_STORED_EMBEDDINGS) {
    const expected = await countStoredReadyChunks(userId, providerName);

    if (expected !== vectorCount) {
      return `out of date (index has ${vectorCount} chunk(s), MongoDB has ${expected})`;
    }
  }

  return null;
};

/**
 * Startup self-healing for hosts with an ephemeral filesystem (Render Free
 * wipes vectorstore/ on every restart, spin-down, and redeploy). For every
 * user with documents, check the ACTIVE provider's FAISS index and, only
 * if it's missing/invalid/out of date, rebuild it from the chunk
 * embeddings saved in MongoDB.
 *
 * Makes NO embedding API calls (and so needs no GEMINI_API_KEY): documents
 * without saved embeddings are only reported, never embedded here — that
 * is what the one-time migration script is for. Other providers' stores
 * are never inspected or modified, and users are processed one at a time
 * to keep memory low.
 *
 * Never throws: intended to be fired (not awaited) after the server starts
 * listening, so a slow or failing rebuild never keeps the API offline.
 */
export const recoverVectorStoresOnStartup = async () => {
  const providerName = getActiveEmbeddingProviderName();
  const model = getEmbeddingModelName(providerName);

  let userIds;
  let usersWithoutText;
  try {
    const allUserIds = (await PDF.distinct("userId")).map(String);
    userIds = (
      await PDF.distinct("userId", { extractedText: { $exists: true, $ne: "" } })
    ).map(String);
    usersWithoutText = allUserIds.filter((id) => !userIds.includes(id));
  } catch (error) {
    console.error(
      `[VectorStore] Startup recovery skipped: could not read documents from MongoDB: ${safeErrorMessage(error)}`,
    );
    return;
  }

  for (const userId of usersWithoutText) {
    console.warn(
      `[VectorStore] User ${userId} has documents in MongoDB but none with stored text — cannot rebuild their index. Those documents must be re-uploaded.`,
    );
  }

  console.log(
    `[VectorStore] Startup check: ${userIds.length} user(s) with documents, provider=${providerName}, model=${model} (rebuilds use saved embeddings only)`,
  );

  let healthy = 0;
  let rebuilt = 0;
  let failed = 0;
  let pendingTotal = 0;

  for (const userId of userIds) {
    try {
      const storePath = getUserVectorStorePath(userId, providerName);
      const problem = await diagnoseVectorStore(storePath, providerName, userId);

      if (!problem) {
        const pending = await countDocumentsWithoutStoredEmbeddings(userId, providerName);
        pendingTotal += pending;
        healthy += 1;

        if (pending > 0) {
          console.warn(
            `[VectorStore] User ${userId}: index healthy, but ${pending} document(s) have no saved embeddings yet.`,
          );
        }
        continue;
      }

      console.log(
        `[VectorStore] FAISS index ${problem} for user ${userId}. Rebuilding from saved embeddings...`,
      );

      const result = await reindexActiveProvider(userId);
      pendingTotal += result.pendingDocuments || 0;
      rebuilt += 1;

      if (result.pendingDocuments > 0) {
        console.warn(
          `[VectorStore] User ${userId}: ${result.pendingDocuments} document(s) have no saved embeddings and are not searchable until migrated.`,
        );
      }
    } catch (error) {
      failed += 1;
      console.error(
        `[VectorStore] Rebuild failed for user ${userId}: ${safeErrorMessage(error)}`,
      );
    }
  }

  console.log(
    `[VectorStore] Startup check done: ${healthy} healthy, ${rebuilt} rebuilt from saved embeddings, ${failed} failed, 0 embedding API calls`,
  );

  if (pendingTotal > 0) {
    console.warn(
      `[VectorStore] ${pendingTotal} document(s) have no saved embeddings for ${providerName}/${model}. Run "npm run migrate:embeddings" to embed them once.`,
    );
  }
};

/**
 * Number of chunks a document will produce (no embedding calls). Used by
 * the migration script's dry run to estimate API usage before spending any
 * quota.
 */
export const countChunksForDocument = async (pdf) =>
  (
    await buildChunkDocs(getDocumentPageTexts(pdf), {
      pdfId: pdf._id.toString(),
      fileName: pdf.originalName,
      userId: pdf.userId.toString(),
    })
  ).length;

import mongoose from "mongoose";

// One retrieval chunk of an uploaded document, together with its embedding
// vector. MongoDB is the durable source of truth for these vectors: the
// on-disk FAISS index (vectorstore/) is only a cache that can be rebuilt
// from this collection at any time WITHOUT calling an embedding API — which
// matters on hosts whose filesystem is wiped on restart (Render Free).
//
// A chunk only counts once its parent PDF's `embedding.status` is "ready"
// for the same provider/model AND its `attemptId` is the attempt recorded
// on the PDF (see embedAndPersistDocument in ragService.js). Rows written
// by any other attempt — interrupted, failed, or one that lost its claim —
// are never read, and are removed by the attempt that wrote them or by
// the next attempt that commits.
const chunkSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    pdfId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "PDF",
      required: true,
    },
    // Position of this chunk within its document (0-based, running across
    // pages) — same value used as `chunkIndex` in FAISS metadata.
    chunkIndex: {
      type: Number,
      required: true,
    },
    pageNumber: {
      type: Number,
      default: null,
    },
    fileName: {
      type: String,
      required: true,
    },
    text: {
      type: String,
      required: true,
    },
    // Float32 little-endian bytes (see encodeVector/decodeVector below).
    // ~4 bytes per dimension, vs ~13 for a BSON array of doubles. FAISS
    // stores vectors as float32 internally, so nothing is lost by this.
    vector: {
      type: Buffer,
      required: true,
    },
    embeddingProvider: {
      type: String,
      required: true,
    },
    embeddingModel: {
      type: String,
      required: true,
    },
    embeddingDimensions: {
      type: Number,
      required: true,
    },
    // The embedding attempt that wrote this row. Each attempt only ever
    // deletes its own rows, so a failing attempt can never remove rows a
    // competing attempt saved.
    attemptId: {
      type: String,
      required: true,
    },
  },
  { timestamps: true },
);

// At most one row per chunk position per document per embedding signature
// per attempt, enforced by the database itself — a duplicate insert fails
// loudly. attemptId is part of the key so two attempts never collide on
// each other's rows; only the committed attempt's rows are ever used.
chunkSchema.index(
  { pdfId: 1, embeddingProvider: 1, embeddingModel: 1, attemptId: 1, chunkIndex: 1 },
  { unique: true },
);

// Rebuilds read every chunk of one user for one provider/model.
chunkSchema.index({ userId: 1, embeddingProvider: 1, embeddingModel: 1 });

/** number[] → Buffer of float32 values. */
export const encodeVector = (values) => {
  const floats = Float32Array.from(values);
  return Buffer.from(floats.buffer, floats.byteOffset, floats.byteLength);
};

/**
 * Buffer (or BSON Binary, as returned by .lean() queries) → number[].
 * Copies into a fresh, aligned ArrayBuffer first, since a Buffer's
 * byteOffset inside Node's shared pool is not guaranteed to be a multiple
 * of 4 (a Float32Array view would throw on it).
 */
export const decodeVector = (stored) => {
  const bytes =
    stored?._bsontype === "Binary" ? stored.buffer : stored;

  if (!bytes || bytes.length % 4 !== 0) {
    throw new Error("Stored embedding vector is missing or malformed.");
  }

  const aligned = new Uint8Array(bytes.length);
  aligned.set(bytes);

  return Array.from(new Float32Array(aligned.buffer));
};

const Chunk = mongoose.model("Chunk", chunkSchema);
export default Chunk;

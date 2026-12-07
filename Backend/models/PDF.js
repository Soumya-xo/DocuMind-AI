import mongoose from "mongoose";

// Records whether this document's chunk embeddings are saved in the Chunk
// collection, and under which embedding signature. `status: "ready"` is
// the commit point: only then are its Chunk rows used to build FAISS.
// Absent on documents uploaded before embeddings were persisted — those
// need a one-time migration (scripts/migrateEmbeddings.js).
const embeddingStateSchema = new mongoose.Schema(
  {
    status: {
      type: String,
      enum: ["pending", "ready", "failed"],
      required: true,
    },
    provider: { type: String },
    model: { type: String },
    dimensions: { type: Number },
    chunkCount: { type: Number },
    embeddedAt: { type: Date },
    lastError: { type: String },
    // The attempt that currently owns this document's embedding (status
    // "pending"), or that produced its saved chunks ("ready") or failed
    // ("failed"). Only that attempt may change the status.
    attemptId: { type: String },
    // When the owning attempt last showed it was alive. A "pending" claim
    // older than the stale window may be taken over (crashed worker).
    claimedAt: { type: Date },
  },
  { _id: false },
);

const pdfSchema = new mongoose.Schema(
  {
    userId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
      required: true,
    },
    fileName: {
      type: String,
      required: true,
      trim: true,
    },
    originalName: {
      type: String,
      required: true,
    },
    filePath: {
      type: String,
      required: true,
    },
    extractedText: {
      type: String,
      default: "",
    },
    // Per-page (or per-section, for non-paged formats) text, used so
    // FAISS rebuilds (on delete of a sibling document) can stay page-aware
    // without re-parsing the original file. Optional/absent on documents
    // uploaded before this field existed — those simply fall back to
    // extractedText with a null pageNumber on rebuild (see
    // removePDFFromVectorStore), so old records remain fully compatible.
    pages: {
      type: [
        {
          pageNumber: { type: Number, default: null },
          text: { type: String, default: "" },
        },
      ],
      default: undefined,
    },
    fileSize: {
      type: Number, // size in bytes
    },
    pageCount: {
      type: Number,
      default: 0,
    },
    vectorStoreId: {
      type: String, // unique key for this PDF's vector store
    },
    embedding: {
      type: embeddingStateSchema,
      default: undefined,
    },
    uploadedAt: {
      type: Date,
      default: Date.now,
    },
  },
  { timestamps: true },
);

const PDF = mongoose.model("PDF", pdfSchema);
export default PDF;

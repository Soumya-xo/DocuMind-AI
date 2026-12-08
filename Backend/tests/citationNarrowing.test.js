// Tests for narrowing citations using the model's trailing
// "CHUNKS_USED: ..." marker, for both complete and streamed answers.
//
// Fully offline: exercises the pure marker/citation helpers directly with
// hand-written model output. No LLM, no embeddings, no MongoDB.
//
// Regression guarded: a "the documents don't contain that" answer ending in
// "CHUNKS_USED: none" used to show EVERY retrieved page as a citation,
// because "none" was treated the same as a missing marker.
//
// Run: npm test   (from Backend/)
import { test } from "node:test";
import assert from "node:assert/strict";
import fs from "fs";
import os from "os";
import path from "path";

// ragService.js creates VECTORSTORE_DIR at module load — keep it off the
// real Backend/vectorstore folder.
const VECTORSTORE_DIR = fs.mkdtempSync(path.join(os.tmpdir(), "documind-cite-vs-"));
process.env.VECTORSTORE_DIR = VECTORSTORE_DIR;

const { __testing } = await import("../utils/ragService.js");
const { extractChunksUsedMarker, splitStreamedChunksUsedMarker, narrowSources } =
  __testing;

process.on("exit", () =>
  fs.rmSync(VECTORSTORE_DIR, { recursive: true, force: true }),
);

// ── Fixture: what getRelevantContext would return for 3 retrieved chunks ──

const DOC_ID = "doc-1";
const chunkMap = [
  { chunkNumber: 1, fileName: "a.pdf", pageNumber: 2, documentId: DOC_ID, chunkIndex: 4 },
  { chunkNumber: 2, fileName: "a.pdf", pageNumber: 4, documentId: DOC_ID, chunkIndex: 10 },
  { chunkNumber: 3, fileName: "a.pdf", pageNumber: 4, documentId: DOC_ID, chunkIndex: 11 },
];
const fallbackSourcePDFs = ["a.pdf"];
const fallbackSources = [
  { fileName: "a.pdf", pageNumber: 2, documentId: DOC_ID, chunkIndex: 4 },
  { fileName: "a.pdf", pageNumber: 4, documentId: DOC_ID, chunkIndex: 10 },
];

const ANSWER = "The documents don't contain information about that.";

// ── Both answer paths, run through the same assertions ────────────────────

// Non-streamed: what queryVectorStore does with the model's full reply.
const viaComplete = async (rawAnswer) => {
  const { cleanedAnswer, usedChunkNumbers } = extractChunksUsedMarker(rawAnswer);
  return {
    answer: cleanedAnswer,
    ...narrowSources(usedChunkNumbers, chunkMap, fallbackSourcePDFs, fallbackSources),
  };
};

// Streamed: what streamAnswer does, with the reply split into small token
// pieces that deliberately do NOT align with line boundaries.
const viaStream = async (rawAnswer) => {
  async function* tokens() {
    for (let i = 0; i < rawAnswer.length; i += 3) yield rawAnswer.slice(i, i + 3);
  }

  let answer = "";
  let usedChunkNumbers;
  let markerEvents = 0;
  for await (const event of splitStreamedChunksUsedMarker(tokens())) {
    if (event.type === "chunk") answer += event.text;
    else {
      markerEvents++;
      usedChunkNumbers = event.usedChunkNumbers;
    }
  }
  assert.equal(markerEvents, 1, "exactly one final marker event");

  return {
    answer: answer.trim(),
    ...narrowSources(usedChunkNumbers, chunkMap, fallbackSourcePDFs, fallbackSources),
  };
};

const paths = { complete: viaComplete, streamed: viaStream };
const pages = (sources) => sources.map((s) => s.pageNumber);

for (const [pathName, run] of Object.entries(paths)) {
  // 1. Explicit none → no citations.
  for (const marker of ["CHUNKS_USED: none", "chunks_used: NONE", "**CHUNKS_USED:** none"]) {
    test(`[${pathName}] explicit "${marker}" → no citations`, async () => {
      const result = await run(`${ANSWER}\n${marker}`);

      assert.deepEqual(result.sources, []);
      assert.deepEqual(result.sourcePDFs, []);
      assert.equal(result.answer, ANSWER, "marker line hidden from the answer");
    });
  }

  // 2. Valid chunk numbers → narrowed to exactly those pages.
  test(`[${pathName}] "CHUNKS_USED: 1,3" → only pages 2 and 4`, async () => {
    const result = await run("Answer text.\nCHUNKS_USED: 1,3");

    assert.deepEqual(pages(result.sources), [2, 4]);
    assert.deepEqual(result.sources[1].chunkIndex, 11, "cites chunk 3, not chunk 2");
    assert.deepEqual(result.sourcePDFs, ["a.pdf"]);
    assert.equal(result.answer, "Answer text.");
  });

  test(`[${pathName}] bold "**CHUNKS_USED:** 1,3" → pages 2 and 4`, async () => {
    const result = await run("Answer text.\n**CHUNKS_USED:** 1,3");

    assert.deepEqual(pages(result.sources), [2, 4]);
    assert.equal(result.answer, "Answer text.");
  });

  test(`[${pathName}] "CHUNKS_USED: 2, 3" → page 4 once (same page deduped)`, async () => {
    const result = await run("Answer text.\nCHUNKS_USED: 2, 3\n");

    assert.deepEqual(pages(result.sources), [4]);
  });

  // 3. Missing or unreadable marker → existing fallback (all retrieved).
  test(`[${pathName}] no marker → fallback to all retrieved citations`, async () => {
    const result = await run("A valid answer with no marker line.");

    assert.deepEqual(result.sources, fallbackSources);
    assert.deepEqual(result.sourcePDFs, fallbackSourcePDFs);
    assert.equal(result.answer, "A valid answer with no marker line.");
  });

  for (const marker of ["CHUNKS_USED: Chunk 1, Chunk 3", "CHUNKS_USED:", "CHUNKS_USED: n/a"]) {
    test(`[${pathName}] unreadable "${marker}" → fallback, marker still hidden`, async () => {
      const result = await run(`Answer text.\n${marker}`);

      assert.deepEqual(result.sources, fallbackSources);
      assert.deepEqual(result.sourcePDFs, fallbackSourcePDFs);
      assert.equal(result.answer, "Answer text.");
    });
  }

  // 4. Chunk numbers that match no retrieved chunk → existing fallback.
  test(`[${pathName}] invalid numbers "CHUNKS_USED: 7, 9" → fallback`, async () => {
    const result = await run("Answer text.\nCHUNKS_USED: 7, 9");

    assert.deepEqual(result.sources, fallbackSources);
    assert.deepEqual(result.sourcePDFs, fallbackSourcePDFs);
  });
}

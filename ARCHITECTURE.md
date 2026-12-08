# DocuMind AI — Architecture

## 1. Architecture Overview

DocuMind AI is a full-stack AI document assistant built around a Retrieval-Augmented Generation (RAG) architecture.

The system supports document upload, text extraction, embeddings, vector search, AI-powered question answering, source citations, per-document chat, image understanding, and streaming responses.

```text
                         ┌──────────────────────┐
                         │       Frontend       │
                         │   React + Vite       │
                         │   Tailwind CSS       │
                         └──────────┬───────────┘
                                    │
                              HTTP / SSE
                                    │
                                    ▼
                         ┌──────────────────────┐
                         │       Backend        │
                         │   Node.js + Express  │
                         └──────────┬───────────┘
                                    │
             ┌──────────────────────┼──────────────────────┐
             │                      │                      │
             ▼                      ▼                      ▼
      ┌─────────────┐       ┌─────────────┐       ┌──────────────┐
      │    Auth     │       │  Document   │       │     Chat     │
      │ JWT / OAuth │       │  Pipeline   │       │ /ask-stream  │
      └─────────────┘       └──────┬──────┘       └──────┬───────┘
                                   │                      │
                                   ▼                      ▼
                       ┌───────────────────────┐  ┌──────────────┐
                       │        MongoDB        │  │ RAG Pipeline │
                       │ documents, chunks +   │  │ Retrieval +  │
                       │ embeddings, chats     │  │ Generation   │
                       └───────────────────────┘  └──────┬───────┘
                                                         │
                                                         ▼
                                             ┌──────────────────────┐
                                             │     AI Providers     │
                                             │ Ollama → Gemini →    │
                                             │ Groq                 │
                                             └──────────────────────┘
```

---

## 2. Technology Stack

**Frontend:** React, Vite, Tailwind CSS, React Router, Axios, Framer Motion

**Backend:** Node.js, Express, Mongoose, JWT authentication, Google OAuth (`google-auth-library`), Multer for uploads

**AI / RAG:** LangChain, FAISS (`faiss-node`), Ollama (`llama3.2`, `nomic-embed-text`, `llava:7b`), Gemini API (`@google/genai`), Groq (`groq-sdk`, fallback only)

**Database:** MongoDB

**Testing:** Node.js built-in test runner, `mongodb-memory-server`

**Deployment:** Vercel (frontend), Render (backend), MongoDB Atlas (database)

---

## 3. Backend Architecture

```text
Backend/
├── controllers/
│   ├── authController.js       # register, login, Google sign-in
│   ├── chatController.js       # ask, ask-stream (SSE), ask-image, history
│   ├── pdfController.js        # upload, list, view, download, delete, reindex
│   └── userController.js       # profile, password, account deletion
│
├── middleware/
│   └── authMiddleware.js       # JWT verification (protect)
│
├── models/
│   ├── User.js
│   ├── PDF.js                  # document metadata, extracted text, pages, embedding status
│   ├── Chunk.js                # chunk text, metadata and saved embedding vector
│   └── Chat.js
│
├── routes/
│   ├── authRoutes.js           # /api/auth
│   ├── pdfRoutes.js            # /api/pdf
│   ├── chatRoutes.js           # /api/chat
│   └── userRoutes.js           # /api/user
│
├── services/
│   ├── aiProvider.js           # text generation: Ollama → Gemini → Groq
│   ├── embeddingProvider.js    # embeddings: Ollama or Gemini
│   └── userService.js          # delete a user and all their data
│
├── utils/
│   ├── fileExtractor.js        # PDF/DOCX/TXT/MD/CSV/XLSX text extraction
│   ├── ragService.js           # chunking, indexing, retrieval, citations, recovery
│   └── visionService.js        # image questions (Ollama LLaVA)
│
├── scripts/
│   └── migrateEmbeddings.js    # one-off: embed documents uploaded before embeddings were saved
│
├── tests/                      # offline tests (npm test)
└── server.js
```

**Responsibilities**

- **Routes:** define API endpoints.
- **Middleware:** authenticate requests.
- **Controllers:** handle requests and responses.
- **Models:** define MongoDB schemas.
- **Services:** choose and call AI and embedding providers; user data deletion.
- **Utilities:** extraction, chunking, retrieval, citations and vector-store operations.

---

## 4. Document Ingestion Pipeline

When a user uploads a document (`POST /api/pdf/upload`):

```text
Upload
  │
  ▼
Authentication (JWT)
  │
  ▼
File Validation (type, max 10 MB, max 10 files)
  │
  ▼
Text Extraction
  │  PDF · DOCX · TXT · Markdown · CSV · XLSX
  ▼
Readable-text check (files with little or no text are rejected)
  │
  ▼
PDF record saved to MongoDB (text + per-page text)
  │
  ▼
Text Chunking (1,000 characters, 200 overlap)
  │
  ▼
Embedding Generation (active provider: Ollama or Gemini)
  │
  ▼
Chunks + embeddings saved to MongoDB (Chunk collection)
  │
  ▼
FAISS index updated
```

If embedding fails (for example, a Gemini quota or region error), the document record is kept with `embedding.status = "failed"` so it can be embedded later without re-uploading. The uploaded file is removed.

The response reports each file separately:

- At least one file succeeded: `201` with `files` and, if any failed, an `errors` array.
- Every file failed: `400` with `message: "No files were processed successfully."` and an `errors` array such as `"report.pdf: <reason>"`. The upload panel shows each reason under the error message.

Each chunk keeps metadata used for filtering and citations:

```text
pdfId (documentId)
fileName
pageNumber   (null for formats without real pages)
chunkIndex
```

---

## 5. RAG Query Pipeline

When a user asks a question (`POST /api/chat/ask-stream`, or `/ask` for a non-streamed answer):

```text
User Question
      │
      ▼
Authentication
      │
      ▼
Document Scope (All Documents or selected documents)
      │
      ▼
Query Embedding
      │
      ▼
FAISS Similarity Search (over-fetched candidate pool)
      │
      ▼
Document filter (selected documents only)
      │
      ▼
Relevance Filtering
      │
      ▼
Top-K selection + per-page cap
      │
      ▼
Context Construction (numbered chunks)
      │
      ▼
AI Generation (grounded prompt)
      │
      ▼
Citation narrowing (CHUNKS_USED marker)
      │
      ▼
Answer + Sources (streamed over SSE)
```

### Retrieval

- FAISS returns raw L2 distances (lower = more similar).
- **Relative relevance floor:** a chunk is kept only if its distance is within 15% of the best match for the question (50% for analysis questions containing words such as "compare", "difference" or "summary").
- **Optional absolute floor:** `RAG_MAX_L2_DISTANCE` drops chunks above a fixed distance. It is off by default.
- **Top-K:** 8 chunks (20 for analysis questions), with at most 3 chunks from the same page.
- For document-specific chat, candidates are filtered by `pdfId`, so other documents are never used as context.
- If nothing passes, the user gets a fixed "couldn't find relevant content" message and no AI call is made.

Relevance is relative: when no chunk is truly related to the question, the closest chunks still pass. The grounded prompt therefore tells the model to say when the documents don't contain the answer.

### Citations

Citations are built only from chunks that were actually placed in the context, never from text the model writes. The prompt requires the model to end with a line naming the chunks it used:

```text
CHUNKS_USED: 1,3
CHUNKS_USED: none
```

This line is removed from the visible answer, including while streaming. Citations are then chosen as follows:

| Model output | Citations shown |
|---|---|
| `CHUNKS_USED: 1,3` | Only chunks 1 and 3 (one per document page) |
| `CHUNKS_USED: none` | None |
| Marker missing or unreadable | All retrieved chunks (fallback) |
| Numbers that match no chunk | All retrieved chunks (fallback) |

---

## 6. AI Provider Architecture

Provider choice lives in the services layer. The RAG pipeline and the frontend don't need to know which provider answered.

### Text generation (`services/aiProvider.js`)

```text
                 AI Request
                     │
                     ▼
        AI_SKIP_OLLAMA=true? ──yes──┐
                     │ no           │
                     ▼              │
     Ollama (llama3.2, 20 s timeout)│
          │                         │
          ├── ok ──► Response       │
          │                         │
          └── unavailable* ─────────┤
                                    ▼
          Gemini GEMINI_MODEL (up to 3 attempts on temporary errors)
                     │
                     ├── ok ──► Response
                     │
                     ├── location not supported ─────────────┐
                     │                                       │
                     └── still temporary error               │
                                │                            │
                                ▼                            │
               Gemini GEMINI_FALLBACK_MODEL (once)           │
                                │                            │
                                ├── ok ──► Response          │
                                │                            │
                                └── temporary/location ──────┤
                                                             ▼
                                                 Groq GROQ_MODEL (once)
```

\* Connection failure, timeout or server error, before any output was produced.

- **Temporary errors:** 5xx / `UNAVAILABLE`, and 429 / `RESOURCE_EXHAUSTED` (quota).
- **Location error:** `400 FAILED_PRECONDITION` with "User location is not supported". Retrying Gemini can't help from the same region, so it goes straight to Groq.
- **Other errors** (invalid key, malformed request, unknown model) stop immediately with no fallback. The user sees a generic "AI service is temporarily unavailable" message, and the real cause is logged.
- **Streaming:** fallback only happens before the first token. Once a provider has started streaming, the answer stays with that provider, so the user never sees a mixed or repeated answer.

### Embeddings (`services/embeddingProvider.js`)

Chosen by `AI_EMBEDDING_PROVIDER`:

| Value | Model | Notes |
|---|---|---|
| `ollama` (default) | `nomic-embed-text` (768 dims) | Local, no API key |
| `gemini` | `gemini-embedding-001` | Requires `GEMINI_API_KEY`; batches of 100 |

There is **no** embedding fallback. Vectors from different providers are incompatible, so silently switching would corrupt the index.

### Image understanding (`utils/visionService.js`)

Always uses Ollama (`VISION_OLLAMA_MODEL`, default `llava:7b`), with no cloud fallback. Image chat therefore needs a reachable Ollama.

---

## 7. Vector Store Architecture

Vector stores are kept separately for each user and each embedding provider:

```text
Backend/vectorstore/            (or VECTORSTORE_DIR)
├── user_<id>/                  # Ollama index
│   ├── faiss.index
│   ├── docstore.json
│   └── embedding-meta.json     # provider, model, dimensions, source
└── user_<id>/gemini/           # Gemini index
    ├── faiss.index
    ├── docstore.json
    └── embedding-meta.json
```

This gives:

- User-level isolation
- Provider-level isolation
- Protection against provider/model/dimension mismatches (checked on every load)

### Rebuilding from saved embeddings

Every chunk's embedding is saved in MongoDB, so a FAISS index can be rebuilt **without calling the embedding API**:

- **Startup recovery:** on boot, each user's index for the active provider is checked (missing, corrupted, wrong provider, or chunk count different from MongoDB). Only broken or outdated indexes are rebuilt. This handles hosts like Render Free, whose disk is wiped on restart.
- **Manual re-index:** Settings → Document Index → Re-index documents (`POST /api/pdf/reindex`).
- **Atomic rebuilds:** a new index is built in a temporary location, verified, and only then swapped in. A failed rebuild leaves the existing index untouched.
- If some documents still have no saved embeddings (uploaded before this feature), an older index that includes them is kept rather than replaced, so they don't disappear from search.

### Embedding migration

`npm run migrate:embeddings` embeds documents that have no saved embeddings. `--dry-run` only reports what would be embedded: it makes no API calls and writes nothing. A real run requires `--yes`.

---

## 8. Authentication & Security

Authentication uses JWT plus Google sign-in. Google ID tokens are verified on the server against `GOOGLE_CLIENT_ID`.

Protected API requests require a valid JWT. Document and chat operations are scoped to the authenticated user's ID, and document ownership is checked before:

- Document viewing and download
- Document-specific chat
- Document deletion
- Chat history access

Other measures:

- CORS restricted to known frontend origins.
- Embedding error messages are scrubbed of API keys, `JWT_SECRET` and the MongoDB URI before being logged or saved.
- Sensitive configuration (`MONGODB_URI`, `JWT_SECRET`, `GEMINI_API_KEY`, `GROQ_API_KEY`) comes from environment variables and is never sent to the frontend.

---

## 9. Image Understanding

```text
Image (+ optional question)
  │
  ▼
Backend /api/chat/ask-image
  │
  ├── no documents selected ──► Vision model only (no RAG)
  │
  └── documents selected ─────► Same retrieval as text chat,
                                relevant chunks added to the prompt
  │
  ▼
Ollama vision model (LLaVA)
  │
  ▼
Response
```

With "All Documents" (no explicit selection), images are answered without document context. This prevents unrelated document text from being mixed into an image question.

---

## 10. Streaming Responses

Text responses are delivered using Server-Sent Events (SSE):

```text
User ──► Backend ──► RAG Retrieval ──► AI Generation
                                           │
                                           ├── token ──► Frontend
                                           ├── token ──► Frontend
                                           │
                                           └── done + sources ──► Frontend
```

The `CHUNKS_USED` marker line is held back and never streamed. Sources are sent as structured data in the final event and shown as clickable citations that open the document at the cited page.

---

## 11. Database Architecture

```text
MongoDB
│
├── users     authentication data, profile
│
├── pdfs      file metadata, extracted text, per-page text,
│             embedding status (pending / ready / failed), ownership
│
├── chunks    chunk text, metadata (pdfId, page, chunkIndex),
│             embedding vector, provider + model
│
└── chats     question, answer, document scope, sources, image metadata
```

Because extracted text **and** embeddings are stored in MongoDB, FAISS indexes are a rebuildable cache, not the source of truth.

---

## 12. Deployment Architecture

```text
                 Internet
                    │
                    ▼
        ┌─────────────────────┐
        │       Vercel        │
        │   React Frontend    │
        └──────────┬──────────┘
                   │ HTTPS
                   ▼
        ┌─────────────────────┐
        │       Render        │
        │ Node + Express API  │──────► Gemini API (text, embeddings)
        └──────────┬──────────┘──────► Groq API (text fallback)
                   │
                   ▼
        ┌─────────────────────┐
        │    MongoDB Atlas    │
        └─────────────────────┘
```

Recommended backend settings on a host without Ollama: `AI_SKIP_OLLAMA=true`, `AI_EMBEDDING_PROVIDER=gemini`, `GEMINI_API_KEY`, and `GROQ_API_KEY` for the chat fallback. Image chat is unavailable without Ollama.

**Local development:**

```text
React/Vite (:3000)
    │
    ▼
Node/Express (:5001)
    │
    ├── MongoDB (use a separate dev database)
    │
    └── Ollama (:11434)
          ├── llama3.2
          ├── nomic-embed-text
          └── llava:7b
```

---

## 13. Storage Consideration

The current portfolio deployment uses Render's free service, whose filesystem is ephemeral.

- **FAISS indexes** are lost on restart but rebuilt automatically from embeddings saved in MongoDB.
- **Uploaded original files** are lost on restart and are **not** recoverable, so viewing and downloading old documents can fail. Search and chat keep working because they use MongoDB data.

A future production setup would store original files in object storage:

```text
Backend
   │
   ├── MongoDB ─────── metadata, text, chunks, embeddings
   │
   └── Object Storage ─ original files
```

---

## 14. Known Limitations

- **Gemini region restrictions:** Gemini may reject requests from some server regions (`400 FAILED_PRECONDITION`). Chat falls back to Groq, but **Gemini embeddings have no fallback**, so uploads fail while `AI_EMBEDDING_PROVIDER=gemini` on such a host.
- **Relative relevance only:** without `RAG_MAX_L2_DISTANCE`, off-topic questions still retrieve the closest chunks. Grounding is left to the prompt, and citations to the `CHUNKS_USED` marker.
- **Image chat** requires Ollama.

---

## 15. Design Principles

- **Modularity:** AI providers and embeddings are isolated behind services.
- **User isolation:** documents and vector stores are scoped per user.
- **Provider flexibility:** local Ollama and cloud Gemini are switched through configuration.
- **Grounded generation:** answers are based on retrieved document context.
- **Source traceability:** chunks keep document and page metadata; citations reflect the chunks the model reports using.
- **Fault tolerance:** provider fallback, saved embeddings, startup recovery and atomic rebuilds reduce the impact of failures.
- **Testability:** provider clients and embeddings can be swapped for fakes, so tests run offline.

---

## 16. Overall Data Flow

```text
                         ┌──────────────┐
                         │     User     │
                         └──────┬───────┘
                                │
                                ▼
                       ┌─────────────────┐
                       │ React Frontend  │
                       └────────┬────────┘
                                │
                                ▼
                       ┌─────────────────┐
                       │ Express Backend │
                       └───────┬─────────┘
                               │
             ┌─────────────────┼─────────────────┐
             │                 │                 │
             ▼                 ▼                 ▼
        Authentication    Documents           Chat
             │                 │                 │
             │                 ▼                 ▼
             │             Extraction        Retrieval
             │                 │                 │
             │                 ▼                 ▼
             │          Chunks + Embeddings  FAISS Search
             │                 │                 │
             │                 ▼                 ▼
             │         MongoDB + FAISS        Context
             │                                   │
             │                                   ▼
             │                         Ollama → Gemini → Groq
             ▼
          MongoDB (users, pdfs, chunks, chats)
```

This architecture keeps the application, RAG, AI provider, authentication and persistence layers separate, making DocuMind AI easier to maintain, test and extend.

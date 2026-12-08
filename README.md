# DocuMind AI

> An AI-powered document assistant that lets you upload documents, ask questions, and get grounded answers with source citations using Retrieval-Augmented Generation (RAG).

## 🚀 Live Demo

- **Frontend:** https://docu-mind-ai-seven-navy.vercel.app
- **Backend:** https://documind-ai-backend-aisl.onrender.com

---

## ✨ Features

### 📄 Document Intelligence

- Upload and process PDF, DOCX, TXT, Markdown, CSV and XLSX (max 10 MB per file, up to 10 files at once)
- Automatic text extraction and chunking (1,000-character chunks, 200-character overlap)
- Page-aware PDF processing
- Document text, pages and chunk embeddings stored in MongoDB
- Per-user document isolation
- Clear upload errors: if a file can't be processed, the upload panel shows the reason for each file

### 🤖 AI-Powered RAG

- Retrieval-Augmented Generation using FAISS
- Semantic similarity search
- Relevance filtering before generation (chunks must be close to the best match for the question)
- Grounded responses: the model is told to answer only from the retrieved context and to say when the documents don't contain the answer
- Chat with all documents, selected documents, or a single document

### 📚 Source Citations

- Answers include the document and page they came from
- Citations are narrowed to the chunks the model reports it actually used
- When the model reports it used no chunks (e.g. "the documents don't contain that"), no citations are shown
- Citations are clickable and open the document at the cited page

### ⚡ Streaming Responses

- AI responses stream progressively using Server-Sent Events (SSE)
- Structured source information is sent with the final event

### 🧠 AI Providers and Fallback

| Task | Provider |
|---|---|
| Text generation | Ollama `llama3.2` → Gemini (`GEMINI_MODEL`, retried) → Gemini (`GEMINI_FALLBACK_MODEL`) → Groq (`GROQ_MODEL`) |
| Embeddings | Ollama `nomic-embed-text` **or** Gemini `gemini-embedding-001`, chosen by `AI_EMBEDDING_PROVIDER` |
| Image understanding | Ollama `llava:7b` only |

- Gemini is tried when Ollama is unavailable (connection failure, timeout or server error) before any output is produced. On hosts without Ollama, `AI_SKIP_OLLAMA=true` starts directly at Gemini.
- Groq is a last resort, used when both Gemini models fail with a temporary error (5xx or 429 quota), or immediately when Gemini rejects the server's region (`400 FAILED_PRECONDITION: User location is not supported`).
- Embeddings have **no** automatic fallback: the configured provider must work.

### 🖼️ Image Chat

- Attach, paste or drag and drop images into the chat
- Ask questions about images, optionally together with document context
- Uses a local Ollama vision model (LLaVA), so image chat needs Ollama running

### 🔐 Authentication

- JWT authentication and Google sign-in
- Protected API routes
- User-specific documents and chats, with ownership checks on every document operation
- Profile update, password change and account deletion

### 🗂️ Document Index Management

- Provider-specific FAISS indexes (Ollama and Gemini indexes never mixed)
- Chunk embeddings saved in MongoDB, so indexes can be rebuilt without calling the embedding API again
- Automatic index recovery on startup (for hosts like Render Free whose disk is wiped on restart)
- Manual re-index from Settings
- Atomic index rebuilds: an existing valid index is kept if a rebuild fails

### 💬 Chat Experience

- Persistent chat history
- Document-scoped conversations
- Copy, edit and regenerate messages
- Voice input
- Image attachments
- Clickable source citations

### 🎨 Responsive UI

- Responsive dashboard and chat
- Mobile navigation drawer
- Document search
- Dark/light theme

---

## 🏗️ Architecture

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
      │    Auth     │       │  Documents  │       │     Chat     │
      │ JWT / OAuth │       │  + RAG      │       │   + Vision   │
      └─────────────┘       └──────┬──────┘       └──────────────┘
                                   │
                                   ▼
                       ┌───────────────────────┐
                       │        MongoDB        │
                       │ Users, documents,     │
                       │ chunks + embeddings,  │
                       │ chats                 │
                       └───────────┬───────────┘
                                   │ rebuilds
                                   ▼
                            ┌─────────────┐
                            │    FAISS    │
                            │ (per user)  │
                            └─────────────┘

            AI providers: Ollama → Gemini → Groq (text)
                          Ollama or Gemini (embeddings)
                          Ollama LLaVA (images)
```

For detailed technical architecture, see [ARCHITECTURE.md](ARCHITECTURE.md).

---

## 🧩 Tech Stack

| Layer | Technologies |
|---|---|
| Frontend | React, Vite, Tailwind CSS |
| Routing | React Router |
| HTTP | Axios |
| UI Animation | Framer Motion |
| Backend | Node.js, Express |
| Database | MongoDB, Mongoose |
| Authentication | JWT, Google OAuth |
| RAG | LangChain, FAISS |
| Local AI | Ollama |
| Cloud AI | Google Gemini, Groq (fallback) |
| Embeddings | nomic-embed-text, gemini-embedding-001 |
| Vision | LLaVA (via Ollama) |
| Streaming | Server-Sent Events (SSE) |
| Tests | Node.js test runner, mongodb-memory-server |
| Frontend Deployment | Vercel |
| Backend Deployment | Render |

---

## 🔄 RAG Pipeline

```text
Document Upload
      │
      ▼
File Validation
      │
      ▼
Text Extraction (page-aware)
      │
      ▼
Text Chunking
      │
      ▼
Embedding Generation
      │
      ▼
Chunks + Embeddings saved to MongoDB
      │
      ▼
FAISS Vector Store
      │
      ▼
User Question
      │
      ▼
Query Embedding
      │
      ▼
Similarity Search
      │
      ▼
Relevance Filtering
      │
      ▼
Context Construction
      │
      ▼
AI Generation
      │
      ▼
Answer + Sources (narrowed to the chunks the model used)
```

---

## 📁 Project Structure

```text
DocuMind-AI/
│
├── Backend/
│   ├── controllers/     # Request handlers (auth, chat, documents, user)
│   ├── middleware/      # JWT authentication
│   ├── models/          # User, PDF, Chunk, Chat
│   ├── routes/          # API routes
│   ├── scripts/         # migrateEmbeddings.js (one-off maintenance)
│   ├── services/        # AI providers, embeddings, user deletion
│   ├── tests/           # Offline backend tests (npm test)
│   ├── utils/           # Text extraction, RAG, vision
│   ├── uploads/         # Uploaded files (not committed)
│   ├── vectorstore/     # FAISS indexes (not committed)
│   ├── server.js
│   └── package.json
│
├── Frontend/
│   ├── src/
│   │   ├── components/
│   │   ├── context/
│   │   ├── hooks/
│   │   ├── layouts/
│   │   ├── pages/
│   │   ├── services/
│   │   ├── utils/
│   │   └── App.jsx
│   └── package.json
│
├── ARCHITECTURE.md
├── TODO.md
├── README.md
└── .gitignore
```

---

## ⚙️ Local Setup

### 1. Clone the repository

```bash
git clone https://github.com/Soumya-xo/DocuMind-AI.git
cd DocuMind-AI
```

### 2. Install dependencies

```bash
cd Backend
npm install
cd ../Frontend
npm install
```

### 3. Configure environment variables

Copy the examples and fill in real values:

```bash
cp Backend/.env.example Backend/.env
cp Frontend/.env.example Frontend/.env
```

**Backend** (minimum for local development with Ollama):

```env
PORT=5001
MONGODB_URI=your_mongodb_connection_string
JWT_SECRET=your_jwt_secret
GOOGLE_CLIENT_ID=your_google_client_id
AI_EMBEDDING_PROVIDER=ollama
```

Optional: `GEMINI_API_KEY`, `GEMINI_MODEL`, `GEMINI_FALLBACK_MODEL`, `GROQ_API_KEY`, `GROQ_MODEL`, `AI_SKIP_OLLAMA` and a few advanced settings. Each one is explained in [`Backend/.env.example`](Backend/.env.example).

**Frontend:**

```env
VITE_API_URL=http://localhost:5001
VITE_GOOGLE_CLIENT_ID=your_google_client_id
```

> **Tip:** use a separate database for local development (for example, change the database name at the end of `MONGODB_URI` to `documind-dev`) so local testing never touches production data.

Never commit `.env` files or API keys to GitHub.

---

## 🦙 Ollama Setup

Install and run [Ollama](https://ollama.com), then pull the models:

```bash
ollama pull llama3.2
ollama pull nomic-embed-text
ollama pull llava:7b
```

Make sure Ollama is running before starting the backend. You can check with:

```bash
curl http://127.0.0.1:11434/api/version
```

---

## ▶️ Run Locally

**Backend** (http://localhost:5001):

```bash
cd Backend
npm run dev      # auto-restarts on changes (nodemon)
# or
npm start
```

**Frontend** (http://localhost:3000), in another terminal:

```bash
cd Frontend
npm run dev
```

---

## 🧪 Tests

Backend tests run fully offline: they use an in-memory MongoDB and fake AI providers, so they need no API keys and never touch real data.

```bash
cd Backend
npm test
```

Frontend production build check:

```bash
cd Frontend
npm run build
```

---

## 🔎 Re-index Documents

To rebuild your search index, open:

**Settings → Document Index → Re-index documents**

The backend rebuilds the active provider's FAISS index from the chunk embeddings saved in MongoDB. It does not call the embedding API. Documents that don't have saved embeddings yet are reported as waiting to be embedded.

### Embedding migration (maintenance)

Documents uploaded before embeddings were saved to MongoDB can be embedded with a one-off script. Always start with a dry run, which makes no API calls and writes nothing:

```bash
cd Backend
npm run migrate:embeddings -- --dry-run
```

A real run requires `--yes`. See the usage notes at the top of `Backend/scripts/migrateEmbeddings.js`.

---

## 🔐 Security

- JWT-protected API routes
- Google sign-in tokens verified on the server
- User-level document isolation and ownership checks
- Provider-specific vector-store isolation
- Environment-based secret management
- Secrets redacted from saved and logged embedding errors
- CORS origin restrictions
- No secrets exposed to the frontend

---

## ☁️ Deployment

| Part | Host |
|---|---|
| Frontend (React + Vite) | Vercel |
| Backend (Node.js + Express) | Render |
| Database | MongoDB Atlas |

Recommended backend settings on a host without Ollama (such as Render):

```env
AI_SKIP_OLLAMA=true
AI_EMBEDDING_PROVIDER=gemini
GEMINI_API_KEY=...
GROQ_API_KEY=...   # recommended: chat fallback if Gemini is unavailable
```

Image chat is not available on hosts without Ollama.

### ⚠️ Known deployment limitations

- **Gemini region restrictions.** Gemini can reject requests from some server regions with `400 FAILED_PRECONDITION: User location is not supported`. Chat answers then fall back to Groq (if `GROQ_API_KEY` is set), but **embeddings have no fallback**, so uploads fail with that error while `AI_EMBEDDING_PROVIDER=gemini`.
- **Ephemeral disk on Render Free.** Uploaded original files and FAISS indexes are lost on restart or redeploy. FAISS indexes are rebuilt automatically on startup from the embeddings saved in MongoDB. Original files (for viewing and downloading) are not; persistent object storage (e.g. S3-compatible) would be needed for that.

---

## 📌 Current Status

- ✅ Multi-format document upload with per-file error reasons
- ✅ PDF page-aware extraction
- ✅ Semantic RAG search with relevance filtering
- ✅ FAISS vector storage, rebuilt from saved embeddings
- ✅ Per-document and multi-document chat
- ✅ Clickable source citations, narrowed to the chunks used
- ✅ Streaming AI responses
- ✅ Ollama local AI
- ✅ Gemini and Groq cloud fallback
- ✅ Multiple embedding providers
- ✅ Image understanding (LLaVA, local)
- ✅ JWT authentication and Google sign-in
- ✅ Persistent chat history
- ✅ Document re-indexing and automatic index recovery
- ✅ Offline backend test suite
- ✅ Responsive UI
- ✅ Vercel + Render deployment

---

## 🛣️ Future Improvements

See [TODO.md](TODO.md). Highlights:

- Hybrid keyword + semantic search
- Cross-encoder / LLM reranking
- Automated RAG evaluation and benchmarks
- OCR for scanned documents
- Better table and image extraction
- Conversation memory
- Persistent object storage for original files
- Dockerized deployment

---

## 📖 Documentation

- [README.md](README.md): project overview, features, setup and usage
- [ARCHITECTURE.md](ARCHITECTURE.md): detailed technical architecture
- [TODO.md](TODO.md): future improvements and roadmap
- [Backend/.env.example](Backend/.env.example): every backend setting, explained

---

## 👨‍💻 Author

**Soumya Ranjan Nayak**

Built as a full-stack AI/RAG project to explore document intelligence, retrieval systems, AI provider abstraction, and production deployment.

---

## 📄 License

This project is intended primarily as a portfolio and learning project.

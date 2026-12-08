import { ChatOllama } from "@langchain/ollama";
import { GoogleGenAI } from "@google/genai";
import Groq from "groq-sdk";

// ─────────────────────────────────────────────────────────────────────────
// Provider abstraction: text generation and streaming, with Ollama always
// tried first and Gemini used ONLY as a fallback for provider-level
// failures (Ollama unreachable, timed out, or returning a server error).
// Groq is a further, LAST-RESORT fallback used only when both the Gemini
// primary and Gemini fallback models fail with a temporary error (5xx,
// UNAVAILABLE, or 429/RESOURCE_EXHAUSTED quota exceeded), or immediately
// when Gemini rejects the server's location (400 FAILED_PRECONDITION "User
// location is not supported") — see generateWithGemini/streamWithGemini
// below. AI_SKIP_OLLAMA=true starts the chain at Gemini instead of Ollama.
//
// This module is the single place that decides "which LLM answers this
// prompt" for text chat. ragService.js builds prompts/RAG context and calls
// generateText()/streamText() here instead of constructing a ChatOllama
// client itself. visionService.js (image chat) is intentionally NOT routed
// through this module — see the note at the bottom of this file.
// ─────────────────────────────────────────────────────────────────────────

// Unchanged from the previous single-provider setup — same model, same
// baseUrl, same temperature. This is still the only Ollama configuration
// in the codebase; nothing here changes existing Ollama behavior.
const OLLAMA_MODEL = "llama3.2";
const OLLAMA_BASE_URL = "http://127.0.0.1:11434";

// How long we wait for Ollama to start responding before treating it as
// unavailable and falling back to Gemini. Covers the "hangs forever"
// timeout case that a plain try/catch around invoke()/stream() wouldn't
// catch on its own (a dead/overloaded Ollama can simply never respond
// rather than erroring). Advanced/rarely-needed override, so — like
// RAG_MAX_L2_DISTANCE elsewhere in this codebase — it's an env var rather
// than a constant, but isn't part of the normal .env.example setup.
const OLLAMA_TIMEOUT_MS = process.env.OLLAMA_TIMEOUT_MS
  ? parseInt(process.env.OLLAMA_TIMEOUT_MS, 10)
  : 20000;

// Gemini Flash-class model, free-tier friendly. Overridable without a code
// change in case a newer/renamed Flash model becomes the better default.
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.6-flash";

// Backup Gemini model used only when GEMINI_MODEL itself is temporarily
// unavailable (503/UNAVAILABLE) or rate-limited (429/RESOURCE_EXHAUSTED)
// after retries — see streamWithGemini below.
const GEMINI_FALLBACK_MODEL =
  process.env.GEMINI_FALLBACK_MODEL || "gemini-3.6-flash";

// Total attempts against the PRIMARY Gemini model before giving up on it and
// trying the fallback model once. 3 attempts = 1 initial try + 2 retries.
const GEMINI_MAX_ATTEMPTS = 3;

// Base delay for the exponential backoff between primary-model retries:
// attempt 1 -> ~1s, attempt 2 -> ~2s (base * 2^(attempt-1)), each with a
// little random jitter added so concurrent requests don't retry in lockstep.
const GEMINI_RETRY_BASE_DELAY_MS = 1000;

// Emergency fallback used only when BOTH Gemini models (primary, then
// fallback) have failed with a temporary error (5xx/UNAVAILABLE or
// 429/RESOURCE_EXHAUSTED quota exceeded). Not used for embeddings —
// AI_EMBEDDING_PROVIDER/GEMINI_EMBEDDING_MODEL are unaffected and continue
// to use Gemini exclusively.
const GROQ_MODEL = process.env.GROQ_MODEL || "openai/gpt-oss-120b";

// AI_SKIP_OLLAMA=true makes TEXT generation (chat answers) start at Gemini
// instead of first trying Ollama — for hosts that can never reach Ollama
// (e.g. Render: Ollama only runs on a developer machine, so every request
// would otherwise first wait for a refused connection). Unset or any other
// value keeps the existing behavior (Ollama first). Read on every call.
// Does NOT affect embeddings (AI_EMBEDDING_PROVIDER) or image chat
// (visionService.js), which keep their own provider configuration.
const isOllamaSkipped = () =>
  /^(1|true|yes)$/i.test((process.env.AI_SKIP_OLLAMA || "").trim());

// Test-only seams: substitute fake provider clients and remove retry delays,
// so the fallback chain can be tested offline and deterministically.
// Never set outside tests.
let testOverrides = {};

export const setAIProviderOverridesForTesting = (overrides) => {
  testOverrides = overrides || {};
};

const geminiRetryBaseDelayMs = () =>
  testOverrides.retryBaseDelayMs ?? GEMINI_RETRY_BASE_DELAY_MS;

const getOllamaLLM = () =>
  testOverrides.ollamaFactory
    ? testOverrides.ollamaFactory()
    : new ChatOllama({
        model: OLLAMA_MODEL,
        baseUrl: OLLAMA_BASE_URL,
        temperature: 0.2,
      });

let geminiClient = null;

// Constructed lazily (only when actually needed, i.e. Ollama has already
// failed) so a missing GEMINI_API_KEY never matters on the normal,
// Ollama-available path.
const getGeminiClient = () => {
  if (testOverrides.geminiClient) return testOverrides.geminiClient;

  const apiKey = process.env.GEMINI_API_KEY;

  if (!apiKey) {
    const err = new Error(
      "Gemini fallback is not configured (GEMINI_API_KEY is not set).",
    );
    err.name = "GeminiNotConfiguredError";
    throw err;
  }

  if (!geminiClient) {
    geminiClient = new GoogleGenAI({ apiKey });
  }

  return geminiClient;
};

let groqClient = null;

// Constructed lazily (only when both Gemini models have already failed with
// a temporary error) so a missing GROQ_API_KEY never matters unless this
// last-resort fallback is actually needed.
const getGroqClient = () => {
  if (testOverrides.groqClient) return testOverrides.groqClient;

  const apiKey = process.env.GROQ_API_KEY;

  if (!apiKey) {
    const err = new Error(
      "Groq fallback is not configured (GROQ_API_KEY is not set).",
    );
    err.name = "GroqNotConfiguredError";
    throw err;
  }

  if (!groqClient) {
    groqClient = new Groq({ apiKey });
  }

  return groqClient;
};

// Raised when neither provider could answer. Message is always a generic,
// user-safe string — never provider internals (status codes, connection
// details, or anything that could hint at API key state).
class AIProviderError extends Error {
  constructor(message) {
    super(message);
    this.name = "AIProviderError";
  }
}

// Ollama's own client (the `ollama` npm package, used under the hood by
// @langchain/ollama) throws:
//   - a plain TypeError("fetch failed") with `.cause.code` set to a
//     network error code (ECONNREFUSED when nothing is listening,
//     ENOTFOUND/EHOSTUNREACH/ETIMEDOUT/ECONNRESET for other connectivity
//     failures) when the server can't be reached at all, or
//   - a `ResponseError` (name/constructor "ResponseError", `.status_code`
//     set) when Ollama responds but with a non-2xx status.
// Both are verified empirically against the installed package version,
// not guessed from docs. Either case means the PROVIDER had a problem —
// never something our own code did — so both are fallback-eligible.
// Anything else (a bug in our prompt-building, a message-shape error from
// langchain, etc.) is deliberately NOT matched here and propagates
// normally instead of triggering a silent fallback.
const NETWORK_ERROR_CODES = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "ECONNRESET",
  "ETIMEDOUT",
  "EHOSTUNREACH",
  "EAI_AGAIN",
]);

const isOllamaProviderError = (err) => {
  if (!err) return false;

  // Our own explicit "Ollama took too long to respond" guard, below.
  if (err.name === "OllamaTimeoutError") return true;

  // ollama npm client's structured HTTP error — any non-2xx status from
  // Ollama itself is a provider problem, regardless of the specific code.
  if (err.name === "ResponseError" || err.constructor?.name === "ResponseError") {
    return true;
  }

  const causeCode = err.cause?.code || err.code;
  if (causeCode && NETWORK_ERROR_CODES.has(causeCode)) return true;

  if (err.name === "TypeError" && /fetch failed/i.test(err.message || "")) {
    return true;
  }

  return false;
};

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// Adds up to ~30% random jitter on top of a backoff delay so that many
// concurrent requests retrying at once don't all hit Gemini again at the
// exact same instant.
const withJitter = (ms) => Math.round(ms + Math.random() * ms * 0.3);

// True only for errors indicating a TEMPORARY problem with the provider
// itself — 503/UNAVAILABLE/other 5xx, or 429/RESOURCE_EXHAUSTED (rate
// limit/quota exceeded) — never for client-side errors (bad API key,
// bad/unknown model name, malformed request), which must fail immediately
// instead of being retried or falling back. Despite the name, this is also
// used for Groq's `APIError` (groq-sdk), not just Gemini's: both SDKs throw
// an error with a numeric `.status` (the HTTP status code) and a `.message`
// that is the JSON-stringified error body from the API, which for 5xx/429
// responses typically includes a `status`/`type` field such as
// "UNAVAILABLE" or "RESOURCE_EXHAUSTED" — both are checked since either can
// be present.
const isRetryableGeminiError = (err) => {
  if (!err) return false;

  if (typeof err.status === "number") {
    if (err.status >= 500 && err.status < 600) return true;
    if (err.status === 429) return true;
    return false;
  }

  const message = err.message || "";
  if (/\bUNAVAILABLE\b/i.test(message)) return true;
  if (/temporarily unavailable|service unavailable/i.test(message)) return true;
  if (/"code"\s*:\s*5\d{2}\b/.test(message)) return true;
  if (/RESOURCE_EXHAUSTED|QUOTA_EXCEEDED/i.test(message)) return true;
  if (/"code"\s*:\s*429\b/.test(message)) return true;

  return false;
};

// Gemini rejects requests from regions where its API isn't offered with
// HTTP 400 FAILED_PRECONDITION "User location is not supported for the API
// use." (e.g. depending on where the hosting server runs). That isn't
// temporary — retrying, or trying the other Gemini model, can't help from
// the same region — but it isn't a problem with our request or key either,
// so it's exactly the case the Groq fallback is for.
//
// Matched NARROWLY: HTTP 400 AND "FAILED_PRECONDITION" AND the location
// message must all be present. Every other 400 (malformed request), 401/403
// (invalid or restricted key) and 404 (unknown model) still fails
// immediately, with no fallback, exactly as before.
const isGeminiLocationUnsupportedError = (err) => {
  if (!err) return false;

  const message = err.message || "";
  const is400 =
    err.status === 400 ||
    (typeof err.status !== "number" && /"code"\s*:\s*400\b/.test(message));

  return (
    is400 &&
    /FAILED_PRECONDITION/.test(message) &&
    /User location is not supported/i.test(message)
  );
};

// Errors after which the Gemini chain may hand over to Groq.
const shouldFallBackToGroq = (err) =>
  isRetryableGeminiError(err) || isGeminiLocationUnsupportedError(err);

const logGroqHandover = (err) => {
  if (isGeminiLocationUnsupportedError(err)) {
    console.warn(
      "[aiProvider] Gemini rejected this server's location (400 FAILED_PRECONDITION: user location not supported)",
    );
  } else {
    console.warn(`[aiProvider] Gemini fallback failed with ${err.status || err.name}`);
  }
  console.warn("[aiProvider] Falling back to Groq");
};

const withTimeout = (promise, ms, label) => {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => {
      const err = new Error(`${label} did not respond within ${ms}ms`);
      err.name = "OllamaTimeoutError";
      reject(err);
    }, ms);
  });

  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer));
};

const extractText = (response) => {
  const content = typeof response === "string" ? response : response?.content;
  return typeof content === "string" ? content : String(content ?? "");
};

// Calls Gemini's non-streaming generateContent for `model` and returns the
// text. Kept separate from generateWithGemini so both the primary model
// (with retries) and the fallback model (tried once) can use the exact same
// call logic below.
async function callGeminiModel(model, prompt) {
  const ai = getGeminiClient();

  const response = await ai.models.generateContent({
    model,
    contents: prompt,
  });

  const text = response.text;

  if (!text) {
    throw new Error("Gemini returned an empty response.");
  }

  return text;
}

// Calls Groq's non-streaming chat completion and returns the text. Groq's
// API is OpenAI-compatible, so the whole prompt (already fully built by
// ragService.js — grounded context + question, or the AI-only prompt) is
// sent as a single user message, the same shape Gemini receives via
// `contents: prompt`.
async function callGroqModel(prompt) {
  const groq = getGroqClient();

  const completion = await groq.chat.completions.create({
    model: GROQ_MODEL,
    messages: [{ role: "user", content: prompt }],
  });

  const text = completion.choices?.[0]?.message?.content;

  if (!text) {
    throw new Error("Groq returned an empty response.");
  }

  return text;
}

/**
 * Generate a complete response, preferring the primary Gemini model
 * (GEMINI_MODEL) and falling through a bounded chain of resilience steps:
 *
 *   1. Temporary errors (5xx/UNAVAILABLE, 429/RESOURCE_EXHAUSTED): retry the
 *      primary model with bounded exponential backoff + jitter, up to
 *      GEMINI_MAX_ATTEMPTS attempts total; then try GEMINI_FALLBACK_MODEL
 *      once; if that ALSO fails with a temporary (or location) error, try
 *      Groq (GROQ_MODEL) once as the final emergency fallback.
 *   2. Location not supported (400 FAILED_PRECONDITION, see
 *      isGeminiLocationUnsupportedError): no Gemini retries and no Gemini
 *      fallback model (neither can work from this region) — straight to
 *      Groq.
 *
 * Any other error (invalid key, malformed request, unknown model, other
 * 4xx, ...) at any step is thrown immediately — no retry and no fallback.
 */
async function generateWithGemini(prompt) {
  let lastErr;

  for (let attempt = 1; attempt <= GEMINI_MAX_ATTEMPTS; attempt++) {
    try {
      return await callGeminiModel(GEMINI_MODEL, prompt);
    } catch (err) {
      lastErr = err;

      if (
        isGeminiLocationUnsupportedError(err) ||
        !isRetryableGeminiError(err) ||
        attempt === GEMINI_MAX_ATTEMPTS
      ) {
        break;
      }

      const delay = withJitter(geminiRetryBaseDelayMs() * 2 ** (attempt - 1));
      console.warn(
        `[aiProvider] Gemini primary attempt ${attempt} failed with ${err.status || err.name}, retrying in ~${delay}ms...`,
      );
      await sleep(delay);
    }
  }

  if (isGeminiLocationUnsupportedError(lastErr)) {
    logGroqHandover(lastErr);
    const text = await callGroqModel(prompt);
    console.warn("[aiProvider] Groq succeeded");
    return text;
  }

  if (!isRetryableGeminiError(lastErr)) {
    throw lastErr;
  }

  console.warn(
    `[aiProvider] Gemini primary exhausted retries, using fallback model ${GEMINI_FALLBACK_MODEL}`,
  );

  try {
    const text = await callGeminiModel(GEMINI_FALLBACK_MODEL, prompt);
    console.warn("[aiProvider] Gemini fallback succeeded");
    return text;
  } catch (fallbackErr) {
    if (!shouldFallBackToGroq(fallbackErr)) {
      throw fallbackErr;
    }

    logGroqHandover(fallbackErr);

    const text = await callGroqModel(prompt);

    console.warn("[aiProvider] Groq succeeded");

    return text;
  }
}

// Opens a Gemini stream for `model` and yields non-empty text chunks. Kept
// separate from streamWithGemini so both the primary model (with retries)
// and the fallback model (tried once) can use the exact same streaming
// logic below.
async function* streamGeminiModel(model, prompt) {
  const ai = getGeminiClient();

  const stream = await ai.models.generateContentStream({
    model,
    contents: prompt,
  });

  for await (const chunk of stream) {
    if (chunk.text) yield chunk.text;
  }
}

// Opens a Groq chat-completion stream and yields non-empty text chunks.
// Groq's SDK is OpenAI-compatible: each streamed chunk carries the next
// piece of text at choices[0].delta.content.
async function* streamGroqModel(prompt) {
  const groq = getGroqClient();

  const stream = await groq.chat.completions.create({
    model: GROQ_MODEL,
    messages: [{ role: "user", content: prompt }],
    stream: true,
  });

  for await (const chunk of stream) {
    const text = chunk.choices?.[0]?.delta?.content;
    if (text) yield text;
  }
}

/**
 * Stream a response, preferring the primary Gemini model (GEMINI_MODEL) and
 * falling through the same bounded chain as generateWithGemini:
 *
 *   1. Temporary errors (5xx/UNAVAILABLE, 429/RESOURCE_EXHAUSTED) while
 *      opening the stream / getting its first chunk: retry the primary model
 *      with bounded exponential backoff + jitter, up to GEMINI_MAX_ATTEMPTS
 *      attempts total; then try GEMINI_FALLBACK_MODEL once; if that ALSO
 *      fails (before producing output) with a temporary or location error,
 *      try Groq (GROQ_MODEL) once as the final emergency fallback.
 *   2. Location not supported (400 FAILED_PRECONDITION, see
 *      isGeminiLocationUnsupportedError): straight to Groq — no Gemini
 *      retries and no Gemini fallback model.
 *
 * Any other error (invalid key, malformed request, unknown model, other
 * 4xx, ...) at any step is thrown immediately — no retry and no fallback.
 *
 * Critically, this retry/fallback logic only ever applies BEFORE any output
 * has been produced. As soon as a model (primary, Gemini fallback, or Groq)
 * successfully yields its first chunk, this function commits to that
 * stream for the rest of the response — a failure partway through is
 * surfaced as a normal stream error, never a trigger to restart with
 * another model (which could duplicate or corrupt what's already been
 * streamed to the client).
 */
async function* streamWithGemini(prompt) {
  let lastErr;

  for (let attempt = 1; attempt <= GEMINI_MAX_ATTEMPTS; attempt++) {
    const iterator = streamGeminiModel(GEMINI_MODEL, prompt)[Symbol.asyncIterator]();
    let first;

    try {
      first = await iterator.next();
    } catch (err) {
      lastErr = err;

      if (
        isGeminiLocationUnsupportedError(err) ||
        !isRetryableGeminiError(err) ||
        attempt === GEMINI_MAX_ATTEMPTS
      ) {
        break;
      }

      const delay = withJitter(geminiRetryBaseDelayMs() * 2 ** (attempt - 1));
      console.warn(
        `[aiProvider] Gemini primary attempt ${attempt} failed with ${err.status || err.name}, retrying in ~${delay}ms...`,
      );
      await sleep(delay);
      continue;
    }

    // Primary model produced (or ended with) a result without erroring —
    // committed to it. No retry/fallback can happen past this point.
    if (!first.done) yield first.value;
    for await (const text of { [Symbol.asyncIterator]: () => iterator }) {
      yield text;
    }
    return;
  }

  if (isGeminiLocationUnsupportedError(lastErr)) {
    logGroqHandover(lastErr);
    yield* streamGroqCommitted(prompt);
    return;
  }

  if (!isRetryableGeminiError(lastErr)) {
    throw lastErr;
  }

  console.warn(
    `[aiProvider] Gemini primary exhausted retries, using fallback model ${GEMINI_FALLBACK_MODEL}`,
  );

  const fallbackIterator = streamGeminiModel(GEMINI_FALLBACK_MODEL, prompt)[Symbol.asyncIterator]();
  let fallbackFirst;

  try {
    fallbackFirst = await fallbackIterator.next();
  } catch (fallbackErr) {
    if (!shouldFallBackToGroq(fallbackErr)) {
      throw fallbackErr;
    }

    logGroqHandover(fallbackErr);
    yield* streamGroqCommitted(prompt);
    return;
  }

  console.warn("[aiProvider] Gemini fallback succeeded");

  if (!fallbackFirst.done) yield fallbackFirst.value;
  for await (const text of { [Symbol.asyncIterator]: () => fallbackIterator }) {
    yield text;
  }
}

// Streams the whole response from Groq (the last step — nothing after it).
async function* streamGroqCommitted(prompt) {
  const groqIterator = streamGroqModel(prompt)[Symbol.asyncIterator]();
  const groqFirst = await groqIterator.next();

  console.warn("[aiProvider] Groq succeeded");

  if (!groqFirst.done) yield groqFirst.value;
  for await (const text of { [Symbol.asyncIterator]: () => groqIterator }) {
    yield text;
  }
}

// The cloud part of the chain (Gemini → Gemini fallback → Groq), used after
// an Ollama provider failure or directly when AI_SKIP_OLLAMA is set. Any
// failure becomes a generic, user-safe AIProviderError; the real cause is
// logged.
async function generateWithCloudProviders(prompt) {
  try {
    const text = await generateWithGemini(prompt);
    return { text: text.trim(), provider: "gemini" };
  } catch (geminiErr) {
    console.error(
      `❌ [aiProvider] Gemini fallback also failed: ${geminiErr.name}: ${geminiErr.message}`,
    );
    throw new AIProviderError(
      "The AI service is temporarily unavailable. Please try again in a moment.",
    );
  }
}

async function* streamWithCloudProviders(prompt) {
  try {
    for await (const text of streamWithGemini(prompt)) {
      if (text) yield text;
    }
  } catch (geminiErr) {
    console.error(
      `❌ [aiProvider] Gemini streaming fallback also failed: ${geminiErr.name}: ${geminiErr.message}`,
    );
    throw new AIProviderError(
      "The AI service is temporarily unavailable. Please try again in a moment.",
    );
  }
}

/**
 * Generate a complete text response for `prompt`. Tries Ollama first
 * (unless AI_SKIP_OLLAMA is set); falls back to the Gemini chain only on a
 * provider-level Ollama failure (see isOllamaProviderError). Any other
 * error (e.g. a bug upstream in prompt construction) propagates unchanged —
 * it is never silently retried on a different provider.
 *
 * Returns { text, provider: "ollama" | "gemini" }.
 */
export async function generateText(prompt) {
  if (isOllamaSkipped()) return generateWithCloudProviders(prompt);

  try {
    const llm = getOllamaLLM();
    const response = await withTimeout(
      llm.invoke(prompt),
      OLLAMA_TIMEOUT_MS,
      "Ollama",
    );

    return { text: extractText(response).trim(), provider: "ollama" };
  } catch (err) {
    if (!isOllamaProviderError(err)) throw err;

    console.warn(
      `⚠️ [aiProvider] Ollama unavailable (${err.name}: ${err.message}) — falling back to Gemini.`,
    );

    return generateWithCloudProviders(prompt);
  }
}

/**
 * Stream a text response for `prompt` as an async generator of string
 * chunks. Tries Ollama first (unless AI_SKIP_OLLAMA is set). If Ollama
 * fails before producing even its first chunk (provider-level failure
 * only), falls back to streaming from the Gemini chain instead — the
 * caller sees one continuous stream either way.
 *
 * Once Ollama has successfully produced its first chunk, this commits to
 * Ollama for the rest of the response: a failure partway through a
 * response that already started is surfaced as a normal stream error, not
 * a fallback trigger — restarting with a different provider mid-answer
 * would duplicate or corrupt what the user has already seen.
 */
export async function* streamText(prompt) {
  if (isOllamaSkipped()) {
    yield* streamWithCloudProviders(prompt);
    return;
  }

  let iterator = null;
  let firstChunkText = "";

  try {
    const llm = getOllamaLLM();
    const stream = await withTimeout(
      llm.stream(prompt),
      OLLAMA_TIMEOUT_MS,
      "Ollama",
    );

    iterator = stream[Symbol.asyncIterator]();

    const first = await withTimeout(
      iterator.next(),
      OLLAMA_TIMEOUT_MS,
      "Ollama",
    );

    if (first.done) {
      iterator = null;
    } else {
      firstChunkText = extractText(first.value);
    }
  } catch (err) {
    if (!isOllamaProviderError(err)) throw err;

    console.warn(
      `⚠️ [aiProvider] Ollama unavailable before producing any output (${err.name}: ${err.message}) — falling back to Gemini streaming.`,
    );

    yield* streamWithCloudProviders(prompt);
    return;
  }

  // Ollama produced at least one chunk (or ended immediately with none) —
  // committed. Nothing below this point can trigger a Gemini fallback.
  if (firstChunkText) yield firstChunkText;

  if (iterator) {
    for await (const chunk of { [Symbol.asyncIterator]: () => iterator }) {
      const text = extractText(chunk);
      if (text) yield text;
    }
  }
}

export const getTextProviderConfig = () => ({
  ollamaModel: OLLAMA_MODEL,
  geminiModel: GEMINI_MODEL,
});

// ─────────────────────────────────────────────────────────────────────────
// Image/vision chat: NOT routed through this module.
//
// visionService.js keeps its own direct ChatOllama (llava:7b) integration,
// unchanged. Reasoning:
//   - Gemini's vision input shape (inline image bytes in the `contents`
//     array) is different enough from LangChain's HumanMessage image_url
//     content part that reusing generateText/streamText cleanly would mean
//     either bending this module's text-only API around image bytes, or
//     duplicating provider-selection logic in a second, image-aware form —
//     both riskier than the value it adds here.
//   - The task this module was added for explicitly allows deferring vision
//     fallback when the existing image pipeline is tightly coupled to
//     Ollama, rather than forcing a rewrite of the working LLaVA path.
//
// LIMITATION: if Ollama is unavailable, image chat currently has no
// fallback and will fail outright (same as before this change). Text chat
// (this module) does fall back correctly. Adding Gemini vision support
// would mean a small, separate addition to visionService.js — deliberately
// left out of this change to avoid touching the working image pipeline.

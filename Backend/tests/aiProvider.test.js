// Tests for the chat text-generation provider chain (services/aiProvider.js):
// Ollama → Gemini (retries) → Gemini fallback model → Groq.
//
// Fully offline: Ollama, Gemini and Groq are replaced by scripted fakes via
// setAIProviderOverridesForTesting, and retry delays are set to 0. Every
// call is recorded so tests can assert exactly which providers/models were
// tried, and in which order.
//
// Run: npm test   (from Backend/)
import { test, beforeEach, afterEach } from "node:test";
import assert from "node:assert/strict";

// Make sure no real credentials or settings from the shell leak in.
for (const key of ["GEMINI_API_KEY", "GROQ_API_KEY", "AI_SKIP_OLLAMA", "GEMINI_MODEL", "GEMINI_FALLBACK_MODEL", "GROQ_MODEL"]) {
  delete process.env[key];
}

const { generateText, streamText, setAIProviderOverridesForTesting } = await import(
  "../services/aiProvider.js"
);

const PRIMARY = "gemini-3.6-flash"; // GEMINI_MODEL default
const FALLBACK = "gemini-3.6-flash"; // GEMINI_FALLBACK_MODEL default

// ── Errors shaped like the real SDKs' ─────────────────────────────────────

// @google/genai throws ApiError with a numeric `status` and the JSON error
// body in the message.
const geminiError = (code, status, message) =>
  Object.assign(
    new Error(JSON.stringify({ error: { code, message, status } })),
    { name: "ApiError", status: code },
  );

const LOCATION = () =>
  geminiError(400, "FAILED_PRECONDITION", "User location is not supported for the API use.");
const QUOTA_429 = () =>
  geminiError(429, "RESOURCE_EXHAUSTED", "You exceeded your current quota.");
const UNAVAILABLE_503 = () =>
  geminiError(503, "UNAVAILABLE", "The model is overloaded. Please try again later.");

// Errors that must NOT fall back to Groq.
const NO_FALLBACK_ERRORS = {
  "400 malformed request (INVALID_ARGUMENT)": () =>
    geminiError(400, "INVALID_ARGUMENT", "Request contains an invalid argument."),
  "400 invalid API key": () =>
    geminiError(400, "INVALID_ARGUMENT", "API key not valid. Please pass a valid API key."),
  "401 unauthenticated": () =>
    geminiError(401, "UNAUTHENTICATED", "Request had invalid authentication credentials."),
  "403 permission denied": () =>
    geminiError(403, "PERMISSION_DENIED", "Method doesn't allow unregistered callers."),
  "404 unknown model": () =>
    geminiError(404, "NOT_FOUND", "models/gemini-unknown is not found for API version v1beta."),
  "400 FAILED_PRECONDITION for another reason": () =>
    geminiError(400, "FAILED_PRECONDITION", "Precondition check failed."),
  "400 location wording but not FAILED_PRECONDITION": () =>
    geminiError(400, "INVALID_ARGUMENT", "User location is not supported for the API use."),
};

// What a refused connection to Ollama looks like (ollama npm client).
const ollamaRefused = () =>
  Object.assign(new TypeError("fetch failed"), { cause: { code: "ECONNREFUSED" } });

// ── Scripted fakes ────────────────────────────────────────────────────────

let calls;

// Each `plan` entry is consumed by one call, in order:
//   { error }                       → the call fails
//   { chunks: [...], errorAfter? }  → stream these chunks (then fail)
//   { text }                        → non-streaming success
const fakeGemini = (plan) => ({
  models: {
    async generateContent({ model }) {
      calls.gemini.push(model);
      const step = plan.shift() ?? assert.fail("unexpected Gemini call");
      if (step.error) throw step.error;
      return { text: step.text };
    },
    async generateContentStream({ model }) {
      calls.gemini.push(model);
      const step = plan.shift() ?? assert.fail("unexpected Gemini call");
      if (step.error) throw step.error;
      return (async function* () {
        for (const chunk of step.chunks) yield { text: chunk };
        if (step.errorAfter) throw step.errorAfter;
      })();
    },
  },
});

const fakeGroq = (reply = "groq answer") => ({
  chat: {
    completions: {
      async create({ stream }) {
        calls.groq += 1;
        if (!stream) return { choices: [{ message: { content: reply } }] };
        return (async function* () {
          for (const piece of reply.split(" ")) {
            yield { choices: [{ delta: { content: `${piece} ` } }] };
          }
        })();
      },
    },
  },
});

// Ollama fake: `fail` makes every call a refused connection.
const fakeOllama = ({ fail = false, reply = "ollama answer" } = {}) => () => {
  calls.ollama += 1;
  return {
    async invoke() {
      if (fail) throw ollamaRefused();
      return { content: reply };
    },
    async stream() {
      if (fail) throw ollamaRefused();
      return (async function* () {
        yield { content: reply };
      })();
    },
  };
};

const configure = ({ gemini = [], groq = true, ollama = { fail: true } } = {}) =>
  setAIProviderOverridesForTesting({
    geminiClient: fakeGemini(gemini),
    groqClient: groq ? fakeGroq() : undefined,
    ollamaFactory: fakeOllama(ollama),
    retryBaseDelayMs: 0,
  });

const collect = async (stream) => {
  let text = "";
  for await (const chunk of stream) text += chunk;
  return text;
};

// Runs a stream, returning what was received before it failed (if it did).
const collectUntilError = async (stream) => {
  let text = "";
  try {
    for await (const chunk of stream) text += chunk;
    return { text, error: null };
  } catch (error) {
    return { text, error };
  }
};

beforeEach(() => {
  calls = { gemini: [], groq: 0, ollama: 0 };
  process.env.AI_SKIP_OLLAMA = "true"; // most tests exercise the cloud chain
  delete process.env.GROQ_API_KEY;
});

afterEach(() => {
  setAIProviderOverridesForTesting(null);
  delete process.env.AI_SKIP_OLLAMA;
});

// ── 1. Location error → Groq ──────────────────────────────────────────────

test("A1. streaming: Gemini 'user location not supported' goes straight to Groq (no Gemini retries)", async () => {
  configure({ gemini: [{ error: LOCATION() }] });

  const text = await collect(streamText("hi"));

  assert.equal(text, "groq answer ");
  assert.deepEqual(calls.gemini, [PRIMARY], "one Gemini call: no retries, no Gemini fallback model");
  assert.equal(calls.groq, 1);
});

test("A2. non-streaming: Gemini location error goes straight to Groq", async () => {
  configure({ gemini: [{ error: LOCATION() }] });

  const result = await generateText("hi");

  assert.equal(result.text, "groq answer");
  assert.deepEqual(calls.gemini, [PRIMARY]);
  assert.equal(calls.groq, 1);
});

test("A3. streaming: location error on the Gemini fallback model also goes to Groq", async () => {
  configure({
    gemini: [{ error: QUOTA_429() }, { error: QUOTA_429() }, { error: QUOTA_429() }, { error: LOCATION() }],
  });

  const text = await collect(streamText("hi"));

  assert.equal(text, "groq answer ");
  assert.deepEqual(calls.gemini, [PRIMARY, PRIMARY, PRIMARY, FALLBACK]);
  assert.equal(calls.groq, 1);
});

test("A4. location error with Groq NOT configured: generic error, no further calls", async () => {
  configure({ gemini: [{ error: LOCATION() }], groq: false });

  const { text, error } = await collectUntilError(streamText("hi"));

  assert.equal(text, "");
  assert.equal(error?.name, "AIProviderError");
  assert.match(error.message, /temporarily unavailable/);
  assert.deepEqual(calls.gemini, [PRIMARY]);
  assert.equal(calls.groq, 0);
});

// ── 2. Existing 429 / 5xx behavior (unchanged) ────────────────────────────

test("B1. streaming: 429 on every Gemini attempt + fallback model → Groq", async () => {
  configure({
    gemini: [{ error: QUOTA_429() }, { error: QUOTA_429() }, { error: QUOTA_429() }, { error: QUOTA_429() }],
  });

  const text = await collect(streamText("hi"));

  assert.equal(text, "groq answer ");
  assert.deepEqual(calls.gemini, [PRIMARY, PRIMARY, PRIMARY, FALLBACK], "3 attempts + fallback model");
  assert.equal(calls.groq, 1);
});

test("B2. non-streaming: 503 on every Gemini attempt + fallback model → Groq", async () => {
  configure({
    gemini: [{ error: UNAVAILABLE_503() }, { error: UNAVAILABLE_503() }, { error: UNAVAILABLE_503() }, { error: UNAVAILABLE_503() }],
  });

  const result = await generateText("hi");

  assert.equal(result.text, "groq answer");
  assert.deepEqual(calls.gemini, [PRIMARY, PRIMARY, PRIMARY, FALLBACK]);
  assert.equal(calls.groq, 1);
});

test("B3. streaming: 503 then success on retry → Gemini answers, Groq unused", async () => {
  configure({ gemini: [{ error: UNAVAILABLE_503() }, { chunks: ["gemini ", "answer"] }] });

  const text = await collect(streamText("hi"));

  assert.equal(text, "gemini answer");
  assert.deepEqual(calls.gemini, [PRIMARY, PRIMARY]);
  assert.equal(calls.groq, 0);
});

test("B4. non-streaming: 429 x3 then the Gemini fallback model succeeds → Groq unused", async () => {
  configure({
    gemini: [{ error: QUOTA_429() }, { error: QUOTA_429() }, { error: QUOTA_429() }, { text: "fallback answer" }],
  });

  const result = await generateText("hi");

  assert.equal(result.text, "fallback answer");
  assert.deepEqual(calls.gemini, [PRIMARY, PRIMARY, PRIMARY, FALLBACK]);
  assert.equal(calls.groq, 0);
});

// ── 3. Errors where fallback must NOT happen ──────────────────────────────

for (const [label, makeError] of Object.entries(NO_FALLBACK_ERRORS)) {
  test(`C. no Groq fallback (streaming and non-streaming): ${label}`, async () => {
    configure({ gemini: [{ error: makeError() }] });
    const streamed = await collectUntilError(streamText("hi"));

    assert.equal(streamed.text, "");
    assert.equal(streamed.error?.name, "AIProviderError");
    assert.deepEqual(calls.gemini, [PRIMARY], "failed immediately: no retry, no Gemini fallback model");
    assert.equal(calls.groq, 0, "Groq not tried");

    calls = { gemini: [], groq: 0, ollama: 0 };
    configure({ gemini: [{ error: makeError() }] });

    await assert.rejects(() => generateText("hi"), { name: "AIProviderError" });
    assert.deepEqual(calls.gemini, [PRIMARY]);
    assert.equal(calls.groq, 0);
  });
}

test("C2. no fallback once Gemini has started streaming (mid-stream failure)", async () => {
  configure({ gemini: [{ chunks: ["partial "], errorAfter: LOCATION() }] });

  const { text, error } = await collectUntilError(streamText("hi"));

  assert.equal(text, "partial ", "the already-sent text is not repeated or replaced");
  assert.equal(error?.name, "AIProviderError");
  assert.deepEqual(calls.gemini, [PRIMARY]);
  assert.equal(calls.groq, 0);
});

// ── 4. AI_SKIP_OLLAMA ─────────────────────────────────────────────────────

test("D1. AI_SKIP_OLLAMA=true: Ollama is never called (streaming and non-streaming)", async () => {
  configure({ gemini: [{ chunks: ["gemini"] }, { text: "gemini" }], ollama: { fail: false } });

  assert.equal(await collect(streamText("hi")), "gemini");
  assert.equal((await generateText("hi")).provider, "gemini");
  assert.equal(calls.ollama, 0);
});

test("D2. AI_SKIP_OLLAMA unset: Ollama is still tried first (existing behavior)", async () => {
  delete process.env.AI_SKIP_OLLAMA;
  configure({ ollama: { fail: false } });

  assert.equal(await collect(streamText("hi")), "ollama answer");
  const result = await generateText("hi");
  assert.equal(result.provider, "ollama");
  assert.equal(calls.ollama, 2);
  assert.deepEqual(calls.gemini, []);
});

test("D3. AI_SKIP_OLLAMA unset and Ollama unreachable: falls back to Gemini (existing behavior)", async () => {
  delete process.env.AI_SKIP_OLLAMA;
  configure({ gemini: [{ chunks: ["gemini answer"] }], ollama: { fail: true } });

  assert.equal(await collect(streamText("hi")), "gemini answer");
  assert.equal(calls.ollama, 1);
  assert.deepEqual(calls.gemini, [PRIMARY]);
});

test("D4. AI_SKIP_OLLAMA=false (or any non-true value) keeps Ollama", async () => {
  for (const value of ["false", "0", "no", ""]) {
    process.env.AI_SKIP_OLLAMA = value;
    calls = { gemini: [], groq: 0, ollama: 0 };
    configure({ ollama: { fail: false } });

    assert.equal((await generateText("hi")).provider, "ollama", `value "${value}"`);
    assert.equal(calls.ollama, 1);
  }
});

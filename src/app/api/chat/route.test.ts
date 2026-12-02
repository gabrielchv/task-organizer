import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Request shaping in the chat route.
 *
 * Three expensive steps run before any model call — authenticating, counting
 * against the rate limit, and buffering the body — and both the order between
 * them and the limits on the body are security properties, not implementation
 * detail. These tests drive those paths with fakes, so no Firebase, Gemini or
 * network is involved.
 */

const authenticate = vi.fn();
const consume = vi.fn();
const reachedModel = vi.fn();

vi.mock("@/lib/firebase/admin", () => ({
  authenticate: () => authenticate(),
  adminDb: () => ({}),
}));

vi.mock("@/lib/rate-limit", () => ({
  consumeRateLimit: () => consume(),
  POLICIES: {
    user: { limit: 30, windowMs: 60_000 },
    guest: { limit: 8, windowMs: 60_000 },
    userDaily: { limit: 500, windowMs: 86_400_000 },
    guestDaily: { limit: 40, windowMs: 86_400_000 },
  },
}));

vi.mock("@/lib/env", () => ({
  serverEnv: () => ({ GEMINI_API_KEY: "test", LOG_LEVEL: "silent", NODE_ENV: "test" }),
}));

const logError = vi.fn();
vi.mock("@/lib/logger", () => ({
  requestLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: logError, debug: vi.fn() }),
}));

// Anything past the guards lands here, which is enough to tell the two apart.
vi.mock("@/lib/ai/client", () => ({ genAI: reachedModel, DEFAULT_MODEL: "test" }));

const { POST, RequestError } = await import("./route");
const { MAX_JSON_BYTES } = await import("./protocol");

const ALLOWED = {
  allowed: true,
  remaining: 9,
  retryAfterSeconds: 0,
  state: { windowStart: 0, count: 1 },
};

function denied(retryAfterSeconds: number) {
  return {
    allowed: false,
    remaining: 0,
    retryAfterSeconds,
    state: { windowStart: 0, count: 9 },
  };
}

function chatRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

beforeEach(() => {
  authenticate.mockReset();
  authenticate.mockResolvedValue({ kind: "anonymous" });
  consume.mockReset();
  consume.mockResolvedValue(ALLOWED);
  reachedModel.mockReset();
  logError.mockReset();
});

describe("POST /api/chat ordering", () => {
  it("answers 429 before parsing a malformed body when the caller is over budget", async () => {
    consume.mockResolvedValueOnce(denied(12));

    // Invalid JSON: a parse-first implementation would answer 400 instead.
    const response = await POST(chatRequest("{not json"));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("12");
    await expect(response.json()).resolves.toEqual({
      error: { code: "rate_limited", message: "Too many requests" },
    });
  });

  it("authenticates before counting, so a signed-in caller is not billed as a guest", async () => {
    authenticate.mockResolvedValue({ kind: "user", uid: "user-1" });
    consume.mockResolvedValueOnce(denied(5));

    await POST(chatRequest("{not json"));

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(consume).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.invocationCallOrder[0]).toBeLessThan(
      consume.mock.invocationCallOrder[0]!,
    );
  });

  it("propagates a typed refusal unchanged", async () => {
    consume.mockRejectedValueOnce(new RequestError("rate_limited", 429, "stop", 3));

    const response = await POST(chatRequest("{not json"));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("3");
  });
});

describe("POST /api/chat body limits", () => {
  it("refuses an oversized body from its declared length", async () => {
    const response = await POST(
      chatRequest("{}", { "content-length": String(500 * 1024 * 1024) }),
    );

    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toEqual({
      error: { code: "payload_too_large", message: "request exceeds the size limit" },
    });
  });

  it("refuses a JSON body over the cap even with no declared length", async () => {
    const huge = JSON.stringify({ text: "a".repeat(MAX_JSON_BYTES + 1) });

    const response = await POST(
      new Request("http://localhost/api/chat", {
        method: "POST",
        headers: { "content-type": "application/json", "transfer-encoding": "chunked" },
        body: huge,
      }),
    );

    expect(response.status).toBe(413);
    expect(reachedModel).not.toHaveBeenCalled();
  });

  it("passes a legal body on to the model client", async () => {
    const response = await POST(
      chatRequest(JSON.stringify({ text: "oi", locale: "pt-BR" })),
    );

    expect(response.status).not.toBe(413);
    expect(reachedModel).toHaveBeenCalledTimes(1);
  });

  it("still rejects a body that is small but invalid", async () => {
    const response = await POST(
      chatRequest(JSON.stringify({ text: "oi", locale: "xx-XX" })),
    );

    expect(response.status).toBe(400);
    expect(reachedModel).not.toHaveBeenCalled();
  });

});

describe("POST /api/chat with a bad token", () => {
  it("answers 401 instead of silently treating the caller as a guest", async () => {
    authenticate.mockResolvedValue({ kind: "invalid" });

    const response = await POST(
      chatRequest(JSON.stringify({ text: "oi", locale: "pt-BR" })),
    );

    expect(response.status).toBe(401);
    expect(response.headers.get("www-authenticate")).toContain("invalid_token");
    await expect(response.json()).resolves.toEqual({
      error: {
        code: "invalid_token",
        message: "The session token is expired or invalid; sign in again.",
      },
    });
    // Nothing was spent: no rate-limit slot, no model call.
    expect(consume).not.toHaveBeenCalled();
    expect(reachedModel).not.toHaveBeenCalled();
  });
});

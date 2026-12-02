import { beforeEach, describe, expect, it, vi } from "vitest";

/**
 * Request ordering in the chat route.
 *
 * The route has three expensive steps — authenticating, counting against the
 * rate limit, and buffering the body — and the order between them is a security
 * property, not an implementation detail. These tests pin the order without any
 * Firebase, Gemini or network: the dependencies are replaced with fakes that
 * record what happened.
 */

const authenticate = vi.fn();
const enforce = vi.fn(async () => undefined);
const readBody = vi.fn(async () => {
  throw new Error("the body must not be read");
});

vi.mock("@/lib/firebase/admin", () => ({
  authenticate: () => authenticate(),
  adminDb: () => ({}),
}));

vi.mock("@/lib/rate-limit", () => ({
  consumeRateLimit: () => enforce(),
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

vi.mock("@/lib/logger", () => ({
  requestLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

// Anything below the guard should never be reached in these tests.
vi.mock("@/lib/ai/client", () => ({ genAI: readBody, DEFAULT_MODEL: "test" }));

const { POST, RequestError } = await import("./route");

function chatRequest(body: string, headers: Record<string, string> = {}): Request {
  return new Request("http://localhost/api/chat", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body,
  });
}

beforeEach(() => {
  authenticate.mockReset();
  enforce.mockReset();
  enforce.mockResolvedValue(undefined);
});

describe("POST /api/chat ordering", () => {
  it("refuses before parsing a malformed body when the caller is over budget", async () => {
    authenticate.mockResolvedValue(null);
    enforce.mockRejectedValueOnce(
      new RequestError("rate_limited", 429, "Too many requests", 12),
    );

    // Invalid JSON, so a parse-first implementation would answer 400.
    const response = await POST(chatRequest("{not json"));

    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("12");
    await expect(response.json()).resolves.toEqual({
      error: { code: "rate_limited", message: "Too many requests" },
    });
    expect(readBody).not.toHaveBeenCalled();
  });

  it("authenticates before counting, so a signed-in caller is not billed as a guest", async () => {
    authenticate.mockResolvedValue({ uid: "user-1" });
    enforce.mockRejectedValueOnce(new RequestError("rate_limited", 429, "stop here"));

    await POST(chatRequest("{not json"));

    expect(authenticate).toHaveBeenCalledTimes(1);
    expect(enforce).toHaveBeenCalledTimes(1);
    expect(authenticate.mock.invocationCallOrder[0]).toBeLessThan(
      enforce.mock.invocationCallOrder[0]!,
    );
  });
});

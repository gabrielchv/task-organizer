import { act, renderHook } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getDictionary } from "@/i18n";
import { ChatRequestError } from "../api";
import { useChat } from "./useChat";

/**
 * The client half of the expired-token fix.
 *
 * The server used to answer a stale ID token exactly as it answers "no token at
 * all", so the change was applied in memory and never persisted. Now it returns
 * 401 `invalid_token` and the hook refreshes once and retries. These tests pin
 * that retry to a single extra attempt, with a forced refresh.
 */

const streamChat = vi.fn();

vi.mock("../api", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../api")>()),
  streamChat: (...args: unknown[]) => streamChat(...args),
}));

const dictionary = getDictionary("en-US");

async function* events(...list: Array<Record<string, unknown>>) {
  for (const event of list) yield event;
}

function setup() {
  const getIdToken = vi.fn(async (_force?: boolean) => "token");
  const showToast = vi.fn();
  const onGuestTasks = vi.fn();

  const { result } = renderHook(() =>
    useChat({
      locale: "en-US",
      dictionary,
      getIdToken,
      isSignedIn: true,
      tasksRef: { current: [] },
      onGuestTasks,
      showToast,
    }),
  );

  return { result, getIdToken, showToast, onGuestTasks };
}

beforeEach(() => {
  streamChat.mockReset();
});

describe("useChat token refresh", () => {
  it("retries once, with a forced refresh, after invalid_token", async () => {
    streamChat
      .mockImplementationOnce(() => {
        throw new ChatRequestError(401, "invalid_token", "expired");
      })
      .mockImplementationOnce(() =>
        events({ type: "text", delta: "Olá!" }, { type: "done", text: "Olá!" }),
      );

    const { result, getIdToken, showToast } = setup();

    await act(async () => {
      await result.current.send("oi");
    });

    expect(streamChat).toHaveBeenCalledTimes(2);
    // First attempt reuses the cached token, the retry forces a new one.
    expect(getIdToken).toHaveBeenNthCalledWith(1, false);
    expect(getIdToken).toHaveBeenNthCalledWith(2, true);
    expect(showToast).not.toHaveBeenCalled();

    const last = result.current.messages.at(-1);
    expect(last?.content).toBe("Olá!");
    expect(last?.failed).toBeFalsy();
  });

  it("gives up after the retry and reports it, instead of looping", async () => {
    streamChat.mockImplementation(() => {
      throw new ChatRequestError(401, "invalid_token", "still expired");
    });

    const { result, getIdToken, showToast } = setup();

    await act(async () => {
      await result.current.send("oi");
    });

    expect(streamChat).toHaveBeenCalledTimes(2);
    expect(getIdToken).toHaveBeenCalledTimes(2);
    expect(showToast).toHaveBeenCalledTimes(1);
    expect(result.current.messages.at(-1)?.failed).toBe(true);
  });

  it("does not retry for an ordinary failure", async () => {
    streamChat.mockImplementation(() => {
      throw new ChatRequestError(429, "rate_limited", "slow down");
    });

    const { result, getIdToken } = setup();

    await act(async () => {
      await result.current.send("oi");
    });

    expect(streamChat).toHaveBeenCalledTimes(1);
    expect(getIdToken).toHaveBeenCalledTimes(1);
  });
});

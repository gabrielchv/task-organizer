import { describe, expect, it, vi } from "vitest";
import type { AgentEvent } from "@/lib/ai/agent";
import type { TaskSession } from "@/features/tasks/session";
import { streamResponse } from "./stream";

/**
 * Connection lifetime of the SSE body.
 *
 * Two properties are tested here that a browser test would miss: the stream
 * sends keepalive frames while the model is quiet, and a client that goes away
 * does not turn into an unhandled rejection on the server.
 */

function session(changed = false): TaskSession {
  return {
    tasks: [],
    changed,
    operations: [],
  } as unknown as TaskSession;
}

function stream(events: AgentEvent[], options: { heartbeatMs?: number } = {}) {
  async function* run() {
    for (const event of events) yield event;
  }

  const persist = vi.fn(async () => undefined);
  const body = streamResponse({
    run: run(),
    session: session(),
    persist,
    isGuest: false,
    onError: vi.fn(),
    ...options,
  });

  return { body, persist };
}

async function readAll(body: ReadableStream<Uint8Array>): Promise<string> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let text = "";
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    text += decoder.decode(value, { stream: true });
  }
  return text;
}

describe("streamResponse", () => {
  it("frames agent events as SSE data", async () => {
    const { body, persist } = stream([
      { type: "text", delta: "Olá" },
      { type: "done", text: "Olá" },
    ]);

    const text = await readAll(body);

    expect(text).toContain('data: {"type":"text","delta":"Olá"}');
    expect(text).toContain('data: {"type":"done","text":"Olá"}');
    expect(persist).toHaveBeenCalledTimes(1);
  });

  it("sends keepalive comments while the model is quiet", async () => {
    // The generator pauses before its first event; the stream must not be
    // silent for that whole window.
    async function* slow(): AsyncGenerator<AgentEvent> {
      await new Promise((resolve) => setTimeout(resolve, 60));
      yield { type: "done", text: "done" };
    }

    const body = streamResponse({
      run: slow(),
      session: session(),
      persist: async () => undefined,
      isGuest: false,
      onError: vi.fn(),
      heartbeatMs: 10,
    });

    const text = await readAll(body);

    expect(text.match(/: ping/g)?.length ?? 0).toBeGreaterThanOrEqual(2);
    expect(text).toContain('data: {"type":"done","text":"done"}');
  });

  it("turns a generator failure into one error frame and closes", async () => {
    async function* failing(): AsyncGenerator<AgentEvent> {
      yield { type: "text", delta: "partial" };
      throw new Error("model exploded");
    }

    const onError = vi.fn();
    const body = streamResponse({
      run: failing(),
      session: session(),
      persist: async () => undefined,
      isGuest: false,
      onError,
    });

    const text = await readAll(body);

    expect(onError).toHaveBeenCalledTimes(1);
    expect(text).toContain('"type":"error"');
    expect(text).toContain('"code":"upstream_error"');
  });

  it("survives a client that disconnects mid-stream", async () => {
    async function* endless(): AsyncGenerator<AgentEvent> {
      for (let i = 0; i < 1000; i += 1) {
        yield { type: "text", delta: `${i}` };
        await new Promise((resolve) => setTimeout(resolve, 1));
      }
    }

    const body = streamResponse({
      run: endless(),
      session: session(),
      persist: async () => undefined,
      isGuest: false,
      onError: vi.fn(),
      heartbeatMs: 5,
    });

    const reader = body.getReader();
    await reader.read();
    // The tab closes here.
    await reader.cancel();

    // Give the loop time to notice and settle; an unhandled rejection would
    // fail the run rather than this assertion.
    await new Promise((resolve) => setTimeout(resolve, 50));
    expect(true).toBe(true);
  });
});

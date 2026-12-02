import type { AgentEvent } from "@/lib/ai/agent";
import { TRANSCRIPTION_TOOL_NAME } from "@/lib/ai/transcription";
import type { TaskSession } from "@/features/tasks/session";
import { encodeEvent, type ChatStreamEvent } from "./protocol";

/**
 * Turns the agent's event generator into the SSE body of a response.
 *
 * Kept out of the route so it can be driven directly by tests, and because the
 * two concerns it owns — framing and connection lifetime — have nothing to do
 * with routing, authentication or the model.
 */

export interface StreamOptions {
  run: AsyncGenerator<AgentEvent>;
  session: TaskSession;
  persist: () => Promise<void>;
  isGuest: boolean;
  onError: (error: unknown) => void;
  /** Keepalive period. Overridable so tests do not wait fifteen seconds. */
  heartbeatMs?: number;
}

/**
 * How often an idle stream sends a comment frame.
 *
 * A turn can sit for several seconds before the first token — one model call
 * and up to six tool calls — and an SSE response that sends nothing in that
 * window is a candidate for an intermediary to time out and close. A comment
 * line (`:` ...) is part of the SSE grammar and is ignored by `EventSource`,
 * so the connection stays warm without the client seeing anything.
 */
export const HEARTBEAT_MS = 15_000;

export function streamResponse({
  run,
  session,
  persist,
  isGuest,
  onError,
  heartbeatMs = HEARTBEAT_MS,
}: StreamOptions): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let finished = false;
  let stopHeartbeat = () => {};

  return new ReadableStream<Uint8Array>({
    start(controller) {

      /**
       * Enqueues one chunk. Returns false once the stream is gone — a client
       * that closed the tab makes `enqueue` throw, and the previous version had
       * no defence: the throw escaped the loop, the `catch` tried to send an
       * error frame into the same dead controller, and that threw again, so
       * every disconnect surfaced as an unhandled rejection.
       */
      const write = (chunk: string): boolean => {
        if (finished) return false;
        try {
          controller.enqueue(encoder.encode(chunk));
          return true;
        } catch {
          finished = true;
          return false;
        }
      };

      const send = (event: ChatStreamEvent) => write(encodeEvent(event));

      const heartbeat = setInterval(() => {
        if (!write(": ping\n\n")) clearInterval(heartbeat);
      }, heartbeatMs);
      stopHeartbeat = () => clearInterval(heartbeat);

      void (async () => {
        try {
          for await (const event of run) {
            switch (event.type) {
              case "text":
                send({ type: "text", delta: event.delta });
                break;
              case "tool_call":
                if (event.name === TRANSCRIPTION_TOOL_NAME) {
                  const text = event.args["text"];
                  if (typeof text === "string") send({ type: "transcription", text });
                }
                break;
              case "tool_result":
                send({ type: "tool", name: event.name, ok: event.ok });
                break;
              case "done":
                await persist();
                // A signed-in client receives the change through its Firestore
                // listener; a guest has no listener, so it gets the list here
                // and writes it to localStorage itself.
                if (isGuest && session.changed) {
                  send({ type: "tasks", tasks: [...session.tasks] });
                }
                send({ type: "done", text: event.text });
                break;
            }
          }
        } catch (error) {
          onError(error);
          send({
            type: "error",
            code: "upstream_error",
            message: "The assistant could not finish that request.",
          });
        } finally {
          stopHeartbeat();
          if (!finished) {
            finished = true;
            try {
              controller.close();
            } catch {
              // Already closed by the client.
            }
          }
        }
      })();
    },

    /**
     * The client went away. Stop the heartbeat immediately instead of waiting
     * for the next tick to discover it.
     */
    cancel() {
      // The client went away. Stop pinging now rather than at the next tick;
      // the loop notices on its next write and exits.
      finished = true;
      stopHeartbeat();
    },
  });
}

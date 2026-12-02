import { describe, expect, it } from "vitest";
import type { Firestore } from "firebase-admin/firestore";
import { consumeRateLimitWindows, POLICIES } from "./rate-limit";

/**
 * The combined burst + daily limit.
 *
 * These tests use an in-memory stand-in for a Firestore transaction so the
 * arithmetic and the write count are both observable. The properties that
 * matter: one transaction per request, both counters moving together, and the
 * wait being whichever window actually refused.
 */

const T0 = 1_000_000;

interface Doc {
  [key: string]: unknown;
}

function fakeDb(initial: Doc = {}) {
  const state: { doc: Doc | undefined } = {
    doc: Object.keys(initial).length ? { ...initial } : undefined,
  };
  const writes: Doc[] = [];
  const transactions = { count: 0 };

  const db = {
    collection: () => ({
      doc: () => ({}),
    }),
    runTransaction: async <T>(fn: (tx: unknown) => Promise<T>): Promise<T> => {
      transactions.count += 1;
      const tx = {
        get: async () => ({
          data: () => (state.doc ? { ...state.doc } : undefined),
        }),
        set: (_ref: unknown, value: Doc) => {
          state.doc = { ...value };
          writes.push(value);
        },
      };
      return fn(tx);
    },
  };

  return { db: db as unknown as Firestore, state, writes, transactions };
}

const windows = { minute: POLICIES.guest, day: POLICIES.guestDaily };

describe("consumeRateLimitWindows", () => {
  it("counts one request against both windows in a single transaction", async () => {
    const h = fakeDb();

    const decision = await consumeRateLimitWindows(h.db, "k", windows, T0);

    expect(decision.allowed).toBe(true);
    expect(decision.minute.state.count).toBe(1);
    expect(decision.day.state.count).toBe(1);
    expect(h.transactions.count).toBe(1);
    expect(h.writes).toHaveLength(1);
    expect(h.state.doc).toMatchObject({ minuteCount: 1, dayCount: 1 });
  });

  it("does not write when either window refuses", async () => {
    const h = fakeDb({
      minuteStart: T0,
      minuteCount: POLICIES.guest.limit,
      dayStart: T0,
      dayCount: 1,
    });

    const decision = await consumeRateLimitWindows(h.db, "k", windows, T0 + 1_000);

    expect(decision.allowed).toBe(false);
    expect(decision.limitedBy).toBe("minute");
    expect(h.writes).toHaveLength(0);
  });

  it("reports the longer wait when the daily window refuses", async () => {
    const h = fakeDb({
      minuteStart: T0,
      minuteCount: 0,
      dayStart: T0,
      dayCount: POLICIES.guestDaily.limit,
    });

    const decision = await consumeRateLimitWindows(h.db, "k", windows, T0 + 60_000);

    expect(decision.allowed).toBe(false);
    expect(decision.limitedBy).toBe("day");
    // The daily window has hours left, the minute window has none: telling the
    // caller to retry in a minute would just earn another 429.
    expect(decision.retryAfterSeconds).toBeGreaterThan(3_600);
  });

  it("keeps the counters independent across their own windows", async () => {
    const h = fakeDb({
      minuteStart: T0,
      minuteCount: POLICIES.guest.limit,
      dayStart: T0 - POLICIES.guestDaily.windowMs,
      dayCount: POLICIES.guestDaily.limit,
    });

    // A day later: both windows have elapsed.
    const decision = await consumeRateLimitWindows(
      h.db,
      "k",
      windows,
      T0 + POLICIES.guestDaily.windowMs,
    );

    expect(decision.allowed).toBe(true);
    expect(decision.minute.state.count).toBe(1);
    expect(decision.day.state.count).toBe(1);
  });

  it("makes exactly one transaction regardless of outcome", async () => {
    const allowed = fakeDb();
    await consumeRateLimitWindows(allowed.db, "k", windows, T0);

    const denied = fakeDb({ minuteStart: T0, minuteCount: 99, dayStart: T0, dayCount: 99 });
    await consumeRateLimitWindows(denied.db, "k", windows, T0);

    expect(allowed.transactions.count).toBe(1);
    expect(denied.transactions.count).toBe(1);
  });
});

# 6. The request boundary: identity, budget, then body

Date: 2026-12-02
Status: Accepted

## Context

`POST /api/chat` is the only route that spends money per request. Three things
then cost real work — verifying who the caller is, counting the request against
their budget, and buffering the body — and the original order was body,
identity, budget:

```ts
const { body, audio } = await readRequest(request);  // up to 10MB, or unbounded
const user = await authenticate(request);
await enforceRateLimit(user?.uid, request);
```

So a caller with no token, or one already over their limit, still made the
server allocate and parse a payload on every request before being refused. The
limit that exists to bound that work ran after it.

A second problem sat next to it. An ID token that the Auth service rejected was
folded into "anonymous": `authenticate` returned `null` for both. A signed-in
user whose token had quietly expired was served as a guest — their list came
from the request body instead of Firestore, the assistant's edits were applied
in memory, and persistence was skipped because there was no uid. The reply
looked normal and the change was lost.

Third, the SSE body had no keepalive. A turn makes one model call and up to six
tool calls; when nothing is emitted for long enough, an intermediary may close
the connection, and the client sees a truncated answer with no error.

## Decision

- **Order is identity → budget → body.** `authenticate` and `enforceRateLimit`
  run before `readRequest`. A request that will be refused costs a header read
  and one database transaction.
- **Refusals are typed and distinguishable.** `authenticate` returns
  `anonymous | user | invalid`. `invalid` becomes `401 invalid_token` with
  `WWW-Authenticate: Bearer error="invalid_token"`, and the client refreshes the
  token and retries **once**. A second failure surfaces to the user instead of
  looping.
- **The body is bounded before it is parsed.** `Content-Length` over
  `MAX_REQUEST_BYTES` is refused with `413` without reading it; JSON is checked
  against `MAX_JSON_BYTES` after reading and before `JSON.parse`, because a
  chunked request can omit the declared length.
- **The stream keeps itself alive** with an SSE comment every 15 s, and every
  write is guarded: a client that disconnects sets a flag rather than making
  `enqueue` throw into a `catch` that would throw again.
- **Both rate-limit windows are one transaction.** A burst window and a daily
  window used to be two sequential transactions on two documents; a failure
  between them left the counters disagreeing, and every request paid two round
  trips. The wait returned is the longer of the two refusals, because telling a
  caller to retry in a minute when their day is spent just earns a second 429.

## Consequences

- Guest requests on a cold instance no longer buffer a body first; the refusal
  paths are cheap.
- The client has one more failure mode to handle (`invalid_token`), and it
  handles it in one place: `useChat` retries with `getIdToken(true)`.
- `readRequest` still calls `formData()`, which buffers a multipart body whole.
  The declared length catches the ordinary case; a chunked upload without one is
  bounded by the platform's request limit, not by this code. Worth stating
  plainly rather than claiming a cap that is not enforced.
- The heartbeat interval is injectable so the stream can be tested in
  milliseconds instead of fifteen seconds.

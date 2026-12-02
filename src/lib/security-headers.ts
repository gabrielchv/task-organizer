/**
 * Response headers, as a pure function of the build's public configuration.
 *
 * Kept out of `next.config.ts` so the policy can be read, tested and diffed
 * without running a build. `next.config.ts` is configuration, not something a
 * test can assert on.
 *
 * The previous set covered framing, sniffing, referrer and permissions but left
 * out `Content-Security-Policy` entirely, so any injected script had the run of
 * the page. A full nonce-based policy would need the nonce threaded through the
 * proxy on every request; this is the part that can be stated statically and
 * cannot break the framework's own inline bootstrap:
 *
 *  - `script-src` keeps `'unsafe-inline'` because Next emits inline bootstrap
 *    script. That weakens it against injected inline script, but it still
 *    refuses *third-party* script from any origin not listed, which is the
 *    attack a stolen dependency or an injected `<script src>` needs.
 *  - `connect-src` allows the Firebase and Google APIs the client calls
 *    directly, and nothing else.
 *  - `object-src`, `base-uri` and `form-action` are the directives that cost
 *    nothing and close real holes.
 */

export interface HeaderOptions {
  production: boolean;
  /** Origin of the Vosk model bucket, if one is configured. */
  voskOrigin?: string | undefined;
}

/** Origins the browser talks to directly for auth, Firestore and Google APIs. */
const GOOGLE_ORIGINS = [
  "https://accounts.google.com",
  "https://apis.google.com",
  "https://www.gstatic.com",
  "https://securetoken.googleapis.com",
  "https://identitytoolkit.googleapis.com",
  "https://firestore.googleapis.com",
  "https://*.firebaseio.com",
  "https://*.googleapis.com",
];

function originOf(url: string | undefined): string | null {
  if (!url) return null;
  try {
    return new URL(url).origin;
  } catch {
    return null;
  }
}

export function contentSecurityPolicy({
  production,
  voskOrigin,
}: HeaderOptions): string {
  const vosk = originOf(voskOrigin);
  const google = [...GOOGLE_ORIGINS, vosk].filter(
    (value): value is string => value !== null,
  );

  const directives: Array<[string, string[]]> = [
    ["default-src", ["'self'"]],
    [
      "script-src",
      [
        "'self'",
        "'unsafe-inline'",
        // WebAssembly for the on-device recogniser.
        "'wasm-unsafe-eval'",
        ...google,
      ],
    ],
    ["style-src", ["'self'", "'unsafe-inline'"]],
    ["img-src", ["'self'", "data:", "blob:", "https:"]],
    ["font-src", ["'self'", "data:"]],
    ["media-src", ["'self'", "blob:"]],
    ["worker-src", ["'self'", "blob:"]],
    ["connect-src", ["'self'", ...google]],
    ["frame-src", ["'self'", "https://*.firebaseapp.com", "https://accounts.google.com"]],
    ["object-src", ["'none'"]],
    ["base-uri", ["'self'"]],
    ["form-action", ["'self'"]],
    ["frame-ancestors", ["'none'"]],
  ];

  if (production) directives.push(["upgrade-insecure-requests", []]);

  return directives
    .map(([name, values]) => (values.length ? `${name} ${values.join(" ")}` : name))
    .join("; ");
}

export function securityHeaders(options: HeaderOptions): Array<{
  key: string;
  value: string;
}> {
  const headers = [
    { key: "Content-Security-Policy", value: contentSecurityPolicy(options) },
    // Redundant with `frame-ancestors` for modern browsers, kept for older ones.
    { key: "X-Frame-Options", value: "DENY" },
    { key: "X-Content-Type-Options", value: "nosniff" },
    { key: "Referrer-Policy", value: "strict-origin-when-cross-origin" },
    { key: "Cross-Origin-Opener-Policy", value: "same-origin" },
    { key: "Cross-Origin-Resource-Policy", value: "same-origin" },
    { key: "X-Permitted-Cross-Domain-Policies", value: "none" },
    {
      key: "Permissions-Policy",
      // The microphone is the app: it must stay available to this origin only.
      value: "camera=(), geolocation=(), microphone=(self), payment=()",
    },
  ];

  if (options.production) {
    // Only in production: pinning HSTS against a local http:// origin makes the
    // browser refuse to talk to it again.
    headers.push({
      key: "Strict-Transport-Security",
      value: "max-age=63072000; includeSubDomains",
    });
  }

  return headers;
}

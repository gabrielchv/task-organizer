import { describe, expect, it } from "vitest";
import { contentSecurityPolicy, securityHeaders } from "./security-headers";

function directives(policy: string): Map<string, string> {
  return new Map(
    policy.split(";").map((part) => {
      const [name, ...rest] = part.trim().split(/\s+/);
      return [name!, rest.join(" ")];
    }),
  );
}

describe("contentSecurityPolicy", () => {
  const policy = contentSecurityPolicy({ production: true });
  const map = directives(policy);

  it("closes the directives that need no nonce", () => {
    expect(map.get("object-src")).toBe("'none'");
    expect(map.get("base-uri")).toBe("'self'");
    expect(map.get("form-action")).toBe("'self'");
    expect(map.get("frame-ancestors")).toBe("'none'");
  });

  it("does not allow arbitrary script origins", () => {
    const sources = map.get("script-src")!.split(/\s+/);
    expect(sources).toContain("'self'");
    // No bare wildcard and no scheme wildcard; `https://*.googleapis.com` is a
    // subdomain wildcard on a named domain and is fine.
    expect(sources).not.toContain("*");
    expect(sources).not.toContain("https:");
    expect(sources).not.toContain("data:");
    for (const source of sources) {
      if (source.startsWith("https://")) {
        expect(source, source).toMatch(/^https:\/\/(\*\.)?[a-z0-9.-]+\.[a-z]{2,}$/);
      }
    }
  });

  it("allows the Firebase and Google origins the client calls", () => {
    expect(map.get("connect-src")).toContain("https://firestore.googleapis.com");
    expect(map.get("connect-src")).toContain("https://securetoken.googleapis.com");
    expect(map.get("frame-src")).toContain("https://accounts.google.com");
  });

  it("adds the Vosk bucket origin when one is configured", () => {
    const withVosk = directives(
      contentSecurityPolicy({
        production: true,
        voskOrigin: "https://storage.googleapis.com/aurora-vosk/models/",
      }),
    );
    // The origin, not the full URL: a path in a CSP source is not a thing.
    expect(withVosk.get("script-src")).toContain("https://storage.googleapis.com");
    expect(withVosk.get("script-src")).not.toContain("/aurora-vosk");
  });

  it("ignores a malformed bucket URL rather than emitting it", () => {
    expect(
      contentSecurityPolicy({ production: true, voskOrigin: "not a url" }),
    ).not.toContain("not a url");
  });

  it("upgrades insecure requests in production only", () => {
    expect(policy).toContain("upgrade-insecure-requests");
    expect(contentSecurityPolicy({ production: false })).not.toContain(
      "upgrade-insecure-requests",
    );
  });
});

describe("securityHeaders", () => {
  const keys = securityHeaders({ production: true }).map((header) => header.key);

  it("sends a policy and the framing/sniffing guards", () => {
    expect(keys).toContain("Content-Security-Policy");
    expect(keys).toContain("X-Frame-Options");
    expect(keys).toContain("X-Content-Type-Options");
    expect(keys).toContain("Cross-Origin-Opener-Policy");
    expect(keys).toContain("Cross-Origin-Resource-Policy");
  });

  it("pins HSTS in production and not in development", () => {
    expect(keys).toContain("Strict-Transport-Security");
    expect(
      securityHeaders({ production: false }).map((header) => header.key),
    ).not.toContain("Strict-Transport-Security");
  });

  it("keeps the microphone available to this origin", () => {
    const permissions = securityHeaders({ production: true }).find(
      (header) => header.key === "Permissions-Policy",
    );
    expect(permissions?.value).toContain("microphone=(self)");
    expect(permissions?.value).not.toContain("microphone=()");
  });
});

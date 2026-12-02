import { cert, getApps, initializeApp, applicationDefault } from "firebase-admin/app";
import { getAuth } from "firebase-admin/auth";
import { getFirestore } from "firebase-admin/firestore";
import { isEmulated, serverEnv } from "@/lib/env";

const APP_NAME = "task-helper-admin";

function adminApp() {
  const existing = getApps().find((app) => app.name === APP_NAME);
  if (existing) return existing;

  const { FIREBASE_SERVICE_ACCOUNT } = serverEnv();

  // Against the emulators there is no service account to load, and the SDK
  // accepts unauthenticated calls once FIRESTORE_EMULATOR_HOST is set.
  if (!FIREBASE_SERVICE_ACCOUNT) {
    if (!isEmulated()) {
      throw new Error(
        "FIREBASE_SERVICE_ACCOUNT is required outside the emulators; " +
          "without it the server cannot verify ID tokens.",
      );
    }
    return initializeApp(
      {
        credential: applicationDefault(),
        projectId: process.env.GCLOUD_PROJECT ?? "task-helper-test",
      },
      APP_NAME,
    );
  }

  let parsed: Record<string, unknown>;
  try {
    parsed = JSON.parse(FIREBASE_SERVICE_ACCOUNT) as Record<string, unknown>;
  } catch {
    throw new Error("FIREBASE_SERVICE_ACCOUNT is not valid JSON");
  }

  return initializeApp({ credential: cert(parsed) }, APP_NAME);
}

export function adminAuth() {
  return getAuth(adminApp());
}

/**
 * The Firestore handle for the server.
 *
 * This used to be `getFirestore(getApp(APP_NAME) ?? adminApp())`, and the `??`
 * never fired: firebase-admin's `getApp(name)` *throws* `app/no-app` when the
 * named app has not been initialised — it does not return undefined. So
 * `adminDb()` threw on any instance where `adminApp()` had not yet run.
 *
 * That was reachable, not theoretical: a guest request (`authenticate` returns
 * early on a missing header, so `adminAuth()` never initialises the app) went
 * straight to `enforceRateLimit`, which calls `adminDb()`. Every anonymous
 * request on a cold Cloud Run instance returned 500 until a signed-in request
 * happened to warm that instance.
 */
export function adminDb() {
  return getFirestore(adminApp());
}

/**
 * Who the caller is.
 *
 * `invalid` is a distinct outcome from `anonymous`. Collapsing the two — the
 * previous behaviour — meant a signed-in user whose ID token had expired was
 * silently treated as a guest: their task list was taken from the request body
 * instead of Firestore, their edits were applied in memory, and `persist` was
 * skipped because there was no uid. The client saw a normal reply and lost the
 * change, with nothing in the response to say why.
 *
 * Telling the two apart lets the client refresh its token and retry once.
 */
export type Authentication =
  | { kind: "anonymous" }
  | { kind: "user"; uid: string }
  | { kind: "invalid" };

/**
 * Resolves the caller from an `Authorization: Bearer <Firebase ID token>`
 * header.
 *
 * A missing or empty header is anonymous; a header carrying a token that the
 * Auth service rejects is `invalid`.
 */
export async function authenticate(request: Request): Promise<Authentication> {
  const header = request.headers.get("authorization");
  if (!header?.startsWith("Bearer ")) return { kind: "anonymous" };

  const token = header.slice("Bearer ".length).trim();
  if (!token) return { kind: "anonymous" };

  try {
    const decoded = await adminAuth().verifyIdToken(token);
    return { kind: "user", uid: decoded.uid };
  } catch {
    return { kind: "invalid" };
  }
}

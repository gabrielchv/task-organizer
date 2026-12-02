import { normalizeCategory } from "./categories";
import { DUE_PATTERN, MAX_TITLE_LENGTH } from "./operations";
import type { Task } from "./types";

const EPOCH = new Date(0).toISOString();

/** A timestamp Firestore handed back, or a hand-edited string: keep only the former. */
function isoOr(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? undefined : value;
}

/**
 * Builds a `Task` from a stored document.
 *
 * Documents written before this rewrite carry no timestamps and hold localized
 * free-text categories, and a document can also be edited by hand in the
 * console, so every field is coerced rather than trusted. Shared by the server
 * repository and the browser's realtime listener so the two cannot disagree.
 */
export function toTask(id: string, data: Record<string, unknown>): Task {
  const rawDate = data["date"];
  const date = typeof rawDate === "string" && DUE_PATTERN.test(rawDate) ? rawDate : null;

  const createdAt = isoOr(data["createdAt"]);
  const updatedAt = isoOr(data["updatedAt"]);

  // The title is trimmed and clamped here, not only on write.
  //
  // This function is the boundary between a document that could have been
  // edited in the console, or written by an older version of the app, and every
  // consumer: the list, the export, and the system instruction where the whole
  // task list is handed to the model. A 40 KB title in that prompt costs tokens
  // on every turn and is not something any UI produced.
  const rawTitle = typeof data["title"] === "string" ? data["title"] : "";
  const title = rawTitle.trim().slice(0, MAX_TITLE_LENGTH);

  return {
    id,
    title,
    status: data["status"] === "completed" ? "completed" : "pending",
    category: normalizeCategory(data["category"]),
    date,
    createdAt: createdAt ?? EPOCH,
    updatedAt: updatedAt ?? createdAt ?? EPOCH,
  };
}

/** Firestore fields for a task; the id lives in the document path. */
export function toDocument(task: Task): Record<string, unknown> {
  const { id: _id, ...fields } = task;
  return fields;
}

import { FieldPath, type Firestore } from "firebase-admin/firestore";
import { MAX_TASKS_PER_USER } from "@/features/tasks/reducer";
import { toDocument, toTask } from "@/features/tasks/mapping";
import type { AppliedOperation } from "@/features/tasks/session";
import type { Task } from "@/features/tasks/types";
import { logger } from "@/lib/logger";

/**
 * One more than the reducer will ever hold, so an over-cap list can be
 * detected rather than silently truncated.
 */
const TASKS_LIMIT = MAX_TASKS_PER_USER + 1;

function tasksCollection(db: Firestore, uid: string) {
  return db.collection("users").doc(uid).collection("tasks");
}

/**
 * Reads the caller's tasks, in a deterministic order.
 *
 * Two deliberate choices:
 *
 *  - **Ordered by document id, not by `createdAt`.** A Firestore `orderBy`
 *    excludes documents that lack the field, and tasks written before the
 *    rewrite carry no timestamps — ordering by `createdAt` would have made them
 *    invisible to the assistant, which then keeps a different list from the one
 *    the user sees. The document id always exists.
 *  - **Capped at the reducer's own limit.** The app cannot create more than
 *    `MAX_TASKS_PER_USER` tasks, so a longer list can only come from the
 *    console or an older client. Reading one extra row makes that visible in
 *    the log instead of silently dropping the tail.
 */
export async function readTasks(db: Firestore, uid: string): Promise<Task[]> {
  const snapshot = await tasksCollection(db, uid)
    .orderBy(FieldPath.documentId())
    .limit(TASKS_LIMIT)
    .get();

  if (snapshot.size > MAX_TASKS_PER_USER) {
    logger.warn(
      { uid, count: snapshot.size, limit: MAX_TASKS_PER_USER },
      "task list exceeds the per-user limit; reading the first page only",
    );
  }

  return snapshot.docs
    .slice(0, MAX_TASKS_PER_USER)
    .map((doc) => toTask(doc.id, doc.data()));
}

/**
 * Writes the effect of a turn's operations.
 *
 * Only the documents named by an operation are touched. The previous
 * implementation batched a `set` for every task the model returned plus a
 * `delete` for every id missing from that list, so a truncated model response
 * silently destroyed the rest of the user's data.
 */
export async function persistOperations(
  db: Firestore,
  uid: string,
  tasks: readonly Task[],
  operations: readonly AppliedOperation[],
): Promise<void> {
  if (operations.length === 0) return;

  const collection = tasksCollection(db, uid);
  const byId = new Map(tasks.map((task) => [task.id, task]));

  // Collapse repeated edits to the same document into a single write, keeping
  // the last outcome: adding then deleting a task within one turn is a no-op.
  const writes = new Map<string, "set" | "delete">();
  for (const { operation, taskId } of operations) {
    writes.set(taskId, operation.type === "delete" ? "delete" : "set");
  }

  const batch = db.batch();
  for (const [id, kind] of writes) {
    const ref = collection.doc(id);
    if (kind === "delete") {
      batch.delete(ref);
      continue;
    }
    const task = byId.get(id);
    if (!task) continue;
    batch.set(ref, toDocument(task), { merge: true });
  }

  await batch.commit();
}

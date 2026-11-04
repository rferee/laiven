import { randomUUID } from 'crypto';
import { setTimeout as sleep } from 'timers/promises';
import { and, asc, eq, gt, isNull, lt, or, sql } from 'drizzle-orm';
import { db } from '../../db/connection.js';
import { projectRegeneration, projects, words } from '../../db/schema/index.js';
import { pgErrorCode } from '../../utils/errors.js';
import type { DbExecutor } from '../../utils/project-scope.js';
import { createWordCascadeVersions } from '../versioning/service.js';
import {
  applyDerivativeChanges, composeWordSnapshot, computeWordDerivatives, loadGenerationConfig,
  loadProjectAttributes, loadStoredDerivatives, loadWordValues, wordTransaction,
} from './service.js';
import type { DerivativeIssue, GenerationConfig } from './service.js';

/** How long the caller's request waits for a run before the run carries on without it. */
export const DEFAULT_REGENERATION_WAIT_MS = 15_000;

/** Words locked and regenerated in one transaction. */
const BATCH_SIZE = 50;
/** A batch stops early once it has held its locks this long (slow graphs, see MAX_EXECUTION_MS). */
const BATCH_TIME_BUDGET_MS = 2_000;
/** Longer than any batch, which renews it. A dead process blocks its project for this long at most. */
const LEASE_SECONDS = 120;
const SWEEP_INTERVAL_MS = 60_000;
const MAX_ATTEMPTS_PER_BATCH = 3;

const instanceId = randomUUID();
const activeRuns = new Map<string, Promise<void>>();
let stopping = false;
let sweepTimer: NodeJS.Timeout | undefined;

interface RegenerationLogger {
  warn(obj: unknown, message?: string): void;
  error(obj: unknown, message?: string): void;
}
let log: RegenerationLogger = {
  warn: (obj, message) => console.warn(message, obj),
  error: (obj, message) => console.error(message, obj),
};

export interface RegenerationStatus {
  /**
   * completed: every requested regeneration has finished.
   * running: a run is working, possibly on another server.
   * queued: requested, and waiting for the sweeper or the next request to pick it up.
   * failed: the last run stopped with `lastError`. The sweeper retries it.
   */
  status: 'completed' | 'running' | 'queued' | 'failed';
  requestedGeneration: number;
  completedGeneration: number;
  wordsProcessed: number;
  /** Words whose derivatives show differently. Empty rows being added or removed don't count. */
  wordsChanged: number;
  /** Derivative-on-word cases left untouched because a graph could not be evaluated, or required and empty. */
  issueCount: number;
  lastIssue: string | null;
  lastError: string | null;
}

class LostLeaseError extends Error {}

function leaseExpiry() {
  return sql.raw(`now() + interval '${LEASE_SECONDS} seconds'`);
}

async function claimLease(projectId: string): Promise<boolean> {
  const claimed = await db.update(projectRegeneration)
    .set({ leaseOwner: instanceId, leaseExpiresAt: leaseExpiry(), updatedAt: sql`now()` })
    .where(and(
      eq(projectRegeneration.projectId, projectId),
      sql`${projectRegeneration.requestedGeneration} > ${projectRegeneration.completedGeneration}`,
      or(
        isNull(projectRegeneration.leaseOwner),
        lt(projectRegeneration.leaseExpiresAt, sql`now()`),
      ),
    ))
    .returning({ projectId: projectRegeneration.projectId });
  return claimed.length > 0;
}

function describeIssue(issue: DerivativeIssue): string {
  return `${issue.identifier} (${issue.stage}): ${issue.error}`;
}

type BatchOutcome = 'continue' | 'restart' | 'finished';

/**
 * Regenerates the next words after the saved position, as one transaction that also
 * saves the new position, so a crash repeats at most uncommitted work. Word rows are
 * locked before anything about them is read, the same lock every word write takes: a
 * manual override either committed before this read and is seen, or waits and lands
 * on top of what this batch wrote. Attributes are read here, under the configuration
 * lock, because attribute changes don't restart a run and their type decides which
 * column holds a value.
 */
async function runBatch(projectId: string, config: GenerationConfig): Promise<BatchOutcome> {
  return wordTransaction(projectId, async (tx) => {
    const [state] = await tx.select().from(projectRegeneration)
      .where(eq(projectRegeneration.projectId, projectId));
    if (!state || state.leaseOwner !== instanceId) throw new LostLeaseError();

    // A newer request supersedes this pass: its config may differ, so start over.
    if (state.runGeneration !== state.requestedGeneration) {
      await tx.update(projectRegeneration).set({
        runGeneration: state.requestedGeneration,
        cursorWordId: null,
        wordsProcessed: 0,
        wordsChanged: 0,
        issueCount: 0,
        lastIssue: null,
        lastError: null,
        leaseExpiresAt: leaseExpiry(),
        updatedAt: sql`now()`,
      }).where(and(eq(projectRegeneration.projectId, projectId), eq(projectRegeneration.leaseOwner, instanceId)));
      return 'restart';
    }

    const batch = await tx.select().from(words)
      .where(and(
        eq(words.projectId, projectId),
        isNull(words.deletedAt),
        state.cursorWordId ? gt(words.id, state.cursorWordId) : undefined,
      ))
      .orderBy(asc(words.id))
      .limit(BATCH_SIZE)
      .for('no key update');

    if (batch.length === 0) {
      // Only finishes if nothing newer was requested in the meantime. A request that
      // failed to claim the lease relies on this check to get picked up.
      const finished = await tx.update(projectRegeneration).set({
        completedGeneration: state.runGeneration,
        cursorWordId: null,
        leaseOwner: null,
        leaseExpiresAt: null,
        lastError: null,
        updatedAt: sql`now()`,
      }).where(and(
        eq(projectRegeneration.projectId, projectId),
        eq(projectRegeneration.leaseOwner, instanceId),
        eq(projectRegeneration.requestedGeneration, state.runGeneration),
      )).returning({ projectId: projectRegeneration.projectId });
      return finished.length > 0 ? 'finished' : 'restart';
    }

    const ids = batch.map((word) => word.id);
    const attrs = await loadProjectAttributes(projectId, tx);
    const [values, stored] = await Promise.all([
      loadWordValues(tx, projectId, attrs, ids),
      loadStoredDerivatives(tx, ids),
    ]);

    const changes: Parameters<typeof applyDerivativeChanges>[1] = [];
    const versions: Array<{ wordId: string; snapshot: Record<string, unknown> }> = [];
    let issueCount = 0;
    let lastIssue: string | null = state.lastIssue;
    let processed = 0;
    let lastWordId = state.cursorWordId;

    const startedAt = Date.now();
    let lastYieldAt = startedAt;
    for (const word of batch) {
      const wordValues = values.get(word.id)!;
      const computed = computeWordDerivatives(config, wordValues.byIdentifier, stored.get(word.id)!);
      processed += 1;
      lastWordId = word.id;
      issueCount += computed.issues.length;
      if (computed.issues[0]) lastIssue = describeIssue(computed.issues[0]);

      // Only a real difference is written, and a word whose graph errored has no
      // difference for that type. Only a difference that shows is versioned and counted.
      if (computed.upserts.length > 0 || computed.deletes.length > 0) {
        changes.push({ wordId: word.id, upserts: computed.upserts, deletes: computed.deletes });
      }
      if (computed.valuesChanged) {
        versions.push({ wordId: word.id, snapshot: composeWordSnapshot(word, wordValues, computed.rows) });
      }

      // Graphs are synchronous. Keep the event loop and the locks from waiting on a slow one.
      const now = Date.now();
      if (now - startedAt > BATCH_TIME_BUDGET_MS) break;
      if (now - lastYieldAt > 20) {
        await new Promise((resolve) => setImmediate(resolve));
        lastYieldAt = Date.now();
      }
    }

    await applyDerivativeChanges(tx, changes);
    await createWordCascadeVersions(tx, state.requestedBy, versions);

    // The lease check is part of the commit: a run that lost it undoes this batch.
    const saved = await tx.update(projectRegeneration).set({
      cursorWordId: lastWordId,
      wordsProcessed: sql`${projectRegeneration.wordsProcessed} + ${processed}`,
      wordsChanged: sql`${projectRegeneration.wordsChanged} + ${versions.length}`,
      issueCount: sql`${projectRegeneration.issueCount} + ${issueCount}`,
      lastIssue,
      leaseExpiresAt: leaseExpiry(),
      updatedAt: sql`now()`,
    }).where(and(
      eq(projectRegeneration.projectId, projectId),
      eq(projectRegeneration.leaseOwner, instanceId),
    )).returning({ projectId: projectRegeneration.projectId });
    if (saved.length === 0) throw new LostLeaseError();

    return 'continue';
  });
}

async function runBatchWithRetry(projectId: string, config: GenerationConfig) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await runBatch(projectId, config);
    } catch (err) {
      const code = pgErrorCode(err);
      if ((code !== '40P01' && code !== '40001') || attempt >= MAX_ATTEMPTS_PER_BATCH) throw err;
    }
  }
}

async function releaseLease(projectId: string, lastError: string | null) {
  await db.update(projectRegeneration)
    .set({ leaseOwner: null, leaseExpiresAt: null, ...(lastError ? { lastError } : {}), updatedAt: sql`now()` })
    .where(and(eq(projectRegeneration.projectId, projectId), eq(projectRegeneration.leaseOwner, instanceId)));
}

async function run(projectId: string): Promise<void> {
  try {
    if (!await claimLease(projectId)) return;

    let config: GenerationConfig | null = null;
    for (;;) {
      if (stopping) {
        await releaseLease(projectId, null);
        return;
      }
      // One view of graphs and variables. A later rename leaves it consistent, with the
      // same results, and any change that alters results restarts the pass.
      config ??= await wordTransaction(projectId, (tx) => loadGenerationConfig(tx, projectId));
      const outcome = await runBatchWithRetry(projectId, config);
      if (outcome === 'finished') break;
      if (outcome === 'restart') config = null;
    }

    const [state] = await db.select().from(projectRegeneration).where(eq(projectRegeneration.projectId, projectId));
    if (state && state.issueCount > 0) {
      log.warn(
        { projectId, issueCount: state.issueCount, lastIssue: state.lastIssue },
        'Derivative regeneration finished with issues: values left untouched, or required ones empty',
      );
    }
  } catch (err) {
    if (err instanceof LostLeaseError) {
      log.warn({ projectId }, 'Derivative regeneration lost its lease and stopped');
      return;
    }
    log.error({ projectId, err }, 'Derivative regeneration failed; it will be retried');
    await releaseLease(projectId, err instanceof Error ? err.message : String(err)).catch(() => {});
  }
}

/**
 * Always queues a run behind the active one instead of joining it. The active run can
 * have just made its final check for newer requests, and the second claim, which does
 * nothing if there is no work left, is what picks up a request that came after it.
 */
function startRun(projectId: string): Promise<void> {
  const previous = activeRuns.get(projectId) ?? Promise.resolve();
  const next: Promise<void> = previous.then(() => run(projectId)).finally(() => {
    if (activeRuns.get(projectId) === next) activeRuns.delete(projectId);
  });
  activeRuns.set(projectId, next);
  return next;
}

export async function getRegenerationStatus(projectId: string): Promise<RegenerationStatus> {
  const [state] = await db.select().from(projectRegeneration).where(eq(projectRegeneration.projectId, projectId));
  if (!state) {
    return {
      status: 'completed',
      requestedGeneration: 0,
      completedGeneration: 0,
      wordsProcessed: 0,
      wordsChanged: 0,
      issueCount: 0,
      lastIssue: null,
      lastError: null,
    };
  }
  let status: RegenerationStatus['status'];
  if (state.completedGeneration >= state.requestedGeneration) status = 'completed';
  else if (state.leaseExpiresAt && state.leaseExpiresAt.getTime() > Date.now()) status = 'running';
  else if (state.lastError) status = 'failed';
  else status = 'queued';
  return {
    status,
    requestedGeneration: state.requestedGeneration,
    completedGeneration: state.completedGeneration,
    wordsProcessed: state.wordsProcessed,
    wordsChanged: state.wordsChanged,
    issueCount: state.issueCount,
    lastIssue: state.lastIssue,
    lastError: state.lastError,
  };
}

/**
 * Regenerates derivatives of every live word in a project. Call it after committing a
 * config change. User-modified derivatives are preserved, and a graph that can't be
 * evaluated leaves the values that depend on it untouched.
 *
 * One run per project at a time: a request during a run makes the run start over with
 * the new config, so bursts of saves coalesce. Progress is stored after every batch, so
 * a run interrupted by a restart continues from there. Waits up to `waitMs` for the run
 * and returns the status either way; the run carries on in this process if the wait
 * ends first, so a slow cascade never holds a request past the proxy's timeout. Never
 * throws for a failed run: read `status` and `lastError`.
 */
export async function regenerateProjectDerivatives(
  projectId: string,
  userId: string | null,
  options: { waitMs?: number } = {},
): Promise<RegenerationStatus> {
  await requestRegeneration(db, projectId, userId);
  return waitForRegeneration(projectId, options);
}

/**
 * Records that a project needs regenerating. Call it in the transaction of the change
 * that makes it necessary, as the last write there: the two then commit together, and
 * the sweeper finds the request even if this process stops before starting the run.
 */
export async function requestRegeneration(executor: DbExecutor, projectId: string, userId: string | null): Promise<void> {
  await executor.insert(projectRegeneration)
    .values({ projectId, requestedGeneration: 1, requestedBy: userId })
    .onConflictDoUpdate({
      target: projectRegeneration.projectId,
      set: {
        requestedGeneration: sql`${projectRegeneration.requestedGeneration} + 1`,
        requestedBy: userId,
        updatedAt: sql`now()`,
      },
    });
}

/** Starts work on what `requestRegeneration` recorded. See `regenerateProjectDerivatives` for the wait. */
export async function waitForRegeneration(
  projectId: string,
  { waitMs = DEFAULT_REGENERATION_WAIT_MS }: { waitMs?: number } = {},
): Promise<RegenerationStatus> {
  const running = startRun(projectId);
  if (waitMs > 0) {
    const giveUp = new AbortController();
    await Promise.race([
      running,
      sleep(waitMs, undefined, { signal: giveUp.signal, ref: false }).catch(() => {}),
    ]);
    giveUp.abort();
  }
  return getRegenerationStatus(projectId);
}

/** Picks up runs that a crash, a restart or a failure left unfinished. */
async function sweep() {
  const pending = await db.select({ projectId: projectRegeneration.projectId })
    .from(projectRegeneration)
    .innerJoin(projects, eq(projectRegeneration.projectId, projects.id))
    .where(and(
      isNull(projects.deletedAt),
      sql`${projectRegeneration.requestedGeneration} > ${projectRegeneration.completedGeneration}`,
      or(isNull(projectRegeneration.leaseOwner), lt(projectRegeneration.leaseExpiresAt, sql`now()`)),
    ));
  for (const { projectId } of pending) void startRun(projectId);
}

/** Resumes unfinished work now and keeps checking. For the server process, not for tests. */
export function startRegenerationSweeper(logger: RegenerationLogger) {
  log = logger;
  stopping = false;
  const sweepSafely = () => sweep().catch((err) => log.error({ err }, 'Derivative regeneration sweep failed'));
  void sweepSafely();
  sweepTimer = setInterval(sweepSafely, SWEEP_INTERVAL_MS);
  sweepTimer.unref();
}

/** Lets runs stop after their current batch and hand back their lease, so a restart resumes at once. */
export async function stopRegenerations() {
  stopping = true;
  if (sweepTimer) clearInterval(sweepTimer);
  await Promise.allSettled(activeRuns.values());
}

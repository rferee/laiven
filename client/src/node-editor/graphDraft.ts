import type { NodeGraph } from './types';

/**
 * Unsaved graphs kept per tab, so reloading or using the browser's back button doesn't
 * lose work. The key holds the user, so someone signing in on the same tab doesn't get
 * another person's draft. Storage can be missing or full, and then there is just no draft.
 */
export interface GraphDraft {
  graph: NodeGraph;
  /** Text in map fields that isn't valid yet, so it isn't in the graph. */
  mapDrafts?: Record<string, string>;
  /** `updatedAt` of the saved copy this draft started from. */
  baseUpdatedAt: string;
  savedAt: number;
}

export function graphDraftKey(userId: string | undefined, kind: string, entityId: string): string {
  return `laiven:graph-draft:${userId ?? 'anonymous'}:${kind}:${entityId}`;
}

export function hasMapDrafts(draft: GraphDraft): boolean {
  return Object.keys(draft.mapDrafts ?? {}).length > 0;
}

export function readGraphDraft(key: string): GraphDraft | null {
  try {
    const raw = window.sessionStorage.getItem(key);
    if (!raw) return null;
    const draft = JSON.parse(raw) as GraphDraft;
    return Array.isArray(draft?.graph?.nodes) && Array.isArray(draft?.graph?.edges) ? draft : null;
  } catch {
    return null;
  }
}

export function writeGraphDraft(key: string, draft: GraphDraft): void {
  try {
    window.sessionStorage.setItem(key, JSON.stringify(draft));
  } catch {
    // No draft then. The unsaved-changes warnings still apply.
  }
}

export function clearGraphDraft(key: string): void {
  try {
    window.sessionStorage.removeItem(key);
  } catch {
    // Nothing to clear.
  }
}

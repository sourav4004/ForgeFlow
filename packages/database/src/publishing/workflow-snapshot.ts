import type { WorkflowGraph } from '@flowforge/contracts';

/**
 * Recursively produces a fresh, detached JSON value with alphabetically sorted object keys.
 * Preserves exact array ordering so WorkflowGraph node/edge indices remain faithful to validation paths.
 */
export function canonicalizeJsonValue(value: unknown): unknown {
  if (value === null || typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    return Object.is(value, -0) ? 0 : value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeJsonValue(item));
  }

  if (typeof value === 'object') {
    const record = value as Record<string, unknown>;
    const sortedKeys = Object.keys(record).sort();
    const canonicalObject: Record<string, unknown> = {};

    for (const key of sortedKeys) {
      const prop = record[key];
      if (prop !== undefined) {
        canonicalObject[key] = canonicalizeJsonValue(prop);
      }
    }

    return canonicalObject;
  }

  throw new TypeError(`Unsupported non-JSON value encountered during snapshot canonicalization.`);
}

/**
 * Returns a fresh, detached, canonically normalized WorkflowGraph snapshot
 * suitable for immutable WorkflowVersion persistence.
 */
export function canonicalizeWorkflowGraphSnapshot(graph: WorkflowGraph): WorkflowGraph {
  return canonicalizeJsonValue(graph) as WorkflowGraph;
}

/**
 * Produces a deterministic canonical JSON string representation independent of object key insertion order.
 */
export function serializeCanonicalJson(value: unknown): string {
  return JSON.stringify(canonicalizeJsonValue(value));
}

/**
 * Deterministically compares two workflow definitions for semantic snapshot equality
 * regardless of key ordering differences between PostgreSQL JSONB and JavaScript objects.
 */
export function areCanonicalDefinitionsEqual(left: unknown, right: unknown): boolean {
  if (left === null || right === null || left === undefined || right === undefined) {
    return false;
  }
  return serializeCanonicalJson(left) === serializeCanonicalJson(right);
}

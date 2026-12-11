import type { ValueBinding, ValueReference } from '@flowforge/contracts';
import { MAX_NODE_OUTPUT_BYTES, MAX_NODE_OUTPUT_DEPTH, type Prisma } from '@flowforge/database';
import { InvalidNodeInputError, MissingDataReferenceError } from './runtime-errors.js';
import { type ResolvedNodeInputs } from './runtime-types.js';

const CANONICAL_ARRAY_INDEX_PATTERN = /^(?:0|[1-9][0-9]*)$/;

export interface PathTraversalResult {
  readonly found: boolean;
  readonly value: Prisma.JsonValue | undefined;
}

/**
 * Checks whether a runtime value is a non-null plain JSON object.
 */
export function isPlainJsonObject(value: unknown): value is Record<string, Prisma.JsonValue> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) {
    return false;
  }
  const proto = Object.getPrototypeOf(value) as object | null;
  return proto === Object.prototype || proto === null;
}

/**
 * Validates and deep-clones any runtime JSON value, bounding nesting depth and UTF-8 serialized byte size
 * while rejecting functions, symbols, BigInt, non-finite numbers, circular structures, and undefined.
 */
export function cloneAndBoundJsonValue(rawValue: unknown, label = 'node value'): Prisma.JsonValue {
  const seen = new Set<object>();
  const cloned = cloneStrictJson(rawValue, 0, seen, label);
  const serialized = JSON.stringify(cloned);
  if (serialized === undefined) {
    throw new InvalidNodeInputError(`${label} cannot be serialized to JSON.`);
  }
  if (Buffer.byteLength(serialized, 'utf8') > MAX_NODE_OUTPUT_BYTES) {
    throw new InvalidNodeInputError(
      `${label} exceeds maximum serialized size of ${MAX_NODE_OUTPUT_BYTES} bytes.`,
    );
  }
  return cloned;
}

/**
 * Safely defines a property onto an object without triggering `__proto__` prototype setters.
 */
export function setSafeJsonProperty(
  target: Record<string, Prisma.JsonValue>,
  key: string,
  value: Prisma.JsonValue,
): void {
  Object.defineProperty(target, key, {
    value,
    enumerable: true,
    writable: true,
    configurable: true,
  });
}

/**
 * Traverses a nested JSON value via explicit path segments using own-property and canonical
 * array index checks only.
 */
export function traverseJsonPath(
  root: Prisma.JsonValue | null,
  path: readonly string[],
): PathTraversalResult {
  let current: Prisma.JsonValue | null | undefined = root;

  for (const segment of path) {
    if (current === null || current === undefined) {
      return { found: false, value: undefined };
    }

    if (Array.isArray(current)) {
      if (!CANONICAL_ARRAY_INDEX_PATTERN.test(segment)) {
        return { found: false, value: undefined };
      }
      const index = Number(segment);
      if (!Number.isSafeInteger(index) || index < 0 || index >= current.length) {
        return { found: false, value: undefined };
      }
      current = current[index] as Prisma.JsonValue;
      continue;
    }

    if (isPlainJsonObject(current)) {
      if (!Object.hasOwn(current, segment)) {
        return { found: false, value: undefined };
      }
      current = current[segment];
      continue;
    }

    return { found: false, value: undefined };
  }

  return {
    found: true,
    value: current === undefined ? null : current,
  };
}

/**
 * Resolves an `input` or `node_output` ValueReference strictly against completed upstream node outputs.
 */
export function resolveValueReference(
  reference: ValueReference,
  resolvedInputs: ResolvedNodeInputs,
): PathTraversalResult {
  if (reference.source === 'input') {
    if (!resolvedInputs.completedOutputs.has(resolvedInputs.inputNodeId)) {
      throw new MissingDataReferenceError(
        `Input node '${resolvedInputs.inputNodeId}' has not completed yet.`,
      );
    }

    const inputOutput = resolvedInputs.completedOutputs.get(resolvedInputs.inputNodeId) ?? null;
    if (!isPlainJsonObject(inputOutput) || !Object.hasOwn(inputOutput, reference.field)) {
      return { found: false, value: undefined };
    }

    const fieldValue = inputOutput[reference.field] ?? null;
    return traverseJsonPath(fieldValue, reference.path);
  }

  if (!resolvedInputs.completedOutputs.has(reference.nodeId)) {
    throw new MissingDataReferenceError(
      `Referenced upstream node '${reference.nodeId}' has not produced a completed output.`,
    );
  }

  const producerOutput = resolvedInputs.completedOutputs.get(reference.nodeId) ?? null;
  return traverseJsonPath(producerOutput, reference.path);
}

/**
 * Resolves a literal or reference ValueBinding strictly, failing with MissingDataReferenceError if absent.
 */
export function resolveRequiredValueBinding(
  binding: ValueBinding,
  resolvedInputs: ResolvedNodeInputs,
): Prisma.JsonValue {
  if (binding.type === 'literal') {
    return cloneAndBoundJsonValue(binding.value, 'literal binding');
  }

  const traversal = resolveValueReference(binding.reference, resolvedInputs);
  if (!traversal.found || traversal.value === undefined) {
    const refLabel =
      binding.reference.source === 'input'
        ? `input.${binding.reference.field}${formatPathSuffix(binding.reference.path)}`
        : `node_output.${binding.reference.nodeId}${formatPathSuffix(binding.reference.path)}`;
    throw new MissingDataReferenceError(`Missing required data reference '${refLabel}'.`);
  }

  return cloneAndBoundJsonValue(traversal.value, 'referenced value');
}

function formatPathSuffix(path: readonly string[]): string {
  return path.length === 0 ? '' : `.${path.join('.')}`;
}

function cloneStrictJson(
  value: unknown,
  depth: number,
  seen: Set<object>,
  label: string,
): Prisma.JsonValue {
  if (depth > MAX_NODE_OUTPUT_DEPTH) {
    throw new InvalidNodeInputError(
      `${label} exceeds maximum nesting depth of ${MAX_NODE_OUTPUT_DEPTH}.`,
    );
  }

  if (value === null) {
    return null;
  }

  if (typeof value === 'string' || typeof value === 'boolean') {
    return value;
  }

  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw new InvalidNodeInputError(`${label} contains non-finite number.`);
    }
    return Object.is(value, -0) ? 0 : value;
  }

  if (typeof value !== 'object') {
    throw new InvalidNodeInputError(
      `${label} contains unsupported non-JSON value (${typeof value}).`,
    );
  }

  if (value instanceof Date) {
    throw new InvalidNodeInputError(`${label} contains unsupported Date instance.`);
  }

  if (seen.has(value)) {
    throw new InvalidNodeInputError(`${label} contains circular object references.`);
  }

  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item, idx) => {
        if (item === undefined) {
          throw new InvalidNodeInputError(`${label}[${idx}] cannot be undefined.`);
        }
        return cloneStrictJson(item, depth + 1, seen, `${label}[${idx}]`);
      });
    }

    if (!isPlainJsonObject(value)) {
      throw new InvalidNodeInputError(`${label} must use plain JSON objects only.`);
    }

    const result: Record<string, Prisma.JsonValue> = {};
    for (const key of Object.keys(value)) {
      const prop = value[key];
      if (prop === undefined) {
        throw new InvalidNodeInputError(`${label}.${key} cannot be undefined.`);
      }
      setSafeJsonProperty(result, key, cloneStrictJson(prop, depth + 1, seen, `${label}.${key}`));
    }
    return result;
  } finally {
    seen.delete(value);
  }
}

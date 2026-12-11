import {
  type InputNodeConfig,
  type OutputNodeConfig,
  type TransformNodeConfig,
} from '@flowforge/contracts';
import { type Prisma } from '@flowforge/database';
import {
  InvalidNodeInputError,
  MissingDataReferenceError,
  TransformExecutionError,
  UnsupportedNodeOperationError,
} from './runtime-errors.js';
import {
  type NodeExecutionContext,
  type NodeExecutor,
  type ResolvedNodeInputs,
  type SupportedNodeConfig,
  type SupportedRuntimeNodeType,
} from './runtime-types.js';
import {
  cloneAndBoundJsonValue,
  isPlainJsonObject,
  resolveRequiredValueBinding,
  resolveValueReference,
  setSafeJsonProperty,
} from './value-resolver.js';

/**
 * Deterministic executor for Phase 2A INPUT node contracts.
 * Reads persisted Execution.input, validates declared fields/types, applies field defaults,
 * and preserves SQL NULL / JSON null / scalar / array semantics for empty-field configs.
 */
export class InputNodeExecutor implements NodeExecutor<InputNodeConfig> {
  public readonly nodeType = 'INPUT' as const;

  public execute(
    context: NodeExecutionContext,
    configuration: InputNodeConfig,
    _resolvedInputs: ResolvedNodeInputs,
  ): Prisma.JsonValue {
    if (configuration.fields.length === 0) {
      return cloneAndBoundJsonValue(context.executionInput, 'execution input');
    }

    const rawInput = context.executionInput;
    if (!isPlainJsonObject(rawInput)) {
      throw new InvalidNodeInputError(
        `Node '${context.nodeId}' expects a non-null JSON object execution input matching declared fields.`,
      );
    }

    const inputObject = rawInput;
    const result: Record<string, Prisma.JsonValue> = {};

    for (const field of configuration.fields) {
      let value: Prisma.JsonValue;

      if (Object.hasOwn(inputObject, field.name)) {
        value = cloneAndBoundJsonValue(inputObject[field.name], `input.${field.name}`);
      } else if ('defaultValue' in field && field.defaultValue !== undefined) {
        value = cloneAndBoundJsonValue(field.defaultValue, `input.${field.name}.defaultValue`);
      } else if (field.required) {
        throw new InvalidNodeInputError(`Missing required workflow input field '${field.name}'.`);
      } else {
        continue;
      }

      assertInputFieldType(field.name, field.type, value);
      setSafeJsonProperty(result, field.name, value);
    }

    return cloneAndBoundJsonValue(result, `node '${context.nodeId}' output`);
  }
}

/**
 * Deterministic executor for Phase 2A declarative TRANSFORM rules:
 * `json_pick`, `json_set`, `template_string`, and `math_op`.
 * Performs zero JavaScript code evaluation.
 */
export class TransformNodeExecutor implements NodeExecutor<TransformNodeConfig> {
  public readonly nodeType = 'TRANSFORM' as const;

  public execute(
    context: NodeExecutionContext,
    configuration: TransformNodeConfig,
    resolvedInputs: ResolvedNodeInputs,
  ): Prisma.JsonValue {
    const result: Record<string, Prisma.JsonValue> = {};

    for (const rule of configuration.rules) {
      switch (rule.operation) {
        case 'json_pick': {
          const picked = resolveValueReference(rule.source, resolvedInputs);
          if (picked.found && picked.value !== undefined) {
            setSafeJsonProperty(
              result,
              rule.targetKey,
              cloneAndBoundJsonValue(picked.value, `transform.${rule.targetKey}`),
            );
          } else if ('fallbackValue' in rule && rule.fallbackValue !== undefined) {
            setSafeJsonProperty(
              result,
              rule.targetKey,
              cloneAndBoundJsonValue(rule.fallbackValue, `transform.${rule.targetKey}.fallback`),
            );
          } else {
            throw new MissingDataReferenceError(
              `Missing value for json_pick rule '${rule.targetKey}'.`,
            );
          }
          break;
        }

        case 'json_set': {
          const assigned = resolveRequiredValueBinding(rule.value, resolvedInputs);
          setSafeJsonProperty(result, rule.targetKey, assigned);
          break;
        }

        case 'template_string': {
          let rendered = '';
          for (const segment of rule.segments) {
            if (segment.type === 'text') {
              rendered += segment.text;
              continue;
            }

            const traversal = resolveValueReference(segment.reference, resolvedInputs);
            if (!traversal.found || traversal.value === undefined) {
              throw new MissingDataReferenceError(
                `Missing referenced value in template_string rule '${rule.targetKey}'.`,
              );
            }
            if (
              typeof traversal.value !== 'string' &&
              typeof traversal.value !== 'number' &&
              typeof traversal.value !== 'boolean'
            ) {
              throw new TransformExecutionError(
                `Template segment in '${rule.targetKey}' requires a string, finite number, or boolean scalar.`,
              );
            }
            if (typeof traversal.value === 'number' && !Number.isFinite(traversal.value)) {
              throw new TransformExecutionError(
                `Template segment in '${rule.targetKey}' received a non-finite number.`,
              );
            }
            rendered += String(traversal.value);
          }
          setSafeJsonProperty(result, rule.targetKey, rendered);
          break;
        }

        case 'math_op': {
          const leftVal = resolveRequiredValueBinding(rule.left, resolvedInputs);
          const rightVal = resolveRequiredValueBinding(rule.right, resolvedInputs);

          if (typeof leftVal !== 'number' || !Number.isFinite(leftVal)) {
            throw new InvalidNodeInputError(
              `Math rule '${rule.targetKey}' left operand must resolve to a finite number.`,
            );
          }
          if (typeof rightVal !== 'number' || !Number.isFinite(rightVal)) {
            throw new InvalidNodeInputError(
              `Math rule '${rule.targetKey}' right operand must resolve to a finite number.`,
            );
          }

          let computed: number;
          switch (rule.operator) {
            case 'add':
              computed = leftVal + rightVal;
              break;
            case 'subtract':
              computed = leftVal - rightVal;
              break;
            case 'multiply':
              computed = leftVal * rightVal;
              break;
            case 'divide':
              if (rightVal === 0) {
                throw new TransformExecutionError(
                  `Math rule '${rule.targetKey}' attempted runtime division by zero.`,
                );
              }
              computed = leftVal / rightVal;
              break;
            default: {
              const impossibleOperator: never = rule.operator;
              throw new UnsupportedNodeOperationError(
                `Unsupported math operator '${String(impossibleOperator)}'.`,
              );
            }
          }

          if (!Number.isFinite(computed)) {
            throw new TransformExecutionError(
              `Math rule '${rule.targetKey}' produced a non-finite result.`,
            );
          }

          setSafeJsonProperty(result, rule.targetKey, Object.is(computed, -0) ? 0 : computed);
          break;
        }

        default: {
          const impossibleOp: never = rule;
          throw new UnsupportedNodeOperationError(
            `Unsupported transform operation '${String((impossibleOp as { operation?: unknown }).operation)}'.`,
          );
        }
      }
    }

    return cloneAndBoundJsonValue(result, `node '${context.nodeId}' output`);
  }
}

/**
 * Deterministic executor for Phase 2A OUTPUT node contracts.
 * Resolves configured payloadMapping bindings into the final workflow output object.
 */
export class OutputNodeExecutor implements NodeExecutor<OutputNodeConfig> {
  public readonly nodeType = 'OUTPUT' as const;

  public execute(
    context: NodeExecutionContext,
    configuration: OutputNodeConfig,
    resolvedInputs: ResolvedNodeInputs,
  ): Prisma.JsonValue {
    const result: Record<string, Prisma.JsonValue> = {};

    for (const [key, binding] of Object.entries(configuration.payloadMapping)) {
      const value = resolveRequiredValueBinding(binding, resolvedInputs);
      setSafeJsonProperty(result, key, value);
    }

    return cloneAndBoundJsonValue(result, `node '${context.nodeId}' output`);
  }
}

export class NodeExecutorRegistry {
  private readonly executors = new Map<string, NodeExecutor<SupportedNodeConfig>>();

  constructor(initialExecutors?: readonly NodeExecutor<SupportedNodeConfig>[]) {
    const list = initialExecutors ?? [
      new InputNodeExecutor() as NodeExecutor<SupportedNodeConfig>,
      new TransformNodeExecutor() as NodeExecutor<SupportedNodeConfig>,
      new OutputNodeExecutor() as NodeExecutor<SupportedNodeConfig>,
    ];
    for (const executor of list) {
      this.executors.set(executor.nodeType, executor);
    }
  }

  public getExecutor(
    nodeType: SupportedRuntimeNodeType | string,
  ): NodeExecutor<SupportedNodeConfig> {
    const executor = this.executors.get(nodeType);
    if (!executor) {
      throw new UnsupportedNodeOperationError(
        `No executor is registered for node type '${nodeType}'.`,
      );
    }
    return executor;
  }
}

function assertInputFieldType(
  fieldName: string,
  expectedType: 'string' | 'number' | 'boolean' | 'json',
  value: Prisma.JsonValue,
): void {
  switch (expectedType) {
    case 'string':
      if (typeof value !== 'string') {
        throw new InvalidNodeInputError(`Input field '${fieldName}' must be a string.`);
      }
      return;
    case 'number':
      if (typeof value !== 'number' || !Number.isFinite(value)) {
        throw new InvalidNodeInputError(`Input field '${fieldName}' must be a finite number.`);
      }
      return;
    case 'boolean':
      if (typeof value !== 'boolean') {
        throw new InvalidNodeInputError(`Input field '${fieldName}' must be a boolean.`);
      }
      return;
    case 'json':
      return;
  }
}

'use client';

import { useState } from 'react';
import {
  InputNodeConfigSchema,
  LLM_DEFAULT_MAX_TOKENS,
  LLM_MAX_TOKENS_MAX,
  LLM_MAX_TOKENS_MIN,
  LLM_PROMPT_LITERAL_MAX_LENGTH,
  LLM_SYSTEM_INSTRUCTION_MAX_LENGTH,
  LlmNodeConfigSchema,
  OutputNodeConfigSchema,
  TransformNodeConfigSchema,
  type InputFieldDefinition,
  type InputFieldType,
  type InputNodeConfig,
  type LlmNodeConfig,
  type LlmPromptBinding,
  type MathOperator,
  type OutputNodeConfig,
  type TransformNodeConfig,
  type TransformRule,
  type ValueBinding,
  type WorkflowEdge,
  type WorkflowNode,
  type WorkflowNodeConfig,
} from '@flowforge/contracts';
import { StatusBadge } from '../ui';
import { ValueBindingEditor, ValueReferenceEditor } from './ValueBindingEditor';

function getTypedNodeValidationIssues(node: WorkflowNode): readonly string[] {
  if (node.type === 'INPUT') {
    const parsed = InputNodeConfigSchema.safeParse(node.config);
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
  }
  if (node.type === 'TRANSFORM') {
    const parsed = TransformNodeConfigSchema.safeParse(node.config);
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
  }
  if (node.type === 'LLM') {
    const parsed = LlmNodeConfigSchema.safeParse(node.config);
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
  }
  if (node.type === 'OUTPUT') {
    const parsed = OutputNodeConfigSchema.safeParse(node.config);
    return parsed.success ? [] : parsed.error.issues.map((i) => i.message);
  }
  return [];
}

function normalizeInputConfig(config: WorkflowNodeConfig): InputNodeConfig {
  const parsed = InputNodeConfigSchema.safeParse(config);
  if (parsed.success) {
    return parsed.data;
  }
  const rawFields = Array.isArray(config['fields']) ? config['fields'] : [];
  const fields: InputFieldDefinition[] = [];
  for (const rawItem of rawFields) {
    if (typeof rawItem !== 'object' || rawItem === null || Array.isArray(rawItem)) {
      continue;
    }
    const item = rawItem as Record<string, unknown>;
    fields.push({
      name: typeof item['name'] === 'string' ? item['name'] : 'field',
      type:
        item['type'] === 'string' ||
        item['type'] === 'number' ||
        item['type'] === 'boolean' ||
        item['type'] === 'json'
          ? item['type']
          : 'string',
      required: typeof item['required'] === 'boolean' ? item['required'] : true,
      ...(typeof item['description'] === 'string' ? { description: item['description'] } : {}),
      ...(item['defaultValue'] !== undefined
        ? { defaultValue: item['defaultValue'] as InputFieldDefinition['defaultValue'] }
        : {}),
    });
  }
  return { fields };
}

function serializeToNodeConfig(
  next: InputNodeConfig | TransformNodeConfig | LlmNodeConfig | OutputNodeConfig,
): WorkflowNodeConfig {
  return JSON.parse(JSON.stringify(next)) as WorkflowNodeConfig;
}

function normalizeLlmConfig(config: WorkflowNodeConfig): LlmNodeConfig {
  const parsed = LlmNodeConfigSchema.safeParse(config);
  if (parsed.success) {
    return parsed.data;
  }
  const rawPrompt =
    typeof config['prompt'] === 'object' &&
    config['prompt'] !== null &&
    !Array.isArray(config['prompt'])
      ? (config['prompt'] as LlmPromptBinding)
      : ({
          type: 'reference',
          reference: { source: 'input', field: 'prompt', path: [] },
        } as LlmPromptBinding);
  return {
    provider: 'gemini',
    prompt: rawPrompt,
    ...(typeof config['systemInstruction'] === 'string' &&
    config['systemInstruction'].trim().length > 0
      ? { systemInstruction: config['systemInstruction'] }
      : {}),
    ...(typeof config['maxTokens'] === 'number' && Number.isInteger(config['maxTokens'])
      ? { maxTokens: config['maxTokens'] }
      : { maxTokens: LLM_DEFAULT_MAX_TOKENS }),
  };
}

function normalizeTransformConfig(config: WorkflowNodeConfig): TransformNodeConfig {
  const parsed = TransformNodeConfigSchema.safeParse(config);
  if (parsed.success) {
    return parsed.data;
  }
  const rawRules = Array.isArray(config['rules']) ? (config['rules'] as TransformRule[]) : [];
  return {
    rules:
      rawRules.length > 0
        ? rawRules
        : [
            {
              operation: 'json_set',
              targetKey: 'result',
              value: { type: 'literal', value: 'ok' },
            },
          ],
  };
}

function normalizeOutputConfig(config: WorkflowNodeConfig): OutputNodeConfig {
  const parsed = OutputNodeConfigSchema.safeParse(config);
  if (parsed.success) {
    return parsed.data;
  }
  const rawMap =
    typeof config['payloadMapping'] === 'object' &&
    config['payloadMapping'] !== null &&
    !Array.isArray(config['payloadMapping'])
      ? (config['payloadMapping'] as Record<string, ValueBinding>)
      : { result: { type: 'literal', value: 'ok' } as ValueBinding };
  return { payloadMapping: rawMap };
}

export function NodeConfigInspector({
  node,
  allNodes,
  edges,
  readOnly,
  onUpdateConfig,
  onConnectToNode,
  onRemoveEdge,
  onRemoveNode,
}: {
  readonly node: WorkflowNode;
  readonly allNodes: readonly WorkflowNode[];
  readonly edges: readonly WorkflowEdge[];
  readonly readOnly: boolean;
  readonly onUpdateConfig: (nodeId: string, config: WorkflowNodeConfig) => void;
  readonly onConnectToNode: (sourceId: string, targetId: string) => void;
  readonly onRemoveEdge: (edgeId: string) => void;
  readonly onRemoveNode: (nodeId: string) => void;
}) {
  const [connectTargetId, setConnectTargetId] = useState('');
  const [newOutputKey, setNewOutputKey] = useState('');

  const inputNodes = allNodes.filter((item) => item.type === 'INPUT');
  const inputFieldOptions: string[] = [];
  for (const inputNode of inputNodes) {
    const rawFields = Array.isArray(inputNode.config['fields']) ? inputNode.config['fields'] : [];
    for (const rawField of rawFields) {
      if (typeof rawField === 'object' && rawField !== null) {
        const fname = (rawField as { name?: unknown }).name;
        if (
          typeof fname === 'string' &&
          fname.trim().length > 0 &&
          !inputFieldOptions.includes(fname)
        ) {
          inputFieldOptions.push(fname);
        }
      }
    }
  }

  const upstreamNodeIds = allNodes
    .filter((item) => item.id !== node.id && item.type !== 'OUTPUT')
    .map((item) => item.id);

  const validConnectTargets = allNodes.filter(
    (item) =>
      item.id !== node.id &&
      item.type !== 'INPUT' &&
      node.type !== 'OUTPUT' &&
      !edges.some((edge) => edge.source === node.id && edge.target === item.id),
  );

  const incidentEdges = edges.filter((edge) => edge.source === node.id || edge.target === node.id);
  const configIssues = getTypedNodeValidationIssues(node);

  return (
    <aside
      className="ff-card"
      aria-label="Node Inspector"
      style={{ display: 'flex', flexDirection: 'column', gap: '0.9rem' }}
    >
      <datalist id="ff-input-field-suggestions">
        {inputFieldOptions.map((fieldName) => (
          <option key={fieldName} value={fieldName} />
        ))}
      </datalist>
      <datalist id="ff-upstream-node-suggestions">
        {upstreamNodeIds.map((id) => (
          <option key={id} value={id} />
        ))}
      </datalist>

      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
        }}
      >
        <div>
          <span style={{ fontSize: '0.75rem', color: 'var(--ff-text-muted)' }}>Selected Node</span>
          <h3 className="ff-card-title ff-mono">{node.id}</h3>
        </div>
        <div style={{ display: 'flex', alignItems: 'center', gap: '0.4rem' }}>
          <StatusBadge label={node.type} />
          {!readOnly ? (
            <button
              type="button"
              className="ff-btn ff-btn-danger ff-btn-sm"
              onClick={() => onRemoveNode(node.id)}
            >
              Remove Node
            </button>
          ) : null}
        </div>
      </div>

      {configIssues.length > 0 ? (
        <div className="ff-alert" data-tone="warning">
          <strong>Configuration checks</strong>
          <ul style={{ paddingLeft: '1.1rem', fontSize: '0.78rem' }}>
            {configIssues.map((msg, idx) => (
              <li key={idx}>{msg}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {node.type === 'INPUT' ? (
        <InputNodeInspectorSection
          config={normalizeInputConfig(node.config)}
          disabled={readOnly}
          onChange={(next) => onUpdateConfig(node.id, serializeToNodeConfig(next))}
        />
      ) : node.type === 'TRANSFORM' ? (
        <TransformNodeInspectorSection
          config={normalizeTransformConfig(node.config)}
          disabled={readOnly}
          inputFieldOptions={inputFieldOptions}
          upstreamNodeIds={upstreamNodeIds}
          onChange={(next) => onUpdateConfig(node.id, serializeToNodeConfig(next))}
        />
      ) : node.type === 'LLM' ? (
        <LlmNodeInspectorSection
          config={normalizeLlmConfig(node.config)}
          disabled={readOnly}
          inputFieldOptions={inputFieldOptions}
          upstreamNodeIds={upstreamNodeIds}
          onChange={(next) => onUpdateConfig(node.id, serializeToNodeConfig(next))}
        />
      ) : node.type === 'OUTPUT' ? (
        <OutputNodeInspectorSection
          config={normalizeOutputConfig(node.config)}
          disabled={readOnly}
          newKey={newOutputKey}
          onNewKeyChange={setNewOutputKey}
          inputFieldOptions={inputFieldOptions}
          upstreamNodeIds={upstreamNodeIds}
          onChange={(next) => onUpdateConfig(node.id, serializeToNodeConfig(next))}
        />
      ) : (
        <div className="ff-alert" data-tone="info">
          <span>
            Node type <strong>{node.type}</strong> is preserved read-only. Editing is supported for
            INPUT, TRANSFORM, LLM (Gemini), and OUTPUT nodes.
          </span>
          <pre className="ff-code-block">{JSON.stringify(node.config, null, 2)}</pre>
        </div>
      )}

      <div style={{ borderTop: '1px solid var(--ff-border)', paddingTop: '0.75rem' }}>
        <h4 style={{ fontSize: '0.82rem', fontWeight: 600, marginBottom: '0.5rem' }}>
          Connections ({incidentEdges.length})
        </h4>

        {incidentEdges.length > 0 ? (
          <ul
            style={{
              listStyle: 'none',
              display: 'flex',
              flexDirection: 'column',
              gap: '0.35rem',
              marginBottom: '0.65rem',
            }}
          >
            {incidentEdges.map((edge) => (
              <li
                key={edge.id}
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '0.5rem',
                  fontSize: '0.8rem',
                  padding: '0.35rem 0.5rem',
                  background: 'var(--ff-bg)',
                  borderRadius: '6px',
                }}
              >
                <span className="ff-mono">
                  {edge.source} &rarr; {edge.target}
                </span>
                {!readOnly ? (
                  <button
                    type="button"
                    className="ff-btn ff-btn-sm"
                    onClick={() => onRemoveEdge(edge.id)}
                  >
                    Disconnect
                  </button>
                ) : null}
              </li>
            ))}
          </ul>
        ) : (
          <p style={{ fontSize: '0.78rem', color: 'var(--ff-text-muted)', marginBottom: '0.6rem' }}>
            No edges attached to this node yet.
          </p>
        )}

        {!readOnly && validConnectTargets.length > 0 ? (
          <div style={{ display: 'flex', gap: '0.45rem', alignItems: 'center' }}>
            <select
              aria-label="Connect to target node"
              className="ff-select"
              value={connectTargetId}
              onChange={(e) => setConnectTargetId(e.target.value)}
            >
              <option value="">Connect to node...</option>
              {validConnectTargets.map((target) => (
                <option key={target.id} value={target.id}>
                  {target.id} ({target.type})
                </option>
              ))}
            </select>
            <button
              type="button"
              className="ff-btn ff-btn-sm"
              disabled={!connectTargetId}
              onClick={() => {
                if (connectTargetId) {
                  onConnectToNode(node.id, connectTargetId);
                  setConnectTargetId('');
                }
              }}
            >
              Connect
            </button>
          </div>
        ) : null}
      </div>
    </aside>
  );
}

function InputNodeInspectorSection({
  config,
  disabled,
  onChange,
}: {
  readonly config: InputNodeConfig;
  readonly disabled: boolean;
  readonly onChange: (next: InputNodeConfig) => void;
}) {
  const updateField = (index: number, nextField: InputFieldDefinition) => {
    const nextFields = config.fields.map((f, i) => (i === index ? nextField : f));
    onChange({ fields: nextFields });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="ff-label">Input Fields ({config.fields.length})</span>
        {!disabled ? (
          <button
            type="button"
            className="ff-btn ff-btn-sm"
            onClick={() =>
              onChange({
                fields: [
                  ...config.fields,
                  {
                    name: `field${config.fields.length + 1}`,
                    type: 'string',
                    required: true,
                  },
                ],
              })
            }
          >
            + Add Field
          </button>
        ) : null}
      </div>

      {config.fields.map((field, index) => (
        <div
          key={index}
          className="ff-card ff-card-compact"
          style={{
            background: 'var(--ff-bg-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.45rem',
          }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 100px', gap: '0.45rem' }}>
            <div className="ff-field">
              <label className="ff-label" htmlFor={`in-name-${index}`}>
                Field Name
              </label>
              <input
                id={`in-name-${index}`}
                type="text"
                className="ff-input ff-mono"
                value={field.name}
                disabled={disabled}
                onChange={(e) => updateField(index, { ...field, name: e.target.value })}
              />
            </div>

            <div className="ff-field">
              <label className="ff-label" htmlFor={`in-type-${index}`}>
                Type
              </label>
              <select
                id={`in-type-${index}`}
                className="ff-select"
                value={field.type}
                disabled={disabled}
                onChange={(e) => {
                  const nextType = e.target.value as InputFieldType;
                  const { defaultValue: _removed, ...rest } = field;
                  updateField(index, { ...rest, type: nextType });
                }}
              >
                <option value="string">string</option>
                <option value="number">number</option>
                <option value="boolean">boolean</option>
                <option value="json">json</option>
              </select>
            </div>
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
            <label
              style={{
                display: 'inline-flex',
                gap: '0.4rem',
                alignItems: 'center',
                fontSize: '0.8rem',
              }}
            >
              <input
                type="checkbox"
                checked={field.required}
                disabled={disabled}
                onChange={(e) => updateField(index, { ...field, required: e.target.checked })}
              />
              Required
            </label>
            {!disabled ? (
              <button
                type="button"
                className="ff-btn ff-btn-sm ff-btn-danger"
                onClick={() =>
                  onChange({
                    fields: config.fields.filter((_, i) => i !== index),
                  })
                }
              >
                Remove
              </button>
            ) : null}
          </div>
        </div>
      ))}
    </div>
  );
}

function TransformNodeInspectorSection({
  config,
  disabled,
  inputFieldOptions,
  upstreamNodeIds,
  onChange,
}: {
  readonly config: TransformNodeConfig;
  readonly disabled: boolean;
  readonly inputFieldOptions: readonly string[];
  readonly upstreamNodeIds: readonly string[];
  readonly onChange: (next: TransformNodeConfig) => void;
}) {
  const updateRule = (index: number, nextRule: TransformRule) => {
    onChange({
      rules: config.rules.map((r, i) => (i === index ? nextRule : r)),
    });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
        <span className="ff-label">Transform Rules ({config.rules.length})</span>
        {!disabled ? (
          <button
            type="button"
            className="ff-btn ff-btn-sm"
            onClick={() =>
              onChange({
                rules: [
                  ...config.rules,
                  {
                    operation: 'json_set',
                    targetKey: `key${config.rules.length + 1}`,
                    value: { type: 'literal', value: 'ok' },
                  },
                ],
              })
            }
          >
            + Add Rule
          </button>
        ) : null}
      </div>

      {config.rules.map((rule, index) => (
        <div
          key={index}
          className="ff-card ff-card-compact"
          style={{
            background: 'var(--ff-bg-subtle)',
            display: 'flex',
            flexDirection: 'column',
            gap: '0.5rem',
          }}
        >
          <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.45rem' }}>
            <div className="ff-field">
              <label className="ff-label" htmlFor={`tx-op-${index}`}>
                Operation
              </label>
              <select
                id={`tx-op-${index}`}
                className="ff-select"
                value={rule.operation}
                disabled={disabled}
                onChange={(e) => {
                  const op = e.target.value as TransformRule['operation'];
                  const defaultField = inputFieldOptions[0] ?? 'inputValue';
                  if (op === 'json_pick') {
                    updateRule(index, {
                      operation: 'json_pick',
                      targetKey: rule.targetKey,
                      source: { source: 'input', field: defaultField, path: [] },
                    });
                  } else if (op === 'json_set') {
                    updateRule(index, {
                      operation: 'json_set',
                      targetKey: rule.targetKey,
                      value: { type: 'literal', value: 'ok' },
                    });
                  } else if (op === 'template_string') {
                    updateRule(index, {
                      operation: 'template_string',
                      targetKey: rule.targetKey,
                      segments: [{ type: 'text', text: 'Result: ' }],
                    });
                  } else {
                    updateRule(index, {
                      operation: 'math_op',
                      targetKey: rule.targetKey,
                      operator: 'multiply',
                      left: {
                        type: 'reference',
                        reference: { source: 'input', field: defaultField, path: [] },
                      },
                      right: { type: 'literal', value: 2 },
                    });
                  }
                }}
              >
                <option value="json_pick">json_pick</option>
                <option value="json_set">json_set</option>
                <option value="template_string">template_string</option>
                <option value="math_op">math_op</option>
              </select>
            </div>

            <div className="ff-field">
              <label className="ff-label" htmlFor={`tx-key-${index}`}>
                Target Key
              </label>
              <input
                id={`tx-key-${index}`}
                type="text"
                className="ff-input ff-mono"
                value={rule.targetKey}
                disabled={disabled}
                onChange={(e) => updateRule(index, { ...rule, targetKey: e.target.value })}
              />
            </div>
          </div>

          {rule.operation === 'json_pick' ? (
            <ValueReferenceEditor
              reference={rule.source}
              disabled={disabled}
              inputFieldOptions={inputFieldOptions}
              upstreamNodeIds={upstreamNodeIds}
              onChange={(source) => updateRule(index, { ...rule, source })}
            />
          ) : null}

          {rule.operation === 'json_set' ? (
            <ValueBindingEditor
              label="Assigned Value"
              binding={rule.value}
              disabled={disabled}
              inputFieldOptions={inputFieldOptions}
              upstreamNodeIds={upstreamNodeIds}
              onChange={(value) => updateRule(index, { ...rule, value })}
            />
          ) : null}

          {rule.operation === 'math_op' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
              <div className="ff-field">
                <label className="ff-label">Operator</label>
                <select
                  className="ff-select"
                  value={rule.operator}
                  disabled={disabled}
                  onChange={(e) =>
                    updateRule(index, { ...rule, operator: e.target.value as MathOperator })
                  }
                >
                  <option value="add">add (+)</option>
                  <option value="subtract">subtract (-)</option>
                  <option value="multiply">multiply (*)</option>
                  <option value="divide">divide (/)</option>
                </select>
              </div>
              <ValueBindingEditor
                label="Left Operand"
                binding={rule.left}
                disabled={disabled}
                inputFieldOptions={inputFieldOptions}
                upstreamNodeIds={upstreamNodeIds}
                numericLiteralOnly
                onChange={(left) => updateRule(index, { ...rule, left })}
              />
              <ValueBindingEditor
                label="Right Operand"
                binding={rule.right}
                disabled={disabled}
                inputFieldOptions={inputFieldOptions}
                upstreamNodeIds={upstreamNodeIds}
                numericLiteralOnly
                onChange={(right) => updateRule(index, { ...rule, right })}
              />
            </div>
          ) : null}

          {rule.operation === 'template_string' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '0.4rem' }}>
              <div
                style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}
              >
                <span className="ff-label">Template Segments ({rule.segments.length})</span>
                {!disabled ? (
                  <div style={{ display: 'flex', gap: '0.3rem' }}>
                    <button
                      type="button"
                      className="ff-btn ff-btn-sm"
                      onClick={() =>
                        updateRule(index, {
                          ...rule,
                          segments: [...rule.segments, { type: 'text', text: ' ' }],
                        })
                      }
                    >
                      + Text
                    </button>
                    <button
                      type="button"
                      className="ff-btn ff-btn-sm"
                      onClick={() =>
                        updateRule(index, {
                          ...rule,
                          segments: [
                            ...rule.segments,
                            {
                              type: 'reference',
                              reference: {
                                source: 'input',
                                field: inputFieldOptions[0] ?? 'inputValue',
                                path: [],
                              },
                            },
                          ],
                        })
                      }
                    >
                      + Ref
                    </button>
                  </div>
                ) : null}
              </div>

              {rule.segments.map((seg, sIdx) => (
                <div key={sIdx} style={{ display: 'flex', flexDirection: 'column', gap: '0.3rem' }}>
                  {seg.type === 'text' ? (
                    <div style={{ display: 'flex', gap: '0.35rem' }}>
                      <input
                        type="text"
                        className="ff-input"
                        value={seg.text}
                        disabled={disabled}
                        onChange={(e) =>
                          updateRule(index, {
                            ...rule,
                            segments: rule.segments.map((item, j) =>
                              j === sIdx ? { type: 'text', text: e.target.value } : item,
                            ),
                          })
                        }
                      />
                      {!disabled && rule.segments.length > 1 ? (
                        <button
                          type="button"
                          className="ff-btn ff-btn-sm"
                          onClick={() =>
                            updateRule(index, {
                              ...rule,
                              segments: rule.segments.filter((_, j) => j !== sIdx),
                            })
                          }
                        >
                          &times;
                        </button>
                      ) : null}
                    </div>
                  ) : (
                    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.25rem' }}>
                      <ValueReferenceEditor
                        reference={seg.reference}
                        disabled={disabled}
                        inputFieldOptions={inputFieldOptions}
                        upstreamNodeIds={upstreamNodeIds}
                        onChange={(nextRef) =>
                          updateRule(index, {
                            ...rule,
                            segments: rule.segments.map((item, j) =>
                              j === sIdx ? { type: 'reference', reference: nextRef } : item,
                            ),
                          })
                        }
                      />
                      {!disabled && rule.segments.length > 1 ? (
                        <button
                          type="button"
                          className="ff-btn ff-btn-sm"
                          onClick={() =>
                            updateRule(index, {
                              ...rule,
                              segments: rule.segments.filter((_, j) => j !== sIdx),
                            })
                          }
                        >
                          Remove segment
                        </button>
                      ) : null}
                    </div>
                  )}
                </div>
              ))}
            </div>
          ) : null}

          {!disabled && config.rules.length > 1 ? (
            <div style={{ display: 'flex', justifyContent: 'flex-end' }}>
              <button
                type="button"
                className="ff-btn ff-btn-sm ff-btn-danger"
                onClick={() => onChange({ rules: config.rules.filter((_, i) => i !== index) })}
              >
                Remove Rule
              </button>
            </div>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function OutputNodeInspectorSection({
  config,
  disabled,
  newKey,
  onNewKeyChange,
  inputFieldOptions,
  upstreamNodeIds,
  onChange,
}: {
  readonly config: OutputNodeConfig;
  readonly disabled: boolean;
  readonly newKey: string;
  readonly onNewKeyChange: (val: string) => void;
  readonly inputFieldOptions: readonly string[];
  readonly upstreamNodeIds: readonly string[];
  readonly onChange: (next: OutputNodeConfig) => void;
}) {
  const entries = Object.entries(config.payloadMapping);

  const handleAddKey = () => {
    const candidate = newKey.trim() || `output${entries.length + 1}`;
    if (Object.prototype.hasOwnProperty.call(config.payloadMapping, candidate)) {
      return;
    }
    onChange({
      payloadMapping: {
        ...config.payloadMapping,
        [candidate]:
          upstreamNodeIds.length > 0
            ? {
                type: 'reference',
                reference: { source: 'node_output', nodeId: upstreamNodeIds[0]!, path: [] },
              }
            : { type: 'literal', value: 'ok' },
      },
    });
    onNewKeyChange('');
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.65rem' }}>
      <span className="ff-label">Output Payload Mapping ({entries.length})</span>

      {!disabled ? (
        <div style={{ display: 'flex', gap: '0.4rem' }}>
          <input
            type="text"
            className="ff-input ff-mono"
            placeholder="New output field name..."
            value={newKey}
            onChange={(e) => onNewKeyChange(e.target.value)}
          />
          <button type="button" className="ff-btn ff-btn-sm" onClick={handleAddKey}>
            + Add Output
          </button>
        </div>
      ) : null}

      {entries.map(([key, binding]) => (
        <div key={key} style={{ display: 'flex', flexDirection: 'column', gap: '0.35rem' }}>
          <ValueBindingEditor
            label={`Field: ${key}`}
            binding={binding}
            disabled={disabled}
            inputFieldOptions={inputFieldOptions}
            upstreamNodeIds={upstreamNodeIds}
            onChange={(nextBinding) =>
              onChange({
                payloadMapping: {
                  ...config.payloadMapping,
                  [key]: nextBinding,
                },
              })
            }
          />
          {!disabled && entries.length > 1 ? (
            <button
              type="button"
              className="ff-btn ff-btn-sm ff-btn-danger"
              style={{ alignSelf: 'flex-end' }}
              onClick={() => {
                const nextMapping = { ...config.payloadMapping };
                delete nextMapping[key];
                onChange({ payloadMapping: nextMapping });
              }}
            >
              Remove Output &ldquo;{key}&rdquo;
            </button>
          ) : null}
        </div>
      ))}
    </div>
  );
}

function LlmNodeInspectorSection({
  config,
  disabled,
  inputFieldOptions,
  upstreamNodeIds,
  onChange,
}: {
  readonly config: LlmNodeConfig;
  readonly disabled: boolean;
  readonly inputFieldOptions: readonly string[];
  readonly upstreamNodeIds: readonly string[];
  readonly onChange: (next: LlmNodeConfig) => void;
}) {
  const promptMode = config.prompt.type;
  const maxTokensValue = config.maxTokens ?? LLM_DEFAULT_MAX_TOKENS;

  const updateSystemInstruction = (rawValue: string) => {
    const { systemInstruction: _removed, ...rest } = config;
    if (rawValue.trim().length === 0) {
      onChange(rest);
      return;
    }
    onChange({
      ...rest,
      systemInstruction: rawValue,
    });
  };

  const updatePromptMode = (nextMode: 'literal' | 'reference') => {
    if (nextMode === 'literal') {
      onChange({
        ...config,
        prompt: {
          type: 'literal',
          value: 'Summarize the provided workflow input concisely.',
        },
      });
    } else {
      onChange({
        ...config,
        prompt: {
          type: 'reference',
          reference: {
            source: 'input',
            field: inputFieldOptions[0] ?? 'prompt',
            path: [],
          },
        },
      });
    }
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.75rem' }}>
      <div className="ff-alert" data-tone="info" style={{ fontSize: '0.78rem' }}>
        <strong>Provider: Gemini</strong>
        <span>
          The model ID and API key are configured exclusively on the worker (
          <code className="ff-mono">GEMINI_MODEL</code> /{' '}
          <code className="ff-mono">GEMINI_API_KEY</code>). Actual model availability is determined
          when the worker runs.
        </span>
      </div>

      <div className="ff-field">
        <label className="ff-label" htmlFor="llm-provider">
          Provider
        </label>
        <input
          id="llm-provider"
          type="text"
          className="ff-input ff-mono"
          value="gemini"
          disabled
          readOnly
        />
      </div>

      <div className="ff-field">
        <label className="ff-label" htmlFor="llm-system-instruction">
          System Instruction (optional, separate from user prompt)
        </label>
        <textarea
          id="llm-system-instruction"
          className="ff-textarea"
          value={config.systemInstruction ?? ''}
          disabled={disabled}
          maxLength={LLM_SYSTEM_INSTRUCTION_MAX_LENGTH}
          placeholder="Answer concisely in plain text."
          onChange={(e) => updateSystemInstruction(e.target.value)}
        />
        <span className="ff-help">
          Upstream workflow data is never promoted into system instruction.
        </span>
      </div>

      <div className="ff-field">
        <label className="ff-label" htmlFor="llm-prompt-mode">
          User Prompt Source
        </label>
        <select
          id="llm-prompt-mode"
          className="ff-select"
          value={promptMode}
          disabled={disabled}
          onChange={(e) => updatePromptMode(e.target.value as 'literal' | 'reference')}
        >
          <option value="reference">Reference (input or upstream node output)</option>
          <option value="literal">Literal Prompt Text</option>
        </select>
      </div>

      {config.prompt.type === 'literal' ? (
        <div className="ff-field">
          <label className="ff-label" htmlFor="llm-prompt-literal">
            User Prompt Text
          </label>
          <textarea
            id="llm-prompt-literal"
            className="ff-textarea"
            value={config.prompt.value}
            disabled={disabled}
            maxLength={LLM_PROMPT_LITERAL_MAX_LENGTH}
            onChange={(e) =>
              onChange({
                ...config,
                prompt: {
                  type: 'literal',
                  value: e.target.value,
                },
              })
            }
          />
        </div>
      ) : (
        <ValueReferenceEditor
          reference={config.prompt.reference}
          disabled={disabled}
          inputFieldOptions={inputFieldOptions}
          upstreamNodeIds={upstreamNodeIds}
          onChange={(reference) =>
            onChange({
              ...config,
              prompt: {
                type: 'reference',
                reference,
              },
            })
          }
        />
      )}

      <div className="ff-field">
        <label className="ff-label" htmlFor="llm-max-tokens">
          Max Output Tokens ({LLM_MAX_TOKENS_MIN}&ndash;{LLM_MAX_TOKENS_MAX})
        </label>
        <input
          id="llm-max-tokens"
          type="number"
          min={LLM_MAX_TOKENS_MIN}
          max={LLM_MAX_TOKENS_MAX}
          step={1}
          className="ff-input ff-mono"
          value={maxTokensValue}
          disabled={disabled}
          onChange={(e) => {
            const parsed = Number.parseInt(e.target.value, 10);
            const { maxTokens: _removed, ...rest } = config;
            if (!Number.isInteger(parsed)) {
              onChange(rest);
              return;
            }
            onChange({
              ...rest,
              maxTokens: Math.min(LLM_MAX_TOKENS_MAX, Math.max(LLM_MAX_TOKENS_MIN, parsed)),
            });
          }}
        />
      </div>
    </div>
  );
}

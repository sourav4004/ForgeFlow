'use client';

import type { ValueBinding, ValueReference } from '@flowforge/contracts';

export function ValueReferenceEditor({
  reference,
  disabled,
  inputFieldOptions,
  upstreamNodeIds,
  onChange,
}: {
  readonly reference: ValueReference;
  readonly disabled: boolean;
  readonly inputFieldOptions: readonly string[];
  readonly upstreamNodeIds: readonly string[];
  readonly onChange: (next: ValueReference) => void;
}) {
  const pathText = reference.path.join('.');

  const handlePathChange = (rawText: string) => {
    const trimmed = rawText.trim();
    const nextPath =
      trimmed.length === 0
        ? []
        : rawText
            .split('.')
            .map((segment) => segment.trim())
            .filter((segment) => segment.length > 0);
    onChange({ ...reference, path: nextPath });
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.45rem' }}>
      <div style={{ display: 'grid', gridTemplateColumns: '1fr 1fr', gap: '0.45rem' }}>
        <div className="ff-field">
          <label className="ff-label">Source</label>
          <select
            className="ff-select"
            value={reference.source}
            disabled={disabled}
            onChange={(e) => {
              const nextSource = e.target.value as ValueReference['source'];
              if (nextSource === 'input') {
                onChange({
                  source: 'input',
                  field: inputFieldOptions[0] ?? 'inputValue',
                  path: [],
                });
              } else {
                onChange({
                  source: 'node_output',
                  nodeId: upstreamNodeIds[0] ?? 'transform-1',
                  path: [],
                });
              }
            }}
          >
            <option value="input">Workflow Input</option>
            <option value="node_output">Upstream Node Output</option>
          </select>
        </div>

        {reference.source === 'input' ? (
          <div className="ff-field">
            <label className="ff-label">Input Field</label>
            <input
              type="text"
              className="ff-input ff-mono"
              value={reference.field}
              disabled={disabled}
              list="ff-input-field-suggestions"
              onChange={(e) => onChange({ ...reference, field: e.target.value })}
              placeholder="repository"
            />
          </div>
        ) : (
          <div className="ff-field">
            <label className="ff-label">Producer Node ID</label>
            <input
              type="text"
              className="ff-input ff-mono"
              value={reference.nodeId}
              disabled={disabled}
              list="ff-upstream-node-suggestions"
              onChange={(e) => onChange({ ...reference, nodeId: e.target.value })}
              placeholder="transform-1"
            />
          </div>
        )}
      </div>

      <div className="ff-field">
        <label className="ff-label">Nested Property Path (dot-separated, optional)</label>
        <input
          type="text"
          className="ff-input ff-mono"
          value={pathText}
          disabled={disabled}
          onChange={(e) => handlePathChange(e.target.value)}
          placeholder="empty for top-level value"
        />
      </div>
    </div>
  );
}

type LiteralKind = 'string' | 'number' | 'boolean' | 'json';

function inferLiteralKind(value: unknown): LiteralKind {
  if (typeof value === 'number') return 'number';
  if (typeof value === 'boolean') return 'boolean';
  if (typeof value === 'string') return 'string';
  return 'json';
}

export function ValueBindingEditor({
  label,
  binding,
  disabled,
  inputFieldOptions,
  upstreamNodeIds,
  numericLiteralOnly = false,
  onChange,
}: {
  readonly label: string;
  readonly binding: ValueBinding;
  readonly disabled: boolean;
  readonly inputFieldOptions: readonly string[];
  readonly upstreamNodeIds: readonly string[];
  readonly numericLiteralOnly?: boolean;
  readonly onChange: (next: ValueBinding) => void;
}) {
  const literalKind = binding.type === 'literal' ? inferLiteralKind(binding.value) : 'string';

  return (
    <div
      className="ff-card ff-card-compact"
      style={{
        background: 'var(--ff-bg)',
        display: 'flex',
        flexDirection: 'column',
        gap: '0.5rem',
      }}
    >
      <div
        style={{
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.5rem',
        }}
      >
        <span className="ff-label">{label}</span>
        <select
          aria-label={`${label} binding type`}
          className="ff-select"
          style={{ width: 'auto' }}
          value={binding.type}
          disabled={disabled}
          onChange={(e) => {
            const nextType = e.target.value as ValueBinding['type'];
            if (nextType === 'literal') {
              onChange({
                type: 'literal',
                value: numericLiteralOnly ? 1 : 'value',
              });
            } else {
              onChange({
                type: 'reference',
                reference: {
                  source: 'input',
                  field: inputFieldOptions[0] ?? 'inputValue',
                  path: [],
                },
              });
            }
          }}
        >
          <option value="reference">Reference</option>
          <option value="literal">Literal</option>
        </select>
      </div>

      {binding.type === 'reference' ? (
        <ValueReferenceEditor
          reference={binding.reference}
          disabled={disabled}
          inputFieldOptions={inputFieldOptions}
          upstreamNodeIds={upstreamNodeIds}
          onChange={(nextRef) => onChange({ type: 'reference', reference: nextRef })}
        />
      ) : numericLiteralOnly ? (
        <div className="ff-field">
          <label className="ff-label">Numeric Value</label>
          <input
            type="number"
            className="ff-input ff-mono"
            value={typeof binding.value === 'number' ? String(binding.value) : '0'}
            disabled={disabled}
            onChange={(e) => {
              const num = Number(e.target.value);
              onChange({
                type: 'literal',
                value: Number.isFinite(num) ? num : 0,
              });
            }}
          />
        </div>
      ) : (
        <div
          style={{ display: 'grid', gridTemplateColumns: '110px minmax(0, 1fr)', gap: '0.45rem' }}
        >
          <div className="ff-field">
            <label className="ff-label">Literal Type</label>
            <select
              className="ff-select"
              value={literalKind}
              disabled={disabled}
              onChange={(e) => {
                const nextKind = e.target.value as LiteralKind;
                if (nextKind === 'number') onChange({ type: 'literal', value: 0 });
                else if (nextKind === 'boolean') onChange({ type: 'literal', value: true });
                else if (nextKind === 'json') onChange({ type: 'literal', value: {} });
                else onChange({ type: 'literal', value: '' });
              }}
            >
              <option value="string">string</option>
              <option value="number">number</option>
              <option value="boolean">boolean</option>
              <option value="json">json</option>
            </select>
          </div>

          <div className="ff-field">
            <label className="ff-label">Value</label>
            {literalKind === 'boolean' ? (
              <select
                className="ff-select"
                value={binding.value === true ? 'true' : 'false'}
                disabled={disabled}
                onChange={(e) => onChange({ type: 'literal', value: e.target.value === 'true' })}
              >
                <option value="true">true</option>
                <option value="false">false</option>
              </select>
            ) : literalKind === 'number' ? (
              <input
                type="number"
                className="ff-input ff-mono"
                value={typeof binding.value === 'number' ? String(binding.value) : '0'}
                disabled={disabled}
                onChange={(e) => {
                  const num = Number(e.target.value);
                  onChange({ type: 'literal', value: Number.isFinite(num) ? num : 0 });
                }}
              />
            ) : literalKind === 'json' ? (
              <input
                type="text"
                className="ff-input ff-mono"
                value={JSON.stringify(binding.value)}
                disabled={disabled}
                onChange={(e) => {
                  try {
                    const parsedJson = JSON.parse(e.target.value) as unknown;
                    onChange({
                      type: 'literal',
                      value: parsedJson as typeof binding.value,
                    });
                  } catch {
                    // Wait until valid JSON is entered
                  }
                }}
              />
            ) : (
              <input
                type="text"
                className="ff-input"
                value={typeof binding.value === 'string' ? binding.value : ''}
                disabled={disabled}
                onChange={(e) => onChange({ type: 'literal', value: e.target.value })}
              />
            )}
          </div>
        </div>
      )}
    </div>
  );
}

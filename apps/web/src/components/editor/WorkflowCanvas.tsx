'use client';

import { useRef, useState } from 'react';
import type { WorkflowGraph, WorkflowNode, WorkflowNodePosition } from '@flowforge/contracts';
import { StatusBadge } from '../ui';

const NODE_WIDTH = 224;
const NODE_HEIGHT = 104;

function summarizeNodeConfig(node: WorkflowNode): string {
  if (node.type === 'INPUT') {
    const fields = Array.isArray(node.config['fields']) ? node.config['fields'].length : 0;
    return `${fields} input field${fields === 1 ? '' : 's'}`;
  }
  if (node.type === 'TRANSFORM') {
    const rules = Array.isArray(node.config['rules']) ? node.config['rules'].length : 0;
    return `${rules} transform rule${rules === 1 ? '' : 's'}`;
  }
  if (node.type === 'LLM') {
    const provider =
      typeof node.config['provider'] === 'string' ? node.config['provider'] : 'gemini';
    const maxTokens =
      typeof node.config['maxTokens'] === 'number' ? ` · max ${node.config['maxTokens']} tok` : '';
    return `${provider} (worker model)${maxTokens}`;
  }
  if (node.type === 'OUTPUT') {
    const mapping =
      typeof node.config['payloadMapping'] === 'object' && node.config['payloadMapping'] !== null
        ? Object.keys(node.config['payloadMapping']).length
        : 0;
    return `${mapping} output mapping${mapping === 1 ? '' : 's'}`;
  }
  return `${node.type} node`;
}

export function WorkflowCanvas({
  graph,
  selectedNodeId,
  connectSourceId,
  readOnly,
  onSelectNode,
  onMoveNode,
  onStartConnect,
  onCompleteConnect,
  onCancelConnect,
  onRemoveEdge,
}: {
  readonly graph: WorkflowGraph;
  readonly selectedNodeId: string | null;
  readonly connectSourceId: string | null;
  readonly readOnly: boolean;
  readonly onSelectNode: (nodeId: string) => void;
  readonly onMoveNode: (nodeId: string, position: WorkflowNodePosition) => void;
  readonly onStartConnect: (sourceNodeId: string) => void;
  readonly onCompleteConnect: (targetNodeId: string) => void;
  readonly onCancelConnect: () => void;
  readonly onRemoveEdge: (edgeId: string) => void;
}) {
  const dragStateRef = useRef<{
    nodeId: string;
    startClientX: number;
    startClientY: number;
    origX: number;
    origY: number;
  } | null>(null);
  const [draggingNodeId, setDraggingNodeId] = useState<string | null>(null);

  const nodesById = new Map(graph.nodes.map((n) => [n.id, n] as const));

  const maxX = Math.max(920, ...graph.nodes.map((n) => n.position.x + NODE_WIDTH + 80));
  const maxY = Math.max(460, ...graph.nodes.map((n) => n.position.y + NODE_HEIGHT + 80));

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '0.5rem' }}>
      {connectSourceId ? (
        <div
          className="ff-alert"
          data-tone="info"
          style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}
        >
          <span>
            Linking from <strong className="ff-mono">{connectSourceId}</strong> &mdash; click an
            input port on a target node.
          </span>
          <button type="button" className="ff-btn ff-btn-sm" onClick={onCancelConnect}>
            Cancel link
          </button>
        </div>
      ) : null}

      <div className="ff-canvas-frame" aria-label="Workflow DAG Canvas">
        <div
          className="ff-canvas-stage"
          style={{ width: `${maxX}px`, height: `${maxY}px` }}
          onPointerMove={(e) => {
            const drag = dragStateRef.current;
            if (!drag || readOnly) return;
            const dx = e.clientX - drag.startClientX;
            const dy = e.clientY - drag.startClientY;
            onMoveNode(drag.nodeId, { x: drag.origX + dx, y: drag.origY + dy });
          }}
          onPointerUp={() => {
            dragStateRef.current = null;
            setDraggingNodeId(null);
          }}
        >
          <svg
            width={maxX}
            height={maxY}
            style={{ position: 'absolute', inset: 0, pointerEvents: 'none' }}
            aria-hidden="true"
          >
            <defs>
              <marker
                id="ff-arrow"
                markerWidth="10"
                markerHeight="10"
                refX="8"
                refY="3.5"
                orient="auto"
              >
                <polygon points="0 0, 9 3.5, 0 7" fill="#60a5fa" />
              </marker>
            </defs>
            {graph.edges.map((edge) => {
              const source = nodesById.get(edge.source);
              const target = nodesById.get(edge.target);
              if (!source || !target) {
                return null;
              }
              const x1 = source.position.x + NODE_WIDTH;
              const y1 = source.position.y + NODE_HEIGHT / 2;
              const x2 = target.position.x;
              const y2 = target.position.y + NODE_HEIGHT / 2;
              const controlOffset = Math.max(48, Math.abs(x2 - x1) * 0.45);
              const d = `M ${x1} ${y1} C ${x1 + controlOffset} ${y1}, ${x2 - controlOffset} ${y2}, ${x2} ${y2}`;
              const midX = (x1 + x2) / 2;
              const midY = (y1 + y2) / 2;

              return (
                <g key={edge.id} style={{ pointerEvents: 'auto' }}>
                  <path
                    d={d}
                    stroke="#3b82f6"
                    strokeWidth="2.2"
                    fill="none"
                    markerEnd="url(#ff-arrow)"
                  />
                  {!readOnly ? (
                    <g
                      style={{ cursor: 'pointer' }}
                      onClick={() => onRemoveEdge(edge.id)}
                      role="button"
                      aria-label={`Remove edge ${edge.source} to ${edge.target}`}
                    >
                      <circle cx={midX} cy={midY} r="10" fill="#0f172a" stroke="#334155" />
                      <text
                        x={midX}
                        y={midY + 4}
                        textAnchor="middle"
                        fill="#f87171"
                        fontSize="12"
                        fontWeight="700"
                      >
                        ×
                      </text>
                    </g>
                  ) : null}
                </g>
              );
            })}
          </svg>

          {graph.nodes.map((node) => {
            const isSelected = node.id === selectedNodeId;
            const isConnectOrigin = connectSourceId === node.id;
            const canReceiveConnection =
              connectSourceId !== null && connectSourceId !== node.id && node.type !== 'INPUT';

            return (
              <div
                key={node.id}
                className="ff-canvas-node"
                data-selected={isSelected ? 'true' : 'false'}
                data-testid={`canvas-node-${node.id}`}
                style={{
                  left: `${node.position.x}px`,
                  top: `${node.position.y}px`,
                  cursor: draggingNodeId === node.id ? 'grabbing' : readOnly ? 'pointer' : 'grab',
                }}
                onPointerDown={(e) => {
                  onSelectNode(node.id);
                  if (readOnly) return;
                  if ((e.target as HTMLElement).closest('button')) {
                    return;
                  }
                  dragStateRef.current = {
                    nodeId: node.id,
                    startClientX: e.clientX,
                    startClientY: e.clientY,
                    origX: node.position.x,
                    origY: node.position.y,
                  };
                  setDraggingNodeId(node.id);
                }}
                onClick={() => onSelectNode(node.id)}
              >
                <div
                  style={{
                    display: 'flex',
                    alignItems: 'center',
                    justifyContent: 'space-between',
                    gap: '0.4rem',
                  }}
                >
                  <StatusBadge label={node.type} />
                  <span
                    className="ff-mono"
                    style={{ fontSize: '0.7rem', color: 'var(--ff-text-muted)' }}
                  >
                    ({node.position.x}, {node.position.y})
                  </span>
                </div>

                <div className="ff-mono" style={{ fontWeight: 600, fontSize: '0.84rem' }}>
                  {node.id}
                </div>
                <div style={{ fontSize: '0.76rem', color: 'var(--ff-text-secondary)' }}>
                  {summarizeNodeConfig(node)}
                </div>

                {!readOnly ? (
                  <div
                    style={{
                      display: 'flex',
                      justifyContent: 'space-between',
                      gap: '0.35rem',
                      marginTop: '0.25rem',
                    }}
                  >
                    {node.type !== 'INPUT' ? (
                      <button
                        type="button"
                        className="ff-btn ff-btn-sm"
                        style={{
                          padding: '0.2rem 0.45rem',
                          fontSize: '0.72rem',
                          borderColor: canReceiveConnection ? '#60a5fa' : undefined,
                        }}
                        disabled={!canReceiveConnection}
                        onClick={() => onCompleteConnect(node.id)}
                      >
                        &rarr; In
                      </button>
                    ) : (
                      <span />
                    )}

                    {node.type !== 'OUTPUT' ? (
                      <button
                        type="button"
                        className={`ff-btn ff-btn-sm ${isConnectOrigin ? 'ff-btn-primary' : ''}`}
                        style={{ padding: '0.2rem 0.45rem', fontSize: '0.72rem' }}
                        onClick={() =>
                          isConnectOrigin ? onCancelConnect() : onStartConnect(node.id)
                        }
                      >
                        {isConnectOrigin ? 'Linking...' : 'Out \u2192'}
                      </button>
                    ) : null}
                  </div>
                ) : null}
              </div>
            );
          })}
        </div>
      </div>
    </div>
  );
}

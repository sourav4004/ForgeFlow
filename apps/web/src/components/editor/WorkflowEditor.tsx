'use client';

import { useState } from 'react';
import type { WorkflowGraph, WorkflowNodeConfig } from '@flowforge/contracts';
import { ConfirmDialog, EmptyState, ErrorAlert, StatusBadge } from '../ui';
import {
  addNodeToGraph,
  analyzeDraftValidation,
  connectNodesInGraph,
  PHASE_3C_NODE_TYPES,
  removeEdgeFromGraph,
  removeNodeFromGraph,
  updateNodeConfigInGraph,
  updateNodePositionInGraph,
  type Phase3CNodeType,
} from './graph-operations';
import { NodeConfigInspector } from './NodeConfigInspector';
import { WorkflowCanvas } from './WorkflowCanvas';

export function WorkflowEditor({
  graph,
  readOnly,
  dirty,
  saving,
  onChangeGraph,
  onSaveDraft,
  onClearDraft,
}: {
  readonly graph: WorkflowGraph | null;
  readonly readOnly: boolean;
  readonly dirty: boolean;
  readonly saving: boolean;
  readonly onChangeGraph: (next: WorkflowGraph | null) => void;
  readonly onSaveDraft: () => Promise<void>;
  readonly onClearDraft: () => Promise<void>;
}) {
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(graph?.nodes[0]?.id ?? null);
  const [connectSourceId, setConnectSourceId] = useState<string | null>(null);
  const [edgeError, setEdgeError] = useState<string | null>(null);
  const [confirmClearOpen, setConfirmClearOpen] = useState(false);

  const validation = analyzeDraftValidation(graph);

  const activeSelectedNode =
    graph?.nodes.find((n) => n.id === selectedNodeId) ?? graph?.nodes[0] ?? null;

  const handleAddNode = (type: Phase3CNodeType) => {
    setEdgeError(null);
    const baseGraph: WorkflowGraph = graph ?? { nodes: [], edges: [] };
    const result = addNodeToGraph(baseGraph, type);
    onChangeGraph(result.graph);
    setSelectedNodeId(result.node.id);
  };

  const handleRemoveNode = (nodeId: string) => {
    if (!graph) return;
    setEdgeError(null);
    if (connectSourceId === nodeId) {
      setConnectSourceId(null);
    }
    const next = removeNodeFromGraph(graph, nodeId);
    onChangeGraph(next);
    if (selectedNodeId === nodeId) {
      setSelectedNodeId(next.nodes[0]?.id ?? null);
    }
  };

  const handleConnect = (sourceId: string, targetId: string) => {
    if (!graph) return;
    const result = connectNodesInGraph(graph, sourceId, targetId);
    setConnectSourceId(null);
    if (result.error) {
      setEdgeError(result.error);
      return;
    }
    setEdgeError(null);
    onChangeGraph(result.graph);
  };

  return (
    <div style={{ display: 'flex', flexDirection: 'column', gap: '1rem' }}>
      <ConfirmDialog
        open={confirmClearOpen}
        title="Clear Saved Draft Graph?"
        description="This clears Workflow.draftGraph back to SQL NULL without modifying any already published WorkflowVersion snapshots."
        confirmLabel="Clear Draft Graph"
        danger
        busy={saving}
        onCancel={() => setConfirmClearOpen(false)}
        onConfirm={() => {
          setConfirmClearOpen(false);
          setSelectedNodeId(null);
          setConnectSourceId(null);
          void onClearDraft();
        }}
      />

      <div
        className="ff-card ff-card-compact"
        style={{
          display: 'flex',
          flexWrap: 'wrap',
          alignItems: 'center',
          justifyContent: 'space-between',
          gap: '0.75rem',
        }}
      >
        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.45rem', alignItems: 'center' }}>
          {!readOnly ? (
            <>
              {PHASE_3C_NODE_TYPES.map((type) => (
                <button
                  key={type}
                  type="button"
                  className="ff-btn ff-btn-sm"
                  onClick={() => handleAddNode(type)}
                  disabled={saving}
                >
                  + {type}
                </button>
              ))}
            </>
          ) : (
            <StatusBadge label="Read-Only Canvas (MEMBER)" />
          )}
          <span className="ff-help">
            Supported nodes: INPUT, TRANSFORM, LLM (Gemini), OUTPUT (linear runtime subset).
          </span>
        </div>

        <div style={{ display: 'flex', flexWrap: 'wrap', gap: '0.5rem', alignItems: 'center' }}>
          {validation.isNullDraft ? (
            <StatusBadge label="No Draft Graph (SQL NULL)" />
          ) : !validation.structurallyValid || !validation.publishReady ? (
            <StatusBadge label="Invalid Draft" tone="warning" />
          ) : (
            <StatusBadge label="Publish Ready" tone="success" />
          )}
          {validation.runtimeCompatibility?.status === 'compatible' ? (
            <StatusBadge label="Runtime Compatible" tone="accent" />
          ) : validation.publishReady &&
            validation.runtimeCompatibility?.status === 'incompatible' ? (
            <StatusBadge label="Runtime Unsupported" tone="warning" />
          ) : null}
          {dirty ? <StatusBadge label="Unsaved Changes" tone="warning" /> : null}

          {!readOnly ? (
            <>
              {graph !== null ? (
                <button
                  type="button"
                  className="ff-btn ff-btn-sm ff-btn-danger"
                  disabled={saving}
                  onClick={() => setConfirmClearOpen(true)}
                >
                  Clear Draft
                </button>
              ) : null}
              <button
                type="button"
                className="ff-btn ff-btn-primary ff-btn-sm"
                disabled={saving}
                onClick={() => {
                  void onSaveDraft();
                }}
              >
                {saving ? 'Saving Draft...' : 'Save Draft'}
              </button>
            </>
          ) : null}
        </div>
      </div>

      <ErrorAlert error={edgeError} onDismiss={() => setEdgeError(null)} />

      {validation.structuralMessages.length > 0 ? (
        <div className="ff-alert" data-tone="error">
          <strong>Structural Schema Errors (Draft cannot be saved in this state)</strong>
          <ul style={{ paddingLeft: '1.1rem', fontSize: '0.8rem' }}>
            {validation.structuralMessages.map((msg, idx) => (
              <li key={idx}>{msg}</li>
            ))}
          </ul>
        </div>
      ) : null}

      {validation.blockingIssues.length > 0 ? (
        <div className="ff-alert" data-tone="warning">
          <strong>Publish Readiness Checks ({validation.blockingIssues.length} blocking)</strong>
          <ul style={{ paddingLeft: '1.1rem', fontSize: '0.8rem' }}>
            {validation.blockingIssues.slice(0, 6).map((issue, idx) => (
              <li key={`${issue.code}-${idx}`}>
                <code className="ff-mono">
                  [{issue.stage}:{issue.code}]
                </code>{' '}
                {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {validation.publishReady && validation.runtimeCompatibility?.status === 'incompatible' ? (
        <div className="ff-alert" data-tone="warning">
          <strong>Runtime Unsupported (Draft can still be saved and published)</strong>
          <ul style={{ paddingLeft: '1.1rem', fontSize: '0.8rem' }}>
            {validation.runtimeCompatibility.issues.slice(0, 6).map((issue, idx) => (
              <li key={`${issue.code}-${idx}`}>
                <code className="ff-mono">[{issue.code}]</code> {issue.message}
              </li>
            ))}
          </ul>
        </div>
      ) : null}

      {graph === null || graph.nodes.length === 0 ? (
        <EmptyState
          title={graph === null ? 'Uninitialized draft graph' : 'Empty draft canvas'}
          description={
            readOnly
              ? 'This workflow does not have nodes on its canvas yet.'
              : 'Add INPUT, TRANSFORM, and OUTPUT nodes from the toolbar above to build the workflow graph, then Save Draft.'
          }
          action={
            !readOnly && graph === null ? (
              <button
                type="button"
                className="ff-btn ff-btn-primary ff-btn-sm"
                onClick={() => onChangeGraph({ nodes: [], edges: [] })}
              >
                Initialize Empty Canvas
              </button>
            ) : undefined
          }
        />
      ) : (
        <div className="ff-editor-workspace">
          <WorkflowCanvas
            graph={graph}
            selectedNodeId={activeSelectedNode?.id ?? null}
            connectSourceId={connectSourceId}
            readOnly={readOnly}
            onSelectNode={(id) => setSelectedNodeId(id)}
            onMoveNode={(id, pos) => onChangeGraph(updateNodePositionInGraph(graph, id, pos))}
            onStartConnect={(sourceId) => {
              setEdgeError(null);
              setConnectSourceId(sourceId);
            }}
            onCompleteConnect={(targetId) => {
              if (connectSourceId) {
                handleConnect(connectSourceId, targetId);
              }
            }}
            onCancelConnect={() => setConnectSourceId(null)}
            onRemoveEdge={(edgeId) => onChangeGraph(removeEdgeFromGraph(graph, edgeId))}
          />

          {activeSelectedNode ? (
            <NodeConfigInspector
              node={activeSelectedNode}
              allNodes={graph.nodes}
              edges={graph.edges}
              readOnly={readOnly}
              onUpdateConfig={(nodeId: string, config: WorkflowNodeConfig) =>
                onChangeGraph(updateNodeConfigInGraph(graph, nodeId, config))
              }
              onConnectToNode={handleConnect}
              onRemoveEdge={(edgeId) => onChangeGraph(removeEdgeFromGraph(graph, edgeId))}
              onRemoveNode={handleRemoveNode}
            />
          ) : null}
        </div>
      )}
    </div>
  );
}

import { useState } from 'react';
import { render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import type { WorkflowGraph } from '@flowforge/contracts';
import {
  addNodeToGraph,
  analyzeDraftValidation,
  connectNodesInGraph,
  removeNodeFromGraph,
} from '../src/components/editor/graph-operations';
import { WorkflowEditor } from '../src/components/editor/WorkflowEditor';
import { buildStarterLinearWorkflowGraph } from '../src/lib/formatters';

describe('Phase 3C Graph Operations & Workflow Editor', () => {
  it('enforces valid DAG connections and node removal invariants in graph-operations', () => {
    let graph: WorkflowGraph = { nodes: [], edges: [] };
    const inputAdded = addNodeToGraph(graph, 'INPUT');
    graph = inputAdded.graph;
    const txAdded = addNodeToGraph(graph, 'TRANSFORM');
    graph = txAdded.graph;
    const outAdded = addNodeToGraph(graph, 'OUTPUT');
    graph = outAdded.graph;

    expect(graph.nodes).toHaveLength(3);

    // Block invalid connections: self-loop, OUTPUT as source, INPUT as target
    expect(connectNodesInGraph(graph, inputAdded.node.id, inputAdded.node.id).error).toBe(
      'A node cannot connect to itself.',
    );
    expect(connectNodesInGraph(graph, outAdded.node.id, txAdded.node.id).error).toBe(
      'OUTPUT nodes cannot have outgoing edges.',
    );
    expect(connectNodesInGraph(graph, txAdded.node.id, inputAdded.node.id).error).toBe(
      'INPUT nodes cannot accept incoming edges.',
    );

    // Connect INPUT -> TRANSFORM -> OUTPUT
    const e1 = connectNodesInGraph(graph, inputAdded.node.id, txAdded.node.id);
    expect(e1.error).toBeUndefined();
    graph = e1.graph;

    const e2 = connectNodesInGraph(graph, txAdded.node.id, outAdded.node.id);
    expect(e2.error).toBeUndefined();
    graph = e2.graph;

    // Duplicate edge blocked
    expect(connectNodesInGraph(graph, inputAdded.node.id, txAdded.node.id).error).toBe(
      `Edge ${inputAdded.node.id} -> ${txAdded.node.id} already exists.`,
    );

    const validation = analyzeDraftValidation(graph);
    expect(validation.structurallyValid).toBe(true);
    expect(validation.publishReady).toBe(true);
    expect(validation.phase3ALinearCompatible).toBe(true);
    expect(validation.topologicalNodeIds).toEqual([
      inputAdded.node.id,
      txAdded.node.id,
      outAdded.node.id,
    ]);

    // Removing TRANSFORM cleans up both incident edges
    const trimmed = removeNodeFromGraph(graph, txAdded.node.id);
    expect(trimmed.nodes).toHaveLength(2);
    expect(trimmed.edges).toHaveLength(0);
  });

  it('adds, connects, edits, saves, clears, and reconstructs workflow graph interactively', async () => {
    const user = userEvent.setup();
    const savedGraphs: Array<WorkflowGraph | null> = [];
    let clearedCount = 0;

    function StatefulEditorHarness({
      initialGraph,
    }: {
      readonly initialGraph: WorkflowGraph | null;
    }) {
      const [graph, setGraph] = useState<WorkflowGraph | null>(initialGraph);
      const [dirty, setDirty] = useState(false);

      return (
        <WorkflowEditor
          graph={graph}
          readOnly={false}
          dirty={dirty}
          saving={false}
          onChangeGraph={(next) => {
            setGraph(next);
            setDirty(true);
          }}
          onSaveDraft={async () => {
            savedGraphs.push(graph);
            setDirty(false);
          }}
          onClearDraft={async () => {
            clearedCount += 1;
            setGraph(null);
            setDirty(false);
          }}
        />
      );
    }

    const { rerender } = render(<StatefulEditorHarness initialGraph={null} />);
    expect(screen.getByText('No Draft Graph (SQL NULL)')).toBeInTheDocument();

    // Add INPUT, TRANSFORM, OUTPUT via toolbar
    await user.click(screen.getByRole('button', { name: '+ INPUT' }));
    await user.click(screen.getByRole('button', { name: '+ TRANSFORM' }));
    await user.click(screen.getByRole('button', { name: '+ OUTPUT' }));

    expect(screen.getByTestId('canvas-node-input-1')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-node-transform-1')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-node-output-1')).toBeInTheDocument();

    // Missing edges -> needs completion before publish
    expect(screen.getByText('Needs Completion Before Publish')).toBeInTheDocument();

    // Select INPUT node and connect it to TRANSFORM via Node Inspector
    await user.click(screen.getByTestId('canvas-node-input-1'));
    await user.selectOptions(screen.getByLabelText('Connect to target node'), 'transform-1');
    await user.click(screen.getByRole('button', { name: 'Connect' }));

    // Edit INPUT field name
    const inputFieldInput = screen.getByLabelText('Field Name');
    await user.clear(inputFieldInput);
    await user.type(inputFieldInput, 'quantity');

    // Select TRANSFORM node, connect to OUTPUT, and change operation to math_op
    await user.click(screen.getByTestId('canvas-node-transform-1'));
    await user.selectOptions(screen.getByLabelText('Connect to target node'), 'output-1');
    await user.click(screen.getByRole('button', { name: 'Connect' }));
    await user.selectOptions(screen.getByLabelText('Operation'), 'math_op');

    // Graph should now be publish-ready & Phase 3A linear compatible
    expect(await screen.findByText('Publish Ready')).toBeInTheDocument();
    expect(screen.getByText('Phase 3A Linear Ready')).toBeInTheDocument();

    await user.click(screen.getByRole('button', { name: 'Save Draft' }));
    await waitFor(() => {
      expect(savedGraphs).toHaveLength(1);
    });

    const persistedGraph = savedGraphs[0]!;
    expect(persistedGraph.nodes).toHaveLength(3);
    expect(persistedGraph.edges).toHaveLength(2);
    expect(persistedGraph.nodes.find((n) => n.id === 'transform-1')?.config).toMatchObject({
      rules: [expect.objectContaining({ operation: 'math_op' })],
    });

    // Clear Draft confirmation modal -> sets null
    await user.click(screen.getByRole('button', { name: 'Clear Draft' }));
    expect(screen.getByText('Clear Saved Draft Graph?')).toBeInTheDocument();
    await user.click(screen.getByRole('button', { name: 'Clear Draft Graph' }));
    expect(clearedCount).toBe(1);

    // Reloading persisted JSON faithfully reconstructs the canvas
    rerender(
      <WorkflowEditor
        graph={persistedGraph}
        readOnly={false}
        dirty={false}
        saving={false}
        onChangeGraph={vi.fn()}
        onSaveDraft={vi.fn().mockResolvedValue(undefined)}
        onClearDraft={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByTestId('canvas-node-input-1')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-node-transform-1')).toBeInTheDocument();
    expect(screen.getByTestId('canvas-node-output-1')).toBeInTheDocument();
    expect(screen.getByLabelText('Remove edge input-1 to transform-1')).toBeInTheDocument();
    expect(screen.getByLabelText('Remove edge transform-1 to output-1')).toBeInTheDocument();
  });

  it('enforces read-only canvas behavior for MEMBER role', () => {
    render(
      <WorkflowEditor
        graph={buildStarterLinearWorkflowGraph()}
        readOnly={true}
        dirty={false}
        saving={false}
        onChangeGraph={vi.fn()}
        onSaveDraft={vi.fn().mockResolvedValue(undefined)}
        onClearDraft={vi.fn().mockResolvedValue(undefined)}
      />,
    );

    expect(screen.getByText('Read-Only Canvas (MEMBER)')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: '+ INPUT' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Save Draft' })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Clear Draft' })).not.toBeInTheDocument();
  });
});

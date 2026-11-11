import { useCallback, useEffect, useMemo, useState, useRef, forwardRef, useImperativeHandle } from 'react';
import {
  ReactFlow,
  addEdge,
  useNodesState,
  useEdgesState,
  Controls,
  MiniMap,
  Background,
  BackgroundVariant,
  type Connection,
  type Edge,
  type IsValidConnection,
  type Node,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { Center, Loader } from '@mantine/core';
import { notifications } from '@mantine/notifications';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import CustomNode from './CustomNode';
import { NodePalette } from './NodePalette';
import { NodeInspector, parseMapText } from './NodeInspector';
import { TestPanel, type GraphTestInput, type GraphTestResult, type TestAttribute } from './TestPanel';
import { useNodeTypes } from './useNodeTypes';
import {
  createGraphNode,
  DRAG_MIME_TYPE,
  graphFingerprint,
  logicFingerprint,
  serializeGraph,
  wouldCreateCycle,
} from './graphUtils';
import type { NodeGraph, TraceStep, EditorMode, NodeTypeInfo } from './types';

export interface NodeGraphEditorHandle {
  save: () => void;
  /** Replaces the canvas, such as with a restored draft. What counts as saved is unchanged. */
  loadGraph: (graph: NodeGraph, mapDrafts?: Record<string, string>) => void;
  /** The server now holds this graph, so unsaved changes are measured against it. */
  markSaved: (graph: NodeGraph) => void;
  focusNode: (nodeId: string) => void;
}

interface NodeGraphEditorProps {
  mode: EditorMode;
  initialGraph: NodeGraph;
  /** Undefined until loaded. */
  attributes?: TestAttribute[];
  variables?: Array<{ name: string }>;
  derivativeTypes?: Array<{ identifier: string; name: string }>;
  readOnly?: boolean;
  testOpen: boolean;
  onSave: (graph: NodeGraph) => void;
  onTest: (input: GraphTestInput & { graph: NodeGraph }) => Promise<GraphTestResult>;
  onStateChange?: (state: { graph: NodeGraph; dirty: boolean; mapDrafts: Record<string, string> }) => void;
}

const coordinate = (value: unknown) => (typeof value === 'number' && Number.isFinite(value) ? value : 0);

// The server takes graphs from API clients without checking positions, and React Flow
// throws on a node it can't place.
function toFlowNodes(graph: NodeGraph): Node[] {
  return graph.nodes.map((n) => ({
    ...n,
    position: { x: coordinate(n.position?.x), y: coordinate(n.position?.y) },
    data: { ...n.data },
  }));
}

export const NodeGraphEditor = forwardRef<NodeGraphEditorHandle, NodeGraphEditorProps>(function NodeGraphEditor({
  mode,
  initialGraph,
  attributes,
  variables,
  derivativeTypes,
  readOnly = false,
  testOpen,
  onSave,
  onTest,
  onStateChange,
}, ref) {
  const {
    nodeTypes: registeredNodeTypes,
    getNodeTypeInfo,
    isLoading: isLoadingNodeTypes,
    isError: nodeTypesFailed,
    error: nodeTypesError,
    refetch: refetchNodeTypes,
  } = useNodeTypes();

  const [nodes, setNodes, onNodesChange] = useNodesState<Node>(toFlowNodes(initialGraph));
  const [edges, setEdges, onEdgesChange] = useEdgesState<Edge>(initialGraph.edges);
  const [selectedNodeId, setSelectedNodeId] = useState<string | null>(null);
  const [trace, setTrace] = useState<TraceStep[]>([]);
  const [mapDrafts, setMapDrafts] = useState<Record<string, string>>({});
  const [rfInstance, setRfInstance] = useState<ReactFlowInstance | null>(null);
  const addedCount = useRef(0);

  const graph = useMemo(() => serializeGraph(nodes, edges), [nodes, edges]);
  const fingerprint = useMemo(() => graphFingerprint(graph), [graph]);
  const revision = useMemo(() => logicFingerprint(graph), [graph]);
  const [savedFingerprint, setSavedFingerprint] = useState(() =>
    graphFingerprint(serializeGraph(toFlowNodes(initialGraph), initialGraph.edges)),
  );

  const invalidDraft = useMemo(
    () => Object.entries(mapDrafts).find(([, text]) => parseMapText(text).error !== null)?.[0],
    [mapDrafts],
  );
  const dirty = fingerprint !== savedFingerprint || invalidDraft !== undefined;

  const stateListener = useRef(onStateChange);
  stateListener.current = onStateChange;
  const graphRef = useRef(graph);
  graphRef.current = graph;
  useEffect(() => {
    stateListener.current?.({ graph: graphRef.current, dirty, mapDrafts });
  }, [fingerprint, dirty, mapDrafts]);

  // Results belong to the graph that produced them and to an open panel.
  useEffect(() => {
    setTrace([]);
  }, [revision]);
  useEffect(() => {
    if (!testOpen) setTrace([]);
  }, [testOpen]);

  // Read through a ref: a response arrives in the callback its run started with, and the
  // graph may have changed since.
  const revisionRef = useRef(revision);
  revisionRef.current = revision;
  const handleTraceUpdate = useCallback((next: TraceStep[], runRevision: string) => {
    setTrace(runRevision === revisionRef.current ? next : []);
  }, []);

  // Kept out of the node state so that nothing saved or compared can contain it.
  const displayNodes = useMemo(() => {
    if (trace.length === 0) return nodes;
    const steps = new Map(trace.map((step) => [step.nodeId, step]));
    return nodes.map((n) => {
      const step = steps.get(n.id);
      return step ? { ...n, data: { ...n.data, _traceStep: step } } : n;
    });
  }, [nodes, trace]);

  // React Flow requires a stable reference for `nodeTypes`. It also has to cover node
  // types the server no longer has, or those fall back to a default node whose edges
  // can't attach: CustomNode shows them as unknown, with their edges.
  const nodeTypeNames = useMemo(
    () =>
      [...new Set([...registeredNodeTypes.map((nt) => nt.type), ...nodes.map((n) => n.type ?? '')])]
        .sort()
        .join('\n'),
    [registeredNodeTypes, nodes],
  );
  const nodeTypes = useMemo(() => {
    const map: Record<string, typeof CustomNode> = {};
    for (const name of nodeTypeNames.split('\n')) map[name] = CustomNode;
    return map;
  }, [nodeTypeNames]);

  const onConnect = useCallback(
    (params: Connection) => {
      setEdges((eds) =>
        addEdge(
          {
            ...params,
            id: `e-${params.source}-${params.sourceHandle}-${params.target}-${params.targetHandle}`,
          },
          eds,
        ),
      );
    },
    [setEdges],
  );

  const isValidConnection = useCallback<IsValidConnection>(
    (connection) => !wouldCreateCycle(connection.source, connection.target, edges),
    [edges],
  );

  const onNodeClick = useCallback((_: React.MouseEvent, node: Node) => {
    setSelectedNodeId(node.id);
  }, []);

  const onPaneClick = useCallback(() => {
    setSelectedNodeId(null);
  }, []);

  const handleAddNode = useCallback(
    (nodeType: NodeTypeInfo) => {
      const viewport = rfInstance?.getViewport();
      // Each click lands a little further along, so new nodes don't hide each other.
      const offset = (addedCount.current++ % 10) * 30;
      const position = {
        x: (viewport ? -viewport.x / viewport.zoom + 300 : 300) + offset,
        y: (viewport ? -viewport.y / viewport.zoom + 200 : 200) + offset,
      };
      setNodes((nds) => [...nds, createGraphNode(nodeType, position)]);
    },
    [rfInstance, setNodes],
  );

  const handleUpdateNodeData = useCallback(
    (nodeId: string, data: Record<string, unknown>) => {
      setNodes((nds) => nds.map((n) => (n.id === nodeId ? { ...n, data } : n)));
    },
    [setNodes],
  );

  const handleMapDraftChange = useCallback((key: string, text: string | null) => {
    setMapDrafts((prev) => {
      if (text === null) {
        const { [key]: _removed, ...rest } = prev;
        return rest;
      }
      return { ...prev, [key]: text };
    });
  }, []);

  const handleDeleteNode = useCallback(
    (nodeId: string) => {
      setNodes((nds) => nds.filter((n) => n.id !== nodeId));
      setEdges((eds) =>
        eds.filter((e) => e.source !== nodeId && e.target !== nodeId),
      );
    },
    [setNodes, setEdges],
  );

  // Drafts for nodes that no longer exist, by any route, must not block saving.
  useEffect(() => {
    setMapDrafts((prev) => {
      const kept = Object.entries(prev).filter(([key]) =>
        nodes.some((n) => key.startsWith(`${n.id}:`)),
      );
      return kept.length === Object.keys(prev).length ? prev : Object.fromEntries(kept);
    });
  }, [nodes]);

  const focusNode = useCallback(
    (nodeId: string) => {
      setSelectedNodeId(nodeId);
      void rfInstance?.fitView({ nodes: [{ id: nodeId }], maxZoom: 1.2, duration: 200 });
    },
    [rfInstance],
  );

  const handleSave = useCallback(() => {
    if (invalidDraft !== undefined) {
      const owner = nodes.find((n) => invalidDraft.startsWith(`${n.id}:`));
      if (owner) focusNode(owner.id);
      notifications.show({
        position: 'bottom-center',
        title: 'Not saved',
        message: 'A map on the selected node is not valid yet. Fix it, then save again.',
        color: 'red',
      });
      return;
    }
    onSave(graph);
  }, [invalidDraft, nodes, focusNode, onSave, graph]);

  // Expose controls to the parent via ref so buttons can live in the
  // page header instead of floating on the canvas.
  useImperativeHandle(ref, () => ({
    save: handleSave,
    loadGraph: (next, drafts = {}) => {
      setNodes(toFlowNodes(next));
      setEdges(next.edges);
      // Unfinished text only shows on its node, so that's the one to show.
      const [firstDraft] = Object.keys(drafts);
      setSelectedNodeId(next.nodes.find((n) => firstDraft?.startsWith(`${n.id}:`))?.id ?? null);
      setMapDrafts(drafts);
      requestAnimationFrame(() => void rfInstance?.fitView());
    },
    markSaved: (saved) => {
      setSavedFingerprint(graphFingerprint(saved));
    },
    focusNode,
  }), [handleSave, setNodes, setEdges, rfInstance, focusNode]);

  const onDragOver = useCallback((event: React.DragEvent) => {
    event.preventDefault();
    event.dataTransfer.dropEffect = 'move';
  }, []);

  const onDrop = useCallback(
    (event: React.DragEvent) => {
      event.preventDefault();
      const nodeType = getNodeTypeInfo(event.dataTransfer.getData(DRAG_MIME_TYPE));
      if (!nodeType || !rfInstance || readOnly) return;

      const position = rfInstance.screenToFlowPosition({
        x: event.clientX,
        y: event.clientY,
      });
      setNodes((nds) => [...nds, createGraphNode(nodeType, position)]);
    },
    [getNodeTypeInfo, rfInstance, readOnly, setNodes],
  );

  const runTest = useCallback(
    (input: GraphTestInput) => onTest({ ...input, graph }),
    [onTest, graph],
  );

  // Delay rendering React Flow until we know every node type the server
  // can emit, so a node isn't shown as unknown while the registry loads.
  if (isLoadingNodeTypes) {
    return (
      <Center style={{ height: '100%', width: '100%' }}>
        <Loader />
      </Center>
    );
  }

  // Without the registry no node can be drawn truthfully, so there is no canvas to edit.
  if (nodeTypesFailed) {
    return (
      <Center style={{ height: '100%', width: '100%' }} p="md">
        <LoadErrorAlert
          error={nodeTypesError}
          fallback="The list of node types could not be loaded, so this graph can't be shown."
          onRetry={refetchNodeTypes}
        />
      </Center>
    );
  }

  const selectedNode = nodes.find((n) => n.id === selectedNodeId) ?? null;

  return (
    <div style={{ display: 'flex', height: '100%', width: '100%' }}>
      {/* Left: Node Palette */}
      {!readOnly && (
        <div
          style={{
            width: 240,
            borderRight: '1px solid var(--mantine-color-default-border)',
            flexShrink: 0,
            overflow: 'hidden',
          }}
        >
          <NodePalette onAddNode={handleAddNode} mode={mode} />
        </div>
      )}

      {/* Center: Canvas */}
      <div style={{ flex: 1, position: 'relative' }}>
        <ReactFlow
          colorMode="dark"
          nodes={displayNodes}
          edges={edges}
          onNodesChange={onNodesChange}
          onEdgesChange={onEdgesChange}
          onConnect={onConnect}
          isValidConnection={isValidConnection}
          onNodeClick={onNodeClick}
          onPaneClick={onPaneClick}
          onInit={setRfInstance as never}
          onDrop={onDrop}
          onDragOver={onDragOver}
          nodeTypes={nodeTypes}
          nodesDraggable={!readOnly}
          nodesConnectable={!readOnly}
          edgesReconnectable={!readOnly}
          deleteKeyCode={readOnly ? null : undefined}
          // An empty canvas has nothing to fit: the first node dropped would be moved and
          // zoomed away from where it was put.
          fitView={initialGraph.nodes.length > 0}
          fitViewOptions={{ maxZoom: 1 }}
          snapToGrid
          snapGrid={[15, 15]}
          defaultEdgeOptions={{ type: 'smoothstep', animated: true }}
        >
          <Controls showInteractive={!readOnly} />
          <MiniMap
            pannable
            zoomable
            style={{
              backgroundColor: 'var(--mantine-color-dark-7, #1a1b1e)',
              border: '1px solid var(--mantine-color-default-border)',
            }}
            maskColor="rgba(0, 0, 0, 0.6)"
            nodeColor={() => '#E89768'}
            nodeStrokeColor="var(--mantine-color-default-border)"
          />
          <Background variant={BackgroundVariant.Dots} gap={15} size={1} />
        </ReactFlow>
      </div>

      {/* Right: Inspector or Test Panel */}
      <div
        style={{
          width: testOpen ? 520 : 260,
          borderLeft: '1px solid var(--mantine-color-default-border)',
          flexShrink: 0,
          overflow: 'hidden',
          display: 'flex',
        }}
      >
        {testOpen ? (
          <div
            style={{
              width: 260,
              borderRight: '1px solid var(--mantine-color-default-border)',
              overflow: 'auto',
            }}
          >
            <TestPanel
              mode={mode}
              attributes={attributes ?? []}
              derivativeTypes={derivativeTypes}
              graphRevision={revision}
              onRun={runTest}
              onTraceUpdate={handleTraceUpdate}
            />
          </div>
        ) : null}
        <div style={{ width: 260, overflow: 'auto' }}>
          <NodeInspector
            key={selectedNodeId ?? 'none'}
            node={selectedNode}
            attributes={attributes}
            variables={variables}
            edges={edges.map((e) => ({ target: e.target, targetHandle: e.targetHandle ?? '' }))}
            readOnly={readOnly}
            mapDrafts={mapDrafts}
            onMapDraftChange={handleMapDraftChange}
            onUpdateNodeData={handleUpdateNodeData}
            onDeleteNode={handleDeleteNode}
          />
        </div>
      </div>
    </div>
  );
});


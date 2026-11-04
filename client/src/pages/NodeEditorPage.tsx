import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useLocation, useParams, useNavigate } from 'react-router-dom';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import {
  Alert,
  Anchor,
  Group,
  Title,
  Button,
  Loader,
  Center,
  Text,
  Stack,
  Badge,
  List,
  Modal,
  Popover,
  Switch,
  Tooltip,
  UnstyledButton,
} from '@mantine/core';
import { notifications } from '@mantine/notifications';
import { IconArrowLeft, IconLink } from '@tabler/icons-react';
import { NodeGraphEditor, type NodeGraphEditorHandle } from '@/node-editor/NodeGraphEditor';
import { useNodeTypes } from '@/node-editor/useNodeTypes';
import {
  clearGraphDraft,
  graphDraftKey,
  hasMapDrafts,
  readGraphDraft,
  writeGraphDraft,
  type GraphDraft,
} from '@/node-editor/graphDraft';
import { graphFingerprint, serializeGraph } from '@/node-editor/graphUtils';
import { getBuilder, testBuilder, updateBuilder, type Builder } from '@/api/builders';
import { getRule, testRule, updateRule, type GraphWarning, type Rule } from '@/api/rules';
import { getVariables } from '@/api/variables';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import { useAuth } from '@/hooks/useAuth';
import { useAttributes, useDerivativeTypes } from '@/hooks/useProjectConfig';
import { useProjectRole } from '@/hooks/useProjectRole';
import { useRegenerationReport } from '@/hooks/useRegenerationReport';
import { formatDateTime } from '@/utils/format';
import { getApiErrorStatus, parseApiError, type ApiErrorDetail } from '@/utils/errors';
import type { NodeGraph } from '@/node-editor/types';
import { queryKeys } from '@/utils/queryKeys';

type EditorKind = 'rule' | 'builder';
type GraphEntity = Rule | Builder;

const KIND_LABELS: Record<EditorKind, string> = { rule: 'Rule', builder: 'Builder' };

// The editor's Save button is at the top right, where notifications would cover it.
const NOTIFICATION_POSITION = 'bottom-center';

function listPathOf(projectId: string, kind: EditorKind): string {
  return `/projects/${projectId}/${kind === 'rule' ? 'rules/library' : 'builders'}`;
}

export default function NodeEditorPage() {
  const { projectId, ruleId, builderId } = useParams<{
    projectId: string;
    ruleId?: string;
    builderId?: string;
  }>();
  const kind: EditorKind = ruleId ? 'rule' : 'builder';
  const entityId = (ruleId ?? builderId)!;

  return <EditorLoader key={`${kind}:${entityId}`} projectId={projectId!} kind={kind} entityId={entityId} />;
}

/**
 * The canvas only ever starts from a graph just read from the server: nothing is cached
 * between visits, and a failed load is an error screen rather than an empty canvas that
 * could be saved over the real graph.
 */
function EditorLoader({ projectId, kind, entityId }: { projectId: string; kind: EditorKind; entityId: string }) {
  const navigate = useNavigate();
  const [version, setVersion] = useState(0);

  const query = useQuery<GraphEntity>({
    queryKey: ['node-editor', kind, projectId, entityId],
    queryFn: () => (kind === 'rule' ? getRule(projectId, entityId) : getBuilder(projectId, entityId)),
    gcTime: 0,
  });

  // A failed refetch still returns the old data, which is no reason to replace anything.
  const reload = useCallback(
    async (beforeReplacing?: () => void) => {
      const { data, isError } = await query.refetch();
      if (isError || !data) return false;
      beforeReplacing?.();
      setVersion((current) => current + 1);
      return true;
    },
    [query],
  );

  if (query.isLoading) {
    return (
      <Center h="100vh">
        <Loader />
      </Center>
    );
  }

  if (!query.data) {
    const missing = getApiErrorStatus(query.error) === 404;
    return (
      <Center h="100vh" p="md">
        <Stack gap="sm" maw={460}>
          <Title order={4}>{KIND_LABELS[kind]} not available</Title>
          <LoadErrorAlert
            error={query.error}
            fallback={`This ${kind} could not be loaded. Your saved graph has not changed.`}
            onRetry={missing ? undefined : () => void query.refetch()}
            retrying={query.isFetching}
          />
          <Group>
            <Button variant="default" size="xs" onClick={() => navigate(listPathOf(projectId, kind))}>
              Back to {kind === 'rule' ? 'rules' : 'builders'}
            </Button>
          </Group>
        </Stack>
      </Center>
    );
  }

  return (
    <LoadedEditor
      key={version}
      projectId={projectId}
      kind={kind}
      entityId={entityId}
      entity={query.data}
      onReload={reload}
    />
  );
}

interface EditorState {
  graph: NodeGraph;
  dirty: boolean;
  mapDrafts: Record<string, string>;
}

function LoadedEditor({
  projectId,
  kind,
  entityId,
  entity,
  onReload,
}: {
  projectId: string;
  kind: EditorKind;
  entityId: string;
  entity: GraphEntity;
  /** Starts the editor again from a fresh copy. False if it couldn't be read: nothing changed then. */
  onReload: (beforeReplacing?: () => void) => Promise<boolean>;
}) {
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const { user } = useAuth();
  const { canAdminister } = useProjectRole(projectId);
  const { isError: nodeTypesFailed } = useNodeTypes();
  const { report: reportRegeneration, regenerating } = useRegenerationReport(projectId, NOTIFICATION_POSITION);
  const editorRef = useRef<NodeGraphEditorHandle>(null);

  const kindLabel = KIND_LABELS[kind];
  const isRule = kind === 'rule';
  const rule = isRule ? (entity as Rule) : undefined;

  // The copy this editor started from. A refetch in the background doesn't move it:
  // only our own saves do, so someone else's change is noticed at the next save.
  const [initialGraph] = useState<NodeGraph>(() => (entity.graph ?? { nodes: [], edges: [] }) as NodeGraph);
  const baseUpdatedAt = useRef(entity.updatedAt);

  const [dirty, setDirty] = useState(false);
  const [testOpen, setTestOpen] = useState(false);
  const [leaving, setLeaving] = useState(false);
  const [conflict, setConflict] = useState<NodeGraph | null>(null);
  const [loadingTheirs, setLoadingTheirs] = useState(false);
  const [saveIssues, setSaveIssues] = useState<ApiErrorDetail[]>([]);
  const [saveWarnings, setSaveWarnings] = useState<GraphWarning[]>([]);

  const attributesQuery = useAttributes(projectId);
  const derivativeTypesQuery = useDerivativeTypes(projectId);
  const variablesQuery = useQuery({
    queryKey: ['projects', projectId, 'variables'],
    queryFn: () => getVariables(projectId),
  });

  // ── Drafts: unsaved work survives a reload or the browser's back button. ──
  const draftKey = graphDraftKey(user?.id, kind, entityId);
  const [pendingDraft, setPendingDraft] = useState<GraphDraft | null>(() => {
    if (!canAdminister) return null;
    const stored = readGraphDraft(draftKey);
    const saved = serializeGraph(initialGraph.nodes, initialGraph.edges);
    if (stored && graphFingerprint(stored.graph) === graphFingerprint(saved) && !hasMapDrafts(stored)) return null;
    return stored;
  });
  const latest = useRef<EditorState | null>(null);
  const draftTimer = useRef<number | undefined>(undefined);
  const draftsPaused = useRef(false);
  draftsPaused.current = pendingDraft !== null || !canAdminister;

  const flushDraft = useCallback(() => {
    window.clearTimeout(draftTimer.current);
    const state = latest.current;
    if (!state || draftsPaused.current) return;
    if (state.dirty) {
      writeGraphDraft(draftKey, {
        graph: state.graph,
        mapDrafts: state.mapDrafts,
        baseUpdatedAt: baseUpdatedAt.current,
        savedAt: Date.now(),
      });
    } else {
      clearGraphDraft(draftKey);
    }
  }, [draftKey]);

  const handleEditorState = useCallback(
    (state: EditorState) => {
      latest.current = state;
      setDirty(state.dirty);
      window.clearTimeout(draftTimer.current);
      draftTimer.current = window.setTimeout(flushDraft, 300);
    },
    [flushDraft],
  );

  useEffect(() => {
    window.addEventListener('pagehide', flushDraft);
    return () => {
      window.removeEventListener('pagehide', flushDraft);
      flushDraft();
    };
  }, [flushDraft]);

  useEffect(() => {
    if (!dirty || !canAdminister) return undefined;
    const warn = (event: BeforeUnloadEvent) => {
      event.preventDefault();
      event.returnValue = '';
    };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty, canAdminister]);

  const restoreDraft = () => {
    if (!pendingDraft) return;
    editorRef.current?.loadGraph(pendingDraft.graph, pendingDraft.mapDrafts);
    // Measured from where the draft started, so a newer saved graph is still a conflict at save.
    baseUpdatedAt.current = pendingDraft.baseUpdatedAt;
    setPendingDraft(null);
  };

  const discardDraft = () => {
    clearGraphDraft(draftKey);
    setPendingDraft(null);
  };

  /** The canvas is being thrown away, so leaving it must not store it again. */
  const forgetCanvas = () => {
    window.clearTimeout(draftTimer.current);
    latest.current = null;
    // A draft still waiting for an answer is older work, not what is on this canvas.
    if (pendingDraft === null) clearGraphDraft(draftKey);
  };

  /** Only once their version has been read: until then the canvas may be all there is. */
  const loadTheirVersion = async () => {
    setLoadingTheirs(true);
    if (await onReload(forgetCanvas)) return;
    setLoadingTheirs(false);
    notifications.show({
      position: NOTIFICATION_POSITION,
      title: 'Could not load their version',
      message: 'Your changes are still on the canvas. Please try again.',
      color: 'red',
    });
  };

  // ── Saving ──
  const saveMutation = useMutation({
    mutationFn: ({ graph, overwrite }: { graph: NodeGraph; overwrite: boolean }) => {
      const payload = { graph, expectedUpdatedAt: overwrite ? undefined : baseUpdatedAt.current };
      return isRule ? updateRule(projectId, entityId, payload) : updateBuilder(projectId, entityId, payload);
    },
    onError: () => {},
  });

  const invalidateEntity = () => {
    queryClient.invalidateQueries({ queryKey: ['projects', projectId, isRule ? 'rules' : 'builders'] });
    queryClient.invalidateQueries({ queryKey: ['node-editor', kind, projectId, entityId] });
  };

  const persist = async (graph: NodeGraph, overwrite = false) => {
    if (saveMutation.isPending) return;
    setSaveIssues([]);
    try {
      const saved = await saveMutation.mutateAsync({ graph, overwrite });
      baseUpdatedAt.current = saved.updatedAt;
      editorRef.current?.markSaved(graph);
      setConflict(null);
      setSaveWarnings(saved.graphWarnings ?? []);
      notifications.show({
        position: NOTIFICATION_POSITION,
        title: 'Saved',
        message: 'Graph saved successfully',
        color: 'green',
      });
      reportRegeneration(saved.regeneration);
      invalidateEntity();
    } catch (err) {
      const info = parseApiError(err, 'Failed to save graph');
      if (info.code === 'GRAPH_CHANGED') {
        setConflict(graph);
        return;
      }
      setConflict(null);
      setSaveWarnings([]);
      setSaveIssues(info.details);
      notifications.show({ position: NOTIFICATION_POSITION, title: 'Not saved', message: info.message, color: 'red' });
    }
  };

  const enabledMutation = useMutation({
    // Moves the base of the next graph save, so someone else's change must not be skipped over.
    mutationFn: (enabled: boolean) =>
      updateRule(projectId, entityId, { enabled, expectedUpdatedAt: baseUpdatedAt.current }),
    onSuccess: (saved) => {
      baseUpdatedAt.current = saved.updatedAt;
      reportRegeneration(saved.regeneration);
      invalidateEntity();
      queryClient.invalidateQueries({ queryKey: ['projects', projectId, 'word-rules'] });
      queryClient.invalidateQueries({ queryKey: queryKeys.derivativeTypes(projectId) });
    },
    onError: async (err) => {
      const info = parseApiError(err, 'The rule could not be changed.');
      // The switch is off while there are unsaved changes, so reloading loses nothing.
      if (info.code === 'GRAPH_CHANGED' && (await onReload())) {
        notifications.show({
          position: NOTIFICATION_POSITION,
          title: 'Not changed',
          message: 'Someone else changed this rule, so the latest version is now shown. Check it, then try again.',
          color: 'red',
        });
        return;
      }
      setSaveIssues(info.details);
      notifications.show({ position: NOTIFICATION_POSITION, title: 'Not changed', message: info.message, color: 'red' });
    },
  });

  // ── Leaving ──
  const leave = () => {
    // The first entry in this tab has nowhere to go back to, other than out of the app.
    if (location.key === 'default') navigate(listPathOf(projectId, kind));
    else navigate(-1);
  };

  const handleBack = () => {
    if (dirty && canAdminister) setLeaving(true);
    else leave();
  };

  const discardAndLeave = () => {
    forgetCanvas();
    setLeaving(false);
    leave();
  };

  const attributes = useMemo(
    () =>
      attributesQuery.data?.items.map((a) => ({
        identifier: a.identifier,
        name: a.name,
        type: a.type,
        options: a.options,
      })),
    [attributesQuery.data],
  );
  const derivativeTypes = useMemo(
    () => derivativeTypesQuery.data?.items.map((d) => ({ identifier: d.identifier, name: d.name })),
    [derivativeTypesQuery.data],
  );
  const variables = useMemo(
    () => variablesQuery.data?.items.map((v) => ({ name: v.name })),
    [variablesQuery.data],
  );

  const handleTest = useCallback(
    (input: Parameters<typeof testRule>[2]) =>
      isRule
        ? testRule(projectId, entityId, input)
        : testBuilder(projectId, entityId, input as Parameters<typeof testBuilder>[2]),
    [isRule, projectId, entityId],
  );

  const usage = rule?.usage;
  const usageCount = (usage?.asWordRule ? 1 : 0) + (usage?.derivativeTypes?.length ?? 0);

  return (
    <Stack gap={0} h="100vh">
      <Group
        p="sm"
        justify="space-between"
        style={{
          borderBottom: '1px solid var(--mantine-color-default-border)',
          flexShrink: 0,
        }}
      >
        <Group gap="sm" align="center">
          <Button
            variant="subtle"
            size="xs"
            leftSection={<IconArrowLeft size={14} />}
            onClick={handleBack}
          >
            Back
          </Button>
          <Title order={4}>{entity.name}</Title>
          <Text size="sm" c="dimmed" lh={1}>
            {kindLabel} Editor
          </Text>
          {!canAdminister && (
            <Tooltip label="Only project admins can change this. You can still look around and test it.">
              <Badge size="sm" variant="light" color="gray">
                Read only
              </Badge>
            </Tooltip>
          )}
          {canAdminister && dirty && (
            <Badge size="sm" variant="light" color="sunset">
              Unsaved changes
            </Badge>
          )}
          {regenerating && (
            <Badge size="sm" variant="light" color="atlantis" leftSection={<Loader size={10} />}>
              Updating derivatives
            </Badge>
          )}
          {usage && usageCount > 0 && (
            <Popover position="bottom-start" withArrow shadow="md" width={280}>
              <Popover.Target>
                <UnstyledButton>
                  <Badge
                    size="sm"
                    variant="light"
                    color="sunset"
                    leftSection={<IconLink size={11} />}
                    style={{ cursor: 'pointer' }}
                  >
                    Used by {usageCount} place{usageCount !== 1 ? 's' : ''}
                  </Badge>
                </UnstyledButton>
              </Popover.Target>
              <Popover.Dropdown>
                <Stack gap="xs">
                  <Text size="xs" c="dimmed">
                    Changes to this rule affect every place it is linked.
                  </Text>
                  <Group gap={6}>
                    {usage.asWordRule && (
                      <Badge size="sm" variant="light" color="blue">
                        Word rule
                        {usage.asWordRule.required ? ' (required)' : ''}
                      </Badge>
                    )}
                    {usage.derivativeTypes.map((dt) => (
                      <Badge key={dt.id} size="sm" variant="light" color="atlantis">
                        {dt.name}
                      </Badge>
                    ))}
                  </Group>
                </Stack>
              </Popover.Dropdown>
            </Popover>
          )}
        </Group>
        <Group gap="sm">
          {rule && canAdminister && (
            <Tooltip label="Save your changes first: enabling applies the saved graph" disabled={!dirty}>
              <div>
                <Switch
                  size="sm"
                  label="Enabled"
                  labelPosition="left"
                  checked={rule.enabled}
                  disabled={dirty || enabledMutation.isPending}
                  onChange={(e) => enabledMutation.mutate(e.currentTarget.checked)}
                />
              </div>
            </Tooltip>
          )}
          <Button
            variant={testOpen ? 'filled' : 'default'}
            size="xs"
            onClick={() => setTestOpen((open) => !open)}
          >
            Test Mode
          </Button>
          {canAdminister && (
            <Button
              size="xs"
              color="elven"
              autoContrast
              loading={saveMutation.isPending}
              disabled={nodeTypesFailed}
              onClick={() => editorRef.current?.save()}
            >
              Save Graph
            </Button>
          )}
        </Group>
      </Group>

      {pendingDraft && canAdminister && (
        <Alert color="sunset" variant="light" p="xs" style={{ flexShrink: 0 }}>
          <Group justify="space-between" gap="sm">
            <Text size="sm">
              You have unsaved changes to this graph from {formatDateTime(new Date(pendingDraft.savedAt).toISOString())}
              {pendingDraft.baseUpdatedAt !== entity.updatedAt
                ? '. The saved graph has changed since then.'
                : '.'}
            </Text>
            <Group gap="xs">
              <Button size="xs" variant="light" onClick={restoreDraft}>
                Restore
              </Button>
              <Button size="xs" variant="default" onClick={discardDraft}>
                Discard
              </Button>
            </Group>
          </Group>
        </Alert>
      )}

      {rule && !rule.enabled && canAdminister && (
        <Alert color="gray" variant="light" p="xs" style={{ flexShrink: 0 }}>
          <Text size="sm">
            This rule is disabled, so it isn't evaluated anywhere. Finish the graph, save it, and turn
            on Enabled when it is ready.
          </Text>
        </Alert>
      )}

      {saveIssues.length > 0 && (
        <Alert
          color="red"
          variant="light"
          p="xs"
          title="This graph needs fixing"
          withCloseButton
          onClose={() => setSaveIssues([])}
          style={{ flexShrink: 0 }}
        >
          <IssueList
            issues={saveIssues.map((issue) => ({
              message: issue.message,
              nodeId: typeof issue.nodeId === 'string' ? issue.nodeId : undefined,
            }))}
            onFocus={(nodeId) => editorRef.current?.focusNode(nodeId)}
          />
        </Alert>
      )}

      {saveWarnings.length > 0 && (
        <Alert
          color="sunset"
          variant="light"
          p="xs"
          title="Saved, but check this"
          withCloseButton
          onClose={() => setSaveWarnings([])}
          style={{ flexShrink: 0 }}
        >
          <IssueList issues={saveWarnings} onFocus={(nodeId) => editorRef.current?.focusNode(nodeId)} />
        </Alert>
      )}

      <div style={{ flex: 1, overflow: 'hidden' }}>
        <NodeGraphEditor
          ref={editorRef}
          mode={kind}
          initialGraph={initialGraph}
          attributes={attributes}
          variables={variables}
          derivativeTypes={derivativeTypes}
          readOnly={!canAdminister}
          testOpen={testOpen}
          onSave={(graph) => void persist(graph)}
          onTest={handleTest}
          onStateChange={handleEditorState}
        />
      </div>

      <Modal opened={leaving} onClose={() => setLeaving(false)} title="Discard unsaved changes?" size="sm">
        <Stack gap="md">
          <Text size="sm">The changes on this canvas have not been saved.</Text>
          <Group justify="flex-end" gap="sm">
            <Button variant="default" onClick={() => setLeaving(false)}>
              Keep editing
            </Button>
            <Button color="red" onClick={discardAndLeave}>
              Discard
            </Button>
          </Group>
        </Stack>
      </Modal>

      <Modal
        opened={conflict !== null}
        onClose={() => {
          if (!loadingTheirs) setConflict(null);
        }}
        title={`This ${kind} has changed`}
        size="md"
      >
        <Stack gap="md">
          <Text size="sm">
            Someone else saved this {kind} after you opened it, so your save was not applied. Your
            changes are still on the canvas.
          </Text>
          <Group justify="flex-end" gap="sm">
            <Button variant="default" disabled={loadingTheirs} onClick={() => setConflict(null)}>
              Keep editing
            </Button>
            <Button
              variant="light"
              loading={loadingTheirs}
              disabled={saveMutation.isPending}
              onClick={() => void loadTheirVersion()}
            >
              Load their version
            </Button>
            <Button
              color="red"
              loading={saveMutation.isPending}
              disabled={loadingTheirs}
              onClick={() => conflict && void persist(conflict, true)}
            >
              Overwrite with mine
            </Button>
          </Group>
        </Stack>
      </Modal>
    </Stack>
  );
}

function IssueList({
  issues,
  onFocus,
}: {
  issues: Array<{ message: string; nodeId?: string }>;
  onFocus: (nodeId: string) => void;
}) {
  return (
    <List size="sm" spacing={2}>
      {issues.map((issue, i) => (
        <List.Item key={i}>
          {issue.message}
          {issue.nodeId && (
            <>
              {' '}
              <Anchor component="button" type="button" size="sm" onClick={() => onFocus(issue.nodeId!)}>
                Show node
              </Anchor>
            </>
          )}
        </List.Item>
      ))}
    </List>
  );
}

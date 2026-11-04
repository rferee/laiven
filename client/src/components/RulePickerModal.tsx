import { useMemo, useState } from 'react';
import { useNavigate, useParams } from 'react-router-dom';
import { useQuery } from '@tanstack/react-query';
import {
  Alert,
  Modal,
  Stack,
  TextInput,
  ScrollArea,
  UnstyledButton,
  Group,
  Text,
  Badge,
  Button,
  Divider,
  Loader,
  Center,
  Box,
  Tooltip,
} from '@mantine/core';
import { IconPlus, IconSearch, IconRuler } from '@tabler/icons-react';
import { getRules, type Rule } from '@/api/rules';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import { hasConnectedTerminal } from '@/node-editor/graphUtils';
import { useNodeTypes } from '@/node-editor/useNodeTypes';
import { getApiErrorMessage } from '@/utils/errors';

interface RulePickerModalProps {
  opened: boolean;
  onClose: () => void;
  /** May return a promise: the dialog stays open until it settles, and shows a rejection. */
  onPick: (ruleId: string) => unknown;
  onCreateNew: () => void;
  excludeRuleIds: string[];
  title?: string;
}

export default function RulePickerModal({
  opened,
  onClose,
  onPick,
  onCreateNew,
  excludeRuleIds,
  title = 'Add rule from library',
}: RulePickerModalProps) {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const [search, setSearch] = useState('');
  const [pendingRuleId, setPendingRuleId] = useState<string | null>(null);
  const [linkError, setLinkError] = useState<unknown>(null);
  const { getNodeTypeInfo, nodeTypes } = useNodeTypes();

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: ['projects', projectId, 'rules'],
    queryFn: () => getRules(projectId!),
    enabled: !!projectId && opened,
  });

  const excludeSet = useMemo(() => new Set(excludeRuleIds), [excludeRuleIds]);

  const filteredRules = useMemo(() => {
    const all = data?.items ?? [];
    const needle = search.trim().toLowerCase();
    return all
      .filter((r) => !excludeSet.has(r.id))
      .filter((r) => {
        if (!needle) return true;
        const name = r.name.toLowerCase();
        const desc = (r.description ?? '').toLowerCase();
        return name.includes(needle) || desc.includes(needle);
      });
  }, [data, excludeSet, search]);

  const handleClose = () => {
    setSearch('');
    setLinkError(null);
    onClose();
  };

  const handlePick = async (rule: Rule) => {
    setPendingRuleId(rule.id);
    setLinkError(null);
    try {
      await onPick(rule.id);
      handleClose();
    } catch (err) {
      setLinkError(err);
    } finally {
      setPendingRuleId(null);
    }
  };

  // A disabled rule isn't evaluated, so it can wait as a draft. An enabled one with no
  // connected return can't give an answer, and linking it as required would block word
  // saves or leave derivatives stuck, so it has to be finished first.
  const needsFinishing = (rule: Rule) =>
    rule.enabled && !hasConnectedTerminal(rule.graph, 'rule', getNodeTypeInfo, nodeTypes.length > 0);

  return (
    <Modal
      opened={opened}
      onClose={handleClose}
      title={title}
      size="lg"
      scrollAreaComponent={ScrollArea.Autosize}
    >
      <Stack gap="md">
        <TextInput
          placeholder="Search rules by name or description"
          leftSection={<IconSearch size={16} />}
          value={search}
          onChange={(e) => setSearch(e.currentTarget.value)}
          autoFocus
        />

        {linkError != null && (
          <Alert color="red" variant="light">
            {getApiErrorMessage(linkError, 'The rule could not be linked. Please try again.')}
          </Alert>
        )}

        <Box style={{ minHeight: 220 }}>
          {isLoading ? (
            <Center py="xl">
              <Loader size="sm" />
            </Center>
          ) : error && !data ? (
            <LoadErrorAlert
              error={error}
              fallback="The rules library could not be loaded."
              onRetry={() => void refetch()}
              retrying={isFetching}
            />
          ) : filteredRules.length === 0 ? (
            <Center py="xl">
              <Stack align="center" gap="xs">
                <IconRuler size={36} stroke={1} color="var(--mantine-color-dimmed)" />
                <Text size="sm" c="dimmed">
                  {search
                    ? 'No rules match your search.'
                    : excludeRuleIds.length > 0 && (data?.items?.length ?? 0) > 0
                      ? 'All library rules are already linked here.'
                      : 'No rules in the library yet.'}
                </Text>
              </Stack>
            </Center>
          ) : (
            <Stack gap={6}>
              {filteredRules.map((rule) => {
                const hasUsage =
                  !!rule.usage?.asWordRule ||
                  (rule.usage?.derivativeTypes?.length ?? 0) > 0;
                if (needsFinishing(rule)) {
                  return (
                    <Box
                      key={rule.id}
                      p="sm"
                      style={{ border: '1px solid var(--mantine-color-default-border)' }}
                    >
                      <Group justify="space-between" wrap="nowrap">
                        <Stack gap={2} style={{ minWidth: 0, flex: 1 }}>
                          <Group gap={8} wrap="nowrap">
                            <Text size="sm" fw={500} c="dimmed" truncate>
                              {rule.name}
                            </Text>
                            <Badge size="xs" variant="light" color="sunset">
                              Unfinished
                            </Badge>
                          </Group>
                          <Text size="xs" c="dimmed">
                            Nothing is connected to the Pass input of a return node yet, so this
                            rule can't give an answer. Finish it before linking it.
                          </Text>
                        </Stack>
                        <Button
                          size="xs"
                          variant="subtle"
                          onClick={() => navigate(`/projects/${projectId}/rules/${rule.id}/editor`)}
                        >
                          Open editor
                        </Button>
                      </Group>
                    </Box>
                  );
                }
                return (
                  <UnstyledButton
                    key={rule.id}
                    onClick={() => void handlePick(rule)}
                    disabled={pendingRuleId !== null}
                    p="sm"
                    style={{
                      border: '1px solid var(--mantine-color-default-border)',
                      opacity: pendingRuleId !== null && pendingRuleId !== rule.id ? 0.5 : undefined,
                    }}
                  >
                    <Group justify="space-between" wrap="nowrap" align="flex-start">
                      <Stack gap={2} style={{ minWidth: 0, flex: 1 }}>
                        <Group gap={8} wrap="nowrap">
                          <Text size="sm" fw={500} truncate>
                            {rule.name}
                          </Text>
                          {!rule.enabled && (
                            <Tooltip label="It won't be evaluated until it is enabled">
                              <Badge size="xs" variant="light" color="gray">
                                Disabled
                              </Badge>
                            </Tooltip>
                          )}
                          {hasUsage && (
                            <Badge size="xs" variant="light" color="blue">
                              In use
                            </Badge>
                          )}
                          {pendingRuleId === rule.id && <Loader size="xs" />}
                        </Group>
                        {rule.description && (
                          <Text size="xs" c="dimmed" lineClamp={2}>
                            {rule.description}
                          </Text>
                        )}
                      </Stack>
                    </Group>
                  </UnstyledButton>
                );
              })}
            </Stack>
          )}
        </Box>

        <Divider />
        <Group justify="space-between">
          <Button variant="default" onClick={handleClose}>
            Cancel
          </Button>
          <Button
            leftSection={<IconPlus size={16} />}
            variant="light"
            onClick={() => {
              handleClose();
              onCreateNew();
            }}
          >
            Create new rule
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

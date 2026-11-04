import { useMemo, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  Button,
  Stack,
  Text,
} from '@mantine/core';
import { useDisclosure } from '@mantine/hooks';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { IconPlus, IconAbc } from '@tabler/icons-react';
import {
  getWordRules,
  createWordRule,
  updateWordRule,
  deleteWordRule,
  reorderWordRules,
  type WordRuleLink,
} from '@/api/word-rules';
import { createAndLinkRule, type CreateRuleData, type Rule } from '@/api/rules';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import RuleLinkRow from '@/components/RuleLinkRow';
import { CreateRuleModal, UnlinkRuleModal } from '@/components/RuleLinkModals';
import RulePickerModal from '@/components/RulePickerModal';
import SortableList from '@/components/SortableList';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import { useOptimisticMutation } from '@/hooks/useOptimisticMutation';
import { useProjectRole } from '@/hooks/useProjectRole';

type WordRulesData = { items: WordRuleLink[] };

export default function WordRulesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { canAdminister } = useProjectRole(projectId);
  const [pickerOpened, { open: openPicker, close: closePicker }] = useDisclosure(false);
  const [createOpened, { open: openCreate, close: closeCreate }] = useDisclosure(false);
  const [unlinkTarget, setUnlinkTarget] = useState<WordRuleLink | null>(null);
  const leftoverRule = useRef<Rule | null>(null);

  const wordRulesKey = ['projects', projectId, 'word-rules'];
  const rulesKey = ['projects', projectId, 'rules'];

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: wordRulesKey,
    queryFn: () => getWordRules(projectId!),
    enabled: !!projectId,
  });

  const links = useMemo(() => {
    const items = data?.items ?? [];
    return [...items].sort((a, b) => a.displayOrder - b.displayOrder);
  }, [data]);

  const invalidateLinks = () => {
    queryClient.invalidateQueries({ queryKey: wordRulesKey });
    queryClient.invalidateQueries({ queryKey: rulesKey });
  };

  // The picker shows a failure itself, and stays open.
  const linkMutation = useMutation({
    mutationFn: (ruleId: string) => createWordRule(projectId!, { ruleId }),
    onSuccess: invalidateLinks,
    onError: () => {},
  });

  const patchMutation = useOptimisticMutation<WordRulesData, { linkId: string; required: boolean }>({
    queryKey: wordRulesKey,
    mutationFn: ({ linkId, required }) => updateWordRule(projectId!, linkId, { required }),
    apply: (current, { linkId, required }) => ({
      items: current.items.map((l) => (l.id === linkId ? { ...l, required } : l)),
    }),
    errorMessage: 'The rule could not be changed.',
    alsoInvalidate: [rulesKey],
  });

  const deleteMutation = useMutation({
    mutationFn: (linkId: string) => deleteWordRule(projectId!, linkId),
    onSuccess: () => {
      invalidateLinks();
      setUnlinkTarget(null);
    },
    onError: () => {},
  });

  const reorderMutation = useOptimisticMutation<WordRulesData, string[]>({
    queryKey: wordRulesKey,
    mutationFn: (linkIds) => reorderWordRules(projectId!, linkIds),
    apply: (current, linkIds) => {
      const map = new Map(current.items.map((l) => [l.id, l]));
      return {
        items: linkIds.flatMap((id, i) => {
          const item = map.get(id);
          return item ? [{ ...item, displayOrder: i }] : [];
        }),
      };
    },
    errorMessage: 'The new order could not be saved.',
    alsoInvalidate: [rulesKey],
  });

  const createAndLinkMutation = useMutation({
    mutationFn: (payload: CreateRuleData) =>
      createAndLinkRule(projectId!, payload, (ruleId) => createWordRule(projectId!, { ruleId }), leftoverRule),
    onSuccess: (created) => {
      closeCreate();
      navigate(`/projects/${projectId}/rules/${created.id}/editor`);
    },
    onError: () => {},
    onSettled: invalidateLinks,
  });

  const closeUnlink = () => {
    setUnlinkTarget(null);
    deleteMutation.reset();
  };

  const closeCreateModal = () => {
    closeCreate();
    createAndLinkMutation.reset();
  };

  if (error && !data) {
    return (
      <LoadErrorAlert
        error={error}
        fallback="The word rules could not be loaded."
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }

  const excludeRuleIds = links.map((l) => l.ruleId);

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconAbc size={28} stroke={1.5} />}
        title="Word Rules"
        description="Rules that validate every word in this project."
        actions={
          canAdminister && (
            <Button leftSection={<IconPlus size={16} />} onClick={openPicker}>
              Add word rule
            </Button>
          )
        }
      />

      {isLoading ? (
        <SkeletonList height={40} />
      ) : links.length === 0 ? (
        <EmptyStateCard
          icon={<IconAbc size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title="No word rules configured"
          description="Add rules from the library to validate every word in this project."
          action={
            canAdminister
              ? { label: 'Add a word rule', icon: <IconPlus size={16} />, onClick: openPicker }
              : undefined
          }
        />
      ) : (
        <Stack gap={6}>
          <SortableList
            items={links}
            onReorder={(newIds) => reorderMutation.mutate(newIds)}
            renderItem={(link, isDragging, dragHandle) => (
              <RuleLinkRow
                name={link.ruleName}
                enabled={link.ruleEnabled}
                description={link.ruleDescription}
                required={link.required}
                requiredTooltip={{
                  on: 'Required - failure blocks save',
                  off: 'Optional - failure shown as warning',
                }}
                isDragging={isDragging}
                dragHandle={dragHandle}
                canEdit={canAdminister}
                onRequiredChange={(required) => patchMutation.mutate({ linkId: link.id, required })}
                onOpen={() => navigate(`/projects/${projectId}/rules/${link.ruleId}/editor`)}
                onUnlink={() => setUnlinkTarget(link)}
              />
            )}
          />
        </Stack>
      )}

      <RulePickerModal
        opened={pickerOpened}
        onClose={closePicker}
        onPick={(ruleId) => linkMutation.mutateAsync(ruleId)}
        onCreateNew={openCreate}
        excludeRuleIds={excludeRuleIds}
        title="Add word rule"
      />

      <CreateRuleModal
        opened={createOpened}
        onClose={closeCreateModal}
        onSubmit={(values) =>
          createAndLinkMutation.mutate({ ...values, graph: { nodes: [], edges: [] } })
        }
        title="Create and link rule"
        hint="The new rule is linked as a word rule but starts disabled, so it can't block any word save. Finish its graph in the editor, then enable it."
        loading={createAndLinkMutation.isPending}
        error={createAndLinkMutation.error}
      />

      <UnlinkRuleModal
        opened={!!unlinkTarget}
        onClose={closeUnlink}
        onConfirm={() => unlinkTarget && deleteMutation.mutate(unlinkTarget.id)}
        title="Unlink rule"
        loading={deleteMutation.isPending}
        error={deleteMutation.error}
      >
        Remove{' '}
        <Text span fw={600}>
          {unlinkTarget?.ruleName}
        </Text>{' '}
        from word rules? The rule itself will remain in the library.
      </UnlinkRuleModal>
    </Stack>
  );
}

import { useMemo, useRef, useState } from 'react';
import { useParams, useNavigate } from 'react-router-dom';
import {
  Button,
  Group,
  Stack,
  Text,
  Badge,
  Accordion,
} from '@mantine/core';
import { useQuery, useMutation, useQueryClient } from '@tanstack/react-query';
import { IconPlus, IconTransform } from '@tabler/icons-react';
import {
  getDerivativeTypes,
  linkApplicabilityRule,
  unlinkApplicabilityRule,
  updateApplicabilityRuleLink,
  reorderApplicabilityRules,
  type DerivativeType,
  type ApplicabilityRuleLink,
} from '@/api/derivative-types';
import type { RegenerationStatus } from '@/api/words';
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
import { useRegenerationReport } from '@/hooks/useRegenerationReport';
import { queryKeys } from '@/utils/queryKeys';

type DerivativeTypesData = { items: DerivativeType[] };

type WithRegeneration = { regeneration?: RegenerationStatus };

export default function DerivativeRulesPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const { canAdminister } = useProjectRole(projectId);
  const { report: reportRegeneration } = useRegenerationReport(projectId);

  const [pickerForDt, setPickerForDt] = useState<DerivativeType | null>(null);
  const [createForDt, setCreateForDt] = useState<DerivativeType | null>(null);
  const [unlinkTarget, setUnlinkTarget] = useState<
    { dt: DerivativeType; link: ApplicabilityRuleLink } | null
  >(null);
  const leftoverRule = useRef<Rule | null>(null);

  const derivativeTypesKey = queryKeys.derivativeTypes(projectId);
  const rulesKey = ['projects', projectId, 'rules'];

  const { data, isLoading, error, refetch, isFetching } = useQuery({
    queryKey: derivativeTypesKey,
    queryFn: () => getDerivativeTypes(projectId!),
    enabled: !!projectId,
  });

  const derivativeTypes = useMemo(() => data?.items ?? [], [data]);

  // Types start open. Tracking the closed ones keeps types added later open too.
  const [closedTypes, setClosedTypes] = useState<string[]>([]);

  const invalidateDt = () => {
    queryClient.invalidateQueries({ queryKey: derivativeTypesKey });
    queryClient.invalidateQueries({ queryKey: rulesKey });
  };

  // The picker shows a failure itself, and stays open.
  const linkMutation = useMutation({
    mutationFn: ({ dtId, ruleId }: { dtId: string; ruleId: string }) =>
      linkApplicabilityRule(projectId!, dtId, { ruleId }),
    onSuccess: (result) => {
      invalidateDt();
      reportRegeneration((result as WithRegeneration).regeneration);
    },
    onError: () => {},
  });

  const unlinkMutation = useMutation({
    mutationFn: ({ dtId, linkId }: { dtId: string; linkId: string }) =>
      unlinkApplicabilityRule(projectId!, dtId, linkId),
    onSuccess: (result) => {
      invalidateDt();
      setUnlinkTarget(null);
      reportRegeneration((result as WithRegeneration | undefined)?.regeneration);
    },
    onError: () => {},
  });

  const requiredMutation = useOptimisticMutation<
    DerivativeTypesData,
    { dtId: string; linkId: string; required: boolean }
  >({
    queryKey: derivativeTypesKey,
    mutationFn: ({ dtId, linkId, required }) =>
      updateApplicabilityRuleLink(projectId!, dtId, linkId, { required }),
    apply: (current, { dtId, linkId, required }) => ({
      items: current.items.map((dt) =>
        dt.id !== dtId
          ? dt
          : {
              ...dt,
              applicabilityRules: dt.applicabilityRules.map((l) =>
                l.id === linkId ? { ...l, required } : l,
              ),
            },
      ),
    }),
    errorMessage: 'The rule could not be changed.',
    alsoInvalidate: [rulesKey],
    onSuccess: (result) => reportRegeneration((result as WithRegeneration).regeneration),
  });

  const reorderMutation = useOptimisticMutation<
    DerivativeTypesData,
    { dtId: string; linkIds: string[] }
  >({
    queryKey: derivativeTypesKey,
    mutationFn: ({ dtId, linkIds }) => reorderApplicabilityRules(projectId!, dtId, linkIds),
    apply: (current, { dtId, linkIds }) => ({
      items: current.items.map((dt) => {
        if (dt.id !== dtId) return dt;
        const map = new Map(dt.applicabilityRules.map((l) => [l.id, l]));
        return {
          ...dt,
          applicabilityRules: linkIds.flatMap((id, i) => {
            const item = map.get(id);
            return item ? [{ ...item, displayOrder: i }] : [];
          }),
        };
      }),
    }),
    errorMessage: 'The new order could not be saved.',
    alsoInvalidate: [rulesKey],
  });

  const createAndLinkMutation = useMutation({
    mutationFn: ({ dtId, payload }: { dtId: string; payload: CreateRuleData }) =>
      createAndLinkRule(
        projectId!,
        payload,
        (ruleId) => linkApplicabilityRule(projectId!, dtId, { ruleId }),
        leftoverRule,
      ),
    onSuccess: (created) => {
      setCreateForDt(null);
      navigate(`/projects/${projectId}/rules/${created.id}/editor`);
    },
    onError: () => {},
    onSettled: invalidateDt,
  });

  const closeUnlink = () => {
    setUnlinkTarget(null);
    unlinkMutation.reset();
  };

  const closeCreateModal = () => {
    setCreateForDt(null);
    createAndLinkMutation.reset();
  };

  if (error && !data) {
    return (
      <LoadErrorAlert
        error={error}
        fallback="The derivative rules could not be loaded."
        onRetry={() => void refetch()}
        retrying={isFetching}
      />
    );
  }

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconTransform size={28} stroke={1.5} />}
        title="Derivative Rules"
        description="Applicability rules that decide when derivative types apply."
      />

      {isLoading ? (
        <SkeletonList rows={2} height={96} />
      ) : derivativeTypes.length === 0 ? (
        <EmptyStateCard
          icon={<IconTransform size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title="No derivative types defined"
          description="Create derivative types from the Configuration section before you can attach applicability rules."
          action={{
            label: 'Go to Derivative Types',
            icon: <IconPlus size={16} />,
            onClick: () => navigate(`/projects/${projectId}/derivative-types`),
          }}
        />
      ) : (
        <Accordion
          variant="separated"
          radius="md"
          multiple
          value={derivativeTypes.map((dt) => dt.id).filter((id) => !closedTypes.includes(id))}
          onChange={(open) =>
            setClosedTypes(derivativeTypes.map((dt) => dt.id).filter((id) => !open.includes(id)))
          }
        >
          {derivativeTypes.map((dt) => {
            const sorted = [...dt.applicabilityRules].sort(
              (a, b) => a.displayOrder - b.displayOrder,
            );
            return (
              <Accordion.Item key={dt.id} value={dt.id}>
                <Accordion.Control>
                  <Group gap="sm">
                    <Text fw={500}>{dt.name}</Text>
                    <Text size="xs" c="dimmed" ff="monospace">
                      {dt.identifier}
                    </Text>
                    <Badge size="xs" variant="light" color="gray">
                      {sorted.length} rule{sorted.length !== 1 ? 's' : ''}
                    </Badge>
                  </Group>
                </Accordion.Control>
                <Accordion.Panel>
                  <Stack gap={6}>
                    {sorted.length === 0 ? (
                      <Text size="sm" c="dimmed" ta="center" py="sm">
                        No applicability rules -- this derivative applies to all words.
                      </Text>
                    ) : (
                      <SortableList
                        items={sorted}
                        onReorder={(linkIds) => reorderMutation.mutate({ dtId: dt.id, linkIds })}
                        renderItem={(link, isDragging, dragHandle) => (
                          <RuleLinkRow
                            name={link.ruleName}
                            enabled={link.ruleEnabled}
                            required={link.required}
                            requiredTooltip={{
                              on: 'Required - the derivative only applies when this rule passes',
                              off: 'Optional - informational, never affects whether it applies',
                            }}
                            isDragging={isDragging}
                            dragHandle={dragHandle}
                            canEdit={canAdminister}
                            onRequiredChange={(required) =>
                              requiredMutation.mutate({ dtId: dt.id, linkId: link.id, required })
                            }
                            onOpen={() => navigate(`/projects/${projectId}/rules/${link.ruleId}/editor`)}
                            onUnlink={() => setUnlinkTarget({ dt, link })}
                          />
                        )}
                      />
                    )}
                    {canAdminister && (
                      <Button
                        variant="light"
                        size="xs"
                        leftSection={<IconPlus size={14} />}
                        onClick={() => setPickerForDt(dt)}
                        mt={4}
                      >
                        Add rule
                      </Button>
                    )}
                  </Stack>
                </Accordion.Panel>
              </Accordion.Item>
            );
          })}
        </Accordion>
      )}

      <RulePickerModal
        opened={!!pickerForDt}
        onClose={() => setPickerForDt(null)}
        onPick={(ruleId) =>
          pickerForDt ? linkMutation.mutateAsync({ dtId: pickerForDt.id, ruleId }) : undefined
        }
        onCreateNew={() => setCreateForDt(pickerForDt)}
        excludeRuleIds={pickerForDt?.applicabilityRules.map((l) => l.ruleId) ?? []}
        title={pickerForDt ? `Add applicability rule - ${pickerForDt.name}` : 'Add rule'}
      />

      <CreateRuleModal
        opened={!!createForDt}
        onClose={closeCreateModal}
        onSubmit={(values) => {
          if (createForDt) {
            createAndLinkMutation.mutate({
              dtId: createForDt.id,
              payload: { ...values, graph: { nodes: [], edges: [] } },
            });
          }
        }}
        title={createForDt ? `Create rule for ${createForDt.name}` : 'Create rule'}
        namePlaceholder="e.g. Noun Check"
        hint="The new rule is linked to this derivative type but starts disabled, so it can't change any derivative. Finish its graph in the editor, then enable it."
        loading={createAndLinkMutation.isPending}
        error={createAndLinkMutation.error}
      />

      <UnlinkRuleModal
        opened={!!unlinkTarget}
        onClose={closeUnlink}
        onConfirm={() =>
          unlinkTarget &&
          unlinkMutation.mutate({ dtId: unlinkTarget.dt.id, linkId: unlinkTarget.link.id })
        }
        title="Unlink applicability rule"
        loading={unlinkMutation.isPending}
        error={unlinkMutation.error}
      >
        Remove{' '}
        <Text span fw={600}>
          {unlinkTarget?.link.ruleName}
        </Text>{' '}
        from <Text span fw={600}>{unlinkTarget?.dt.name}</Text>? The rule itself will
        remain in the library.
      </UnlinkRuleModal>
    </Stack>
  );
}

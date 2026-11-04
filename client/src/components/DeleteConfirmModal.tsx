import { Modal, Stack, Alert, Text, Group, Button, Anchor, List, ScrollArea } from '@mantine/core';
import { modals } from '@mantine/modals';
import { IconAlertCircle, IconAlertTriangle } from '@tabler/icons-react';
import { Link } from 'react-router-dom';
import type { ReactNode } from 'react';
import type { UseMutationResult } from '@tanstack/react-query';
import { getApiErrorCode, getApiErrorDetails, getApiErrorMessage } from '@/utils/errors';

/** Something that keeps a row from being deleted, as listed by a 409 IN_USE response. */
export interface InUseReference {
  kind: 'rule' | 'builder' | 'derivative_type';
  id: string;
  name: string;
}

const REFERENCE_LABELS: Record<InUseReference['kind'], string> = {
  rule: 'Rule',
  builder: 'Builder',
  derivative_type: 'Derivative type',
};

function referencePath(projectId: string, reference: InUseReference): string {
  switch (reference.kind) {
    case 'rule':
      return `/projects/${projectId}/rules/${reference.id}/editor`;
    case 'builder':
      return `/projects/${projectId}/builders/${reference.id}/editor`;
    case 'derivative_type':
      return `/projects/${projectId}/derivative-types`;
  }
}

function inUseReferences(error: unknown): InUseReference[] {
  if (getApiErrorCode(error) !== 'IN_USE') return [];
  return getApiErrorDetails(error).map((detail) => ({
    kind: detail.kind as InUseReference['kind'],
    id: detail.id as string,
    name: detail.message,
  }));
}

interface DeleteConfirmModalProps<TVariables> {
  /** When non-null, the modal is open and `itemName` is derived from `target`. */
  target: { id: string; name?: string } | null;
  onClose: () => void;
  /** e.g. "Attribute", "Variable". Used for title + button copy. */
  entityLabel: string;
  /** Dimmed warning text above the mutation error alert. */
  warning?: ReactNode;
  /** Optional extra content (e.g. a usage list) shown between the warning and the mutation error alert. */
  extraContent?: ReactNode;
  /** The delete mutation so the modal can show pending/error state and call mutate. */
  mutation: Pick<UseMutationResult<unknown, unknown, TVariables>, 'isPending' | 'isError' | 'error'>;
  /** Called when user confirms. Receive no args; caller binds `target.id`. */
  onConfirm: () => void;
  /** Links the references of a 409 IN_USE. Without it they are listed as plain text. */
  projectId?: string;
  /** References already known before trying, which block the delete. */
  references?: InUseReference[];
}

export default function DeleteConfirmModal<TVariables>({
  target,
  onClose,
  entityLabel,
  warning,
  extraContent,
  mutation,
  onConfirm,
  projectId,
  references = [],
}: DeleteConfirmModalProps<TVariables>) {
  const inUse = [...references, ...inUseReferences(mutation.error)];

  return (
    <Modal
      opened={!!target}
      // While the delete runs the dialog stays, or a failure would have nowhere to show.
      onClose={() => {
        if (!mutation.isPending) onClose();
      }}
      closeButtonProps={{ disabled: mutation.isPending }}
      title={`Delete ${entityLabel}`}
      size="md"
      centered
    >
      {target && (
        <Stack gap="md">
          <Text size="sm">
            Delete <strong>{target.name ?? 'this item'}</strong>?
          </Text>

          {inUse.length > 0 ? (
            <Alert icon={<IconAlertCircle size={16} />} color="red" variant="light" title="Still in use">
              <Stack gap="xs">
                <Text size="sm">Remove these references first, then delete it.</Text>
                <ScrollArea.Autosize mah={220}>
                  <List size="sm" spacing={2}>
                    {inUse.map((reference) => (
                      <List.Item key={`${reference.kind}-${reference.id}`}>
                        {REFERENCE_LABELS[reference.kind]}{' '}
                        {projectId ? (
                          <Anchor component={Link} to={referencePath(projectId, reference)} size="sm">
                            {reference.name}
                          </Anchor>
                        ) : (
                          reference.name
                        )}
                      </List.Item>
                    ))}
                  </List>
                </ScrollArea.Autosize>
              </Stack>
            </Alert>
          ) : (
            warning && (
              <Alert icon={<IconAlertTriangle size={16} />} color="sunset" variant="light">
                {warning}
              </Alert>
            )
          )}

          {extraContent}

          {mutation.isError && inUse.length === 0 && (
            <Alert color="red" variant="light">
              {getApiErrorMessage(mutation.error, `Failed to delete ${entityLabel.toLowerCase()}.`)}
            </Alert>
          )}

          <Group justify="flex-end">
            <Button variant="subtle" onClick={onClose} disabled={mutation.isPending}>
              Cancel
            </Button>
            <Button color="red" onClick={onConfirm} loading={mutation.isPending} disabled={inUse.length > 0}>
              Delete
            </Button>
          </Group>
        </Stack>
      )}
    </Modal>
  );
}

interface ConfirmActionOptions {
  title: string;
  message: ReactNode;
  confirmLabel: string;
  onConfirm: () => void;
}

/** A one-off confirmation for a step that can't be undone. Opens above any open modal. */
export function confirmAction({ title, message, confirmLabel, onConfirm }: ConfirmActionOptions) {
  modals.openConfirmModal({
    title,
    zIndex: 400,
    children: <Text size="sm">{message}</Text>,
    labels: { confirm: confirmLabel, cancel: 'Cancel' },
    confirmProps: { color: 'red' },
    onConfirm,
  });
}

export function confirmDiscardChanges(onConfirm: () => void) {
  confirmAction({
    title: 'Discard unsaved changes?',
    message: 'The edits in the open form have not been saved.',
    confirmLabel: 'Discard',
    onConfirm,
  });
}

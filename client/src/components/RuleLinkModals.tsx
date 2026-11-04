import { useEffect, type ReactNode } from 'react';
import { Alert, Button, Group, Modal, Stack, Text, TextInput, Textarea } from '@mantine/core';
import { useForm } from '@mantine/form';
import { getApiErrorMessage } from '@/utils/errors';

export interface CreateRuleFormValues {
  name: string;
  description: string;
}

interface CreateRuleModalProps {
  opened: boolean;
  onClose: () => void;
  onSubmit: (values: { name: string; description: string | null }) => void;
  title: string;
  namePlaceholder?: string;
  hint: ReactNode;
  loading: boolean;
  error: unknown;
}

/** The name and description form every "create a rule" path shares. */
export function CreateRuleModal({
  opened,
  onClose,
  onSubmit,
  title,
  namePlaceholder = 'e.g. Vowel Harmony Check',
  hint,
  loading,
  error,
}: CreateRuleModalProps) {
  const form = useForm<CreateRuleFormValues>({
    initialValues: { name: '', description: '' },
    validate: {
      name: (v) => (!v.trim() ? 'Name is required' : null),
    },
  });

  useEffect(() => {
    if (opened) form.reset();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [opened]);

  return (
    <Modal opened={opened} onClose={onClose} title={title} size="md" closeOnClickOutside={false}>
      <form
        onSubmit={form.onSubmit((values) =>
          onSubmit({ name: values.name.trim(), description: values.description.trim() || null }),
        )}
      >
        <Stack gap="md">
          <TextInput
            label="Name"
            placeholder={namePlaceholder}
            withAsterisk
            data-autofocus
            {...form.getInputProps('name')}
          />
          <Textarea
            label="Description"
            placeholder="Optional description"
            autosize
            minRows={2}
            {...form.getInputProps('description')}
          />
          <Text size="xs" c="dimmed">
            {hint}
          </Text>
          {error != null && (
            <Alert color="red" variant="light">
              {getApiErrorMessage(error, 'The rule could not be created. Please try again.')}
            </Alert>
          )}
          <Group justify="flex-end" gap="sm">
            <Button variant="default" onClick={onClose}>
              Cancel
            </Button>
            <Button type="submit" loading={loading}>
              Create & open editor
            </Button>
          </Group>
        </Stack>
      </form>
    </Modal>
  );
}

interface UnlinkRuleModalProps {
  opened: boolean;
  onClose: () => void;
  onConfirm: () => void;
  title: string;
  children: ReactNode;
  loading: boolean;
  error: unknown;
}

/** Removing a rule from where it applies. The rule itself stays in the library. */
export function UnlinkRuleModal({ opened, onClose, onConfirm, title, children, loading, error }: UnlinkRuleModalProps) {
  return (
    <Modal opened={opened} onClose={onClose} title={title} size="sm">
      <Stack gap="md">
        <Text>{children}</Text>
        {error != null && (
          <Alert color="red" variant="light">
            {getApiErrorMessage(error, 'The rule could not be unlinked. Please try again.')}
          </Alert>
        )}
        <Group justify="flex-end" gap="sm">
          <Button variant="default" onClick={onClose}>
            Cancel
          </Button>
          <Button color="red" loading={loading} onClick={onConfirm}>
            Unlink
          </Button>
        </Group>
      </Stack>
    </Modal>
  );
}

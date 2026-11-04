import { useEffect, useRef, useState } from 'react';
import {
  Stack,
  Text,
  TextInput,
  NumberInput,
  Select,
  TagsInput,
  Button,
  Group,
  Paper,
  Badge,
  Divider,
  Code,
  Alert,
} from '@mantine/core';
import { IconPlayerPlay, IconCheck, IconX, IconAlertTriangle } from '@tabler/icons-react';
import { parseApiError } from '@/utils/errors';
import { useNodeTypes } from './useNodeTypes';
import { formatTraceValue, SKIP_REASONS, TRACE_COLORS, traceOutputEntries } from './graphUtils';
import type { TraceStep, EditorMode } from './types';

/** What the rule and builder test routes return. */
export interface GraphTestResult {
  status?: 'pass' | 'fail' | 'ok' | 'error';
  pass?: boolean;
  value?: string | null;
  error?: string;
  message?: string;
  trace: TraceStep[];
}

export interface GraphTestInput {
  attributeValues: Record<string, unknown>;
  derivativeValues?: Record<string, string | null>;
}

export interface TestAttribute {
  identifier: string;
  name: string;
  type: string;
  options?: string[] | null;
}

interface TestPanelProps {
  mode: EditorMode;
  attributes: TestAttribute[];
  derivativeTypes?: Array<{ identifier: string; name: string }>;
  /** Changes with the graph's content, so a result can say it no longer applies. */
  graphRevision: string;
  onRun: (input: GraphTestInput) => Promise<GraphTestResult>;
  onTraceUpdate: (trace: TraceStep[], revision: string) => void;
}

const RELATION_TYPES = ['single-relation', 'multiple-relation'];

/**
 * Blank means no value, as on a word. Values are the type a word would hold, and the
 * server checks them the way a word save does.
 */
function toAttributeValues(attributes: TestAttribute[], values: Record<string, unknown>) {
  const result: Record<string, unknown> = {};
  for (const attr of attributes) {
    const raw = values[attr.identifier];
    if (raw === undefined || raw === '' || raw === null) continue;
    if (attr.type === 'boolean') result[attr.identifier] = raw === 'true';
    else if (attr.type === 'single-relation') {
      const [first] = raw as string[];
      if (first) result[attr.identifier] = first;
    } else if (attr.type === 'multiple-relation') {
      if ((raw as string[]).length > 0) result[attr.identifier] = raw;
    } else result[attr.identifier] = raw;
  }
  return result;
}

export function TestPanel({
  mode,
  attributes,
  derivativeTypes = [],
  graphRevision,
  onRun,
  onTraceUpdate,
}: TestPanelProps) {
  const { getNodeTypeInfo } = useNodeTypes();
  const [values, setValues] = useState<Record<string, unknown>>({});
  const [derivativeInputs, setDerivativeInputs] = useState<Record<string, string>>({});
  const [result, setResult] = useState<(GraphTestResult & { revision: string }) | null>(null);
  const [requestError, setRequestError] = useState<string | null>(null);
  const [fieldErrors, setFieldErrors] = useState<Record<string, string>>({});
  const [running, setRunning] = useState(false);

  const setValue = (identifier: string, value: unknown) => {
    setValues((prev) => ({ ...prev, [identifier]: value }));
    setFieldErrors((prev) => {
      const { [identifier]: _cleared, ...rest } = prev;
      return rest;
    });
  };

  // A response can arrive after the panel closed, and its trace would land on the canvas.
  const closed = useRef(false);
  useEffect(() => {
    closed.current = false;
    return () => {
      closed.current = true;
    };
  }, []);

  const handleRun = async () => {
    const revision = graphRevision;
    setRunning(true);
    setRequestError(null);
    setFieldErrors({});
    onTraceUpdate([], revision);
    try {
      const derivativeValues = Object.fromEntries(
        Object.entries(derivativeInputs).filter(([, value]) => value !== ''),
      );
      const res = await onRun({
        attributeValues: toAttributeValues(attributes, values),
        ...(Object.keys(derivativeValues).length > 0 ? { derivativeValues } : {}),
      });
      setResult({ ...res, revision });
      if (!closed.current) onTraceUpdate(res.trace ?? [], revision);
    } catch (err) {
      // The request failed: nothing ran, which isn't a FAIL or an empty value.
      const info = parseApiError(err, 'The test could not be run. Please try again.');
      setResult(null);
      setRequestError(info.message);
      setFieldErrors(
        Object.fromEntries(
          info.details
            .filter((detail) => detail.path.startsWith('attributeValues.'))
            .map((detail) => [detail.path.slice('attributeValues.'.length), detail.message]),
        ),
      );
    } finally {
      setRunning(false);
    }
  };

  const isError = result?.status === 'error';
  const renderInput = (attr: TestAttribute) => {
    const error = fieldErrors[attr.identifier];
    const common = { label: attr.name, size: 'xs' as const, error };
    if (attr.type === 'integer') {
      return (
        <NumberInput
          key={attr.identifier}
          {...common}
          allowDecimal={false}
          placeholder="No value"
          value={(values[attr.identifier] as number | string | undefined) ?? ''}
          onChange={(value) => setValue(attr.identifier, value)}
        />
      );
    }
    if (attr.type === 'boolean') {
      return (
        <Select
          key={attr.identifier}
          {...common}
          placeholder="No value"
          data={['true', 'false']}
          clearable
          value={(values[attr.identifier] as string | undefined) ?? null}
          onChange={(value) => setValue(attr.identifier, value)}
        />
      );
    }
    if (attr.type === 'one-of' && attr.options?.length) {
      return (
        <Select
          key={attr.identifier}
          {...common}
          placeholder="No value"
          data={attr.options}
          clearable
          searchable
          value={(values[attr.identifier] as string | undefined) ?? null}
          onChange={(value) => setValue(attr.identifier, value)}
        />
      );
    }
    if (RELATION_TYPES.includes(attr.type)) {
      return (
        <TagsInput
          key={attr.identifier}
          {...common}
          description="Word IDs"
          maxTags={attr.type === 'single-relation' ? 1 : undefined}
          value={(values[attr.identifier] as string[] | undefined) ?? []}
          onChange={(value) => setValue(attr.identifier, value)}
        />
      );
    }
    return (
      <TextInput
        key={attr.identifier}
        {...common}
        placeholder="No value"
        value={(values[attr.identifier] as string | undefined) ?? ''}
        onChange={(e) => setValue(attr.identifier, e.target.value)}
      />
    );
  };

  return (
    <Stack gap="sm" p="sm" style={{ height: '100%', overflow: 'auto' }}>
      <Group justify="space-between">
        <Text fw={600} size="sm">Test Mode</Text>
        <Button
          size="xs"
          leftSection={<IconPlayerPlay size={14} />}
          onClick={handleRun}
          loading={running}
        >
          Run
        </Button>
      </Group>

      <Text size="xs" c="dimmed">
        Runs the graph on the canvas, including unsaved changes. Nothing is saved.
      </Text>

      <Divider label="Sample Values" labelPosition="center" />

      <Stack gap={4}>
        {attributes.map(renderInput)}
        {derivativeTypes.length > 0 && (
          <>
            <Divider label="Derivative values" labelPosition="center" mt="xs" />
            {derivativeTypes.map((dt) => (
              <TextInput
                key={dt.identifier}
                label={dt.name}
                size="xs"
                placeholder="No value"
                value={derivativeInputs[dt.identifier] ?? ''}
                onChange={(e) => {
                  const { value } = e.target;
                  setDerivativeInputs((prev) => ({ ...prev, [dt.identifier]: value }));
                }}
              />
            ))}
          </>
        )}
      </Stack>

      {requestError && (
        <Alert color="red" icon={<IconAlertTriangle size={16} />} title="The test did not run">
          <Text size="sm">{requestError}</Text>
        </Alert>
      )}

      {result && (
        <>
          <Divider label="Result" labelPosition="center" />

          {result.revision !== graphRevision && (
            <Text size="xs" c="sunset">
              The graph changed after this run. Run it again to see the current result.
            </Text>
          )}

          {isError && (
            <Alert
              color="sunset"
              icon={<IconAlertTriangle size={16} />}
              title={mode === 'rule' ? 'Could not be evaluated' : 'No value could be built'}
            >
              <Text size="sm">{result.error ?? result.message ?? 'This graph could not run.'}</Text>
            </Alert>
          )}

          {!isError && mode === 'rule' && (
            <Alert
              color={result.pass ? 'green' : 'red'}
              icon={result.pass ? <IconCheck size={16} /> : <IconX size={16} />}
              title={result.pass ? 'PASS' : 'FAIL'}
            >
              {!result.pass && result.message && <Text size="sm">{result.message}</Text>}
            </Alert>
          )}

          {!isError && mode === 'builder' && (
            <Paper p="xs" withBorder>
              <Text size="xs" c="dimmed">Generated Value:</Text>
              <Code block>
                {result.value === null || result.value === undefined
                  ? '(no value: the branch taken has no return)'
                  : result.value === ''
                    ? '(empty text)'
                    : result.value}
              </Code>
            </Paper>
          )}

          <Divider label="Trace" labelPosition="center" />

          <Stack gap={4}>
            {result.trace.map((step, i) => {
              const info = getNodeTypeInfo(step.nodeType);
              return (
                <Paper
                  key={i}
                  p="xs"
                  withBorder
                  style={{ borderLeft: `3px solid ${TRACE_COLORS[step.status].border}` }}
                >
                  <Group gap={4} justify="space-between">
                    <Text size="xs" fw={500}>{info?.label ?? step.nodeType}</Text>
                    <Badge size="xs" color={TRACE_COLORS[step.status].badge}>{step.status}</Badge>
                  </Group>
                  {step.status === 'success' &&
                    traceOutputEntries(step, info).map(({ label, value }) => (
                      <Text key={label ?? 'output'} size="xs" c="dimmed" truncate>
                        → {label ? `${label}: ` : ''}
                        {formatTraceValue(value)}
                      </Text>
                    ))}
                  {step.status === 'skipped' && step.skipReason && (
                    <Text size="xs" c="dimmed">{SKIP_REASONS[step.skipReason]}</Text>
                  )}
                  {step.error && (
                    <Text size="xs" c="red">{step.error}</Text>
                  )}
                </Paper>
              );
            })}
          </Stack>
        </>
      )}
    </Stack>
  );
}

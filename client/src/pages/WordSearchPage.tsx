import { Fragment, useState, useCallback, useMemo, useRef, useEffect } from 'react';
import { useLocation, useNavigate, useParams, useSearchParams } from 'react-router-dom';
import { keepPreviousData, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  Box,
  Button,
  Card,
  Checkbox,
  Group,
  Loader,
  Pagination,
  Select,
  Stack,
  Table,
  Text,
  TextInput,
  Collapse,
  Popover,
  UnstyledButton,
  Badge,
  Center,
  Tooltip,
  ActionIcon,
} from '@mantine/core';
import { useDebouncedValue } from '@mantine/hooks';
import { notifications } from '@mantine/notifications';
import { modals } from '@mantine/modals';
import {
  IconSearch,
  IconPlus,
  IconFilter,
  IconFilterOff,
  IconTrash,
  IconColumns3,
  IconChevronUp,
  IconChevronDown,
  IconCheck,
  IconChevronRight,
} from '@tabler/icons-react';
import {
  getWords,
  searchWords,
  deleteWord,
  invalidateWordLists,
  type WordListResponse,
  type SearchQuery,
} from '@/api/words';
import AdvancedSearchBuilder, {
  type SearchGroupNode,
  createEmptyGroup,
  buildSearchConditions,
  parseSearchTree,
  serializeSearchTree,
} from '@/components/AdvancedSearchBuilder';
import PageHeader from '@/components/PageHeader';
import SkeletonList from '@/components/SkeletonList';
import EmptyStateCard from '@/components/EmptyStateCard';
import LoadErrorAlert from '@/components/LoadErrorAlert';
import BulkSelectionToolbar from '@/components/BulkSelectionToolbar';
import { formatAttributeValue, formatDate } from '@/utils/format';
import { getApiErrorMessage, getApiErrorStatus } from '@/utils/errors';
import { useAttributes, useDerivativeTypes } from '@/hooks/useProjectConfig';

interface SortState {
  field: string;
  order: 'asc' | 'desc';
}

const PAGE_SIZE_OPTIONS = ['25', '50', '100', '250', '500'];
const DEFAULT_PAGE_SIZE = 100;
const DELETE_CONCURRENCY = 5;
// Proxies refuse very long request lines, and a reload would hit that limit.
const MAX_FILTER_PARAM_LENGTH = 4000;

function readSearchParams(params: URLSearchParams) {
  const sortField = params.get('sort');
  const tree = parseSearchTree(params.get('filters'));
  const page = Number(params.get('page'));
  const pageSize = params.get('size');
  return {
    text: params.get('q') ?? '',
    sort: sortField
      ? { field: sortField, order: params.get('order') === 'desc' ? ('desc' as const) : ('asc' as const) }
      : null,
    tree,
    advancedOpen: tree !== null,
    page: Number.isSafeInteger(page) && page > 0 ? page : 1,
    pageSize: pageSize && PAGE_SIZE_OPTIONS.includes(pageSize) ? Number(pageSize) : DEFAULT_PAGE_SIZE,
  };
}

function writeSearchParams(
  text: string,
  sort: SortState | null,
  tree: SearchGroupNode,
  advancedOpen: boolean,
  page: number,
  pageSize: number,
): URLSearchParams {
  const params = new URLSearchParams();
  if (text.trim()) params.set('q', text.trim());
  if (sort) {
    params.set('sort', sort.field);
    params.set('order', sort.order);
  }
  const filters = advancedOpen ? serializeSearchTree(tree) : null;
  if (filters && filters.length <= MAX_FILTER_PARAM_LENGTH) params.set('filters', filters);
  if (page > 1) params.set('page', String(page));
  if (pageSize !== DEFAULT_PAGE_SIZE) params.set('size', String(pageSize));
  return params;
}

// Storage can be blocked or full. Remembering these is a convenience, so that's fine.
function readStored(storage: () => Storage, key: string): string | null {
  try {
    return storage().getItem(key);
  } catch {
    return null;
  }
}

function writeStored(storage: () => Storage, key: string, value: string | null) {
  try {
    if (value === null) storage().removeItem(key);
    else storage().setItem(key, value);
  } catch {
    // See above.
  }
}

const local = () => window.localStorage;
const session = () => window.sessionStorage;

function readHiddenColumns(key: string): Set<string> {
  try {
    const stored: unknown = JSON.parse(readStored(local, key) ?? '[]');
    return new Set(Array.isArray(stored) ? stored.filter((id) => typeof id === 'string') : []);
  } catch {
    return new Set();
  }
}

export default function WordSearchPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const [initialSearch] = useState(() => readSearchParams(searchParams));
  const hiddenColumnsKey = `laiven:word-columns:${projectId}`;
  const scrollKey = `laiven:word-list-scroll:${projectId}`;

  const [searchText, setSearchText] = useState(initialSearch.text);
  const [debouncedSearch] = useDebouncedValue(searchText, 300);
  const [advancedOpen, setAdvancedOpen] = useState(initialSearch.advancedOpen);
  const [advancedQuery, setAdvancedQuery] = useState<SearchGroupNode>(
    () => initialSearch.tree ?? createEmptyGroup(),
  );
  const [debouncedAdvancedQuery] = useDebouncedValue(advancedQuery, 300);

  const [sort, setSort] = useState<SortState | null>(initialSearch.sort);

  const [pageSize, setPageSize] = useState(initialSearch.pageSize);
  // A page number belongs to the search it was picked in: any other search starts at
  // page 1, without first asking the server for this page of it.
  const filterKey = JSON.stringify([
    debouncedSearch.trim(),
    sort,
    advancedOpen ? debouncedAdvancedQuery : null,
    pageSize,
  ]);
  const [pageState, setPageState] = useState({ filterKey, page: initialSearch.page });
  const page = pageState.filterKey === filterKey ? pageState.page : 1;
  const setPage = (next: number) => setPageState({ filterKey, page: next });

  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [bulkDeleting, setBulkDeleting] = useState(false);

  const [hiddenColumns, setHiddenColumns] = useState<Set<string>>(() =>
    readHiddenColumns(hiddenColumnsKey),
  );
  const [columnPopoverOpen, setColumnPopoverOpen] = useState(false);

  const [expandedRows, setExpandedRows] = useState<Set<string>>(new Set());

  // Keep the search in the URL, so it survives opening a word, a reload and a shared link.
  const writtenSearchRef = useRef(searchParams.toString());
  useEffect(() => {
    const next = writeSearchParams(debouncedSearch, sort, debouncedAdvancedQuery, advancedOpen, page, pageSize);
    const nextText = next.toString();
    writtenSearchRef.current = nextText;
    if (searchParams.toString() !== nextText) {
      setSearchParams(next, { replace: true });
    }
  }, [debouncedSearch, sort, debouncedAdvancedQuery, advancedOpen, page, pageSize]);

  // A link can change the URL while the page stays open, such as Words in the sidebar.
  useEffect(() => {
    const current = searchParams.toString();
    if (current === writtenSearchRef.current) return;
    writtenSearchRef.current = current;
    const next = readSearchParams(searchParams);
    setSearchText(next.text);
    setSort(next.sort);
    setAdvancedOpen(next.advancedOpen);
    setAdvancedQuery(next.tree ?? createEmptyGroup());
    setPageSize(next.pageSize);
    setPage(next.page);
  }, [searchParams]);

  const {
    data: attributesData,
    isLoading: attributesLoading,
    error: attributesError,
    refetch: refetchAttributes,
  } = useAttributes(projectId);

  const { data: derivativeTypesData } = useDerivativeTypes(projectId);

  const attributes = useMemo(() => attributesData?.items ?? [], [attributesData]);
  const derivativeTypes = derivativeTypesData?.items ?? [];
  const visibleAttributes = attributes.filter((a) => !hiddenColumns.has(a.id));

  const searchQueryPayload = useMemo((): SearchQuery => {
    const query: SearchQuery = {
      limit: pageSize,
      offset: (page - 1) * pageSize,
    };

    if (debouncedSearch.trim()) {
      query.text = debouncedSearch.trim();
    }

    if (advancedOpen) {
      const conditions = buildSearchConditions(debouncedAdvancedQuery, attributes);
      if (conditions) {
        query.conditions = conditions;
      }
    }

    if (sort) {
      query.sort = { field: sort.field, order: sort.order };
    }

    return query;
  }, [debouncedSearch, advancedOpen, debouncedAdvancedQuery, attributes, sort, page, pageSize]);

  // Determine if we should use the search endpoint
  const isSearchActive = !!searchQueryPayload.text || !!searchQueryPayload.conditions;

  const {
    data,
    isLoading,
    isFetching,
    isError,
    error,
    isPlaceholderData,
    refetch,
  } = useQuery({
    queryKey: isSearchActive
      ? ['words-search', projectId, searchQueryPayload]
      : ['words-list', projectId, sort?.field, sort?.order, page, pageSize],
    queryFn: ({ signal }): Promise<WordListResponse> =>
      isSearchActive
        ? searchWords(projectId!, searchQueryPayload, signal)
        : getWords(
            projectId!,
            { offset: (page - 1) * pageSize, limit: pageSize, sort: sort?.field, order: sort?.order },
            signal,
          ),
    // A filter that's still being refined shows the last results until the new ones land.
    placeholderData: keepPreviousData,
    // Trying a refused request again gets the same answer.
    retry: (failures, err) => failures < 1 && (getApiErrorStatus(err) ?? 500) >= 500,
    enabled: !!projectId && !!attributesData,
  });

  const displayedItems = useMemo(() => data?.items ?? [], [data]);

  // A failed page has no data, and the page numbers should still be there to leave it.
  const lastTotalRef = useRef(0);
  if (data?.total !== undefined) lastTotalRef.current = data.total;
  const totalItems = lastTotalRef.current;
  const totalPages = Math.max(1, Math.ceil(totalItems / pageSize));

  // Back from a word: return to where the list was. The rows have to be there first.
  const scrollRestoredRef = useRef(false);
  useEffect(() => {
    if (scrollRestoredRef.current || displayedItems.length === 0) return;
    scrollRestoredRef.current = true;
    const saved = Number(readStored(session, scrollKey));
    writeStored(session, scrollKey, null);
    if (saved > 0) window.scrollTo(0, saved);
  }, [displayedItems.length, scrollKey]);

  // A selection belongs to the rows it was made on, so it ends with the page or search.
  const searchKey = JSON.stringify([searchQueryPayload, page, pageSize]);
  useEffect(() => {
    setSelectedIds(new Set());
  }, [searchKey]);

  // If the current page is now past the last one (e.g. after deletes shrunk the total),
  // step back to a valid page. keepPreviousData prevents an empty flash meanwhile.
  useEffect(() => {
    if (data && !isPlaceholderData && page > totalPages) {
      setPage(totalPages);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, isPlaceholderData, page, totalPages]);

  // Only rows on screen count: a word can leave the list while it's selected.
  const selectedItems = useMemo(
    () => displayedItems.filter((item) => selectedIds.has(item.id)),
    [displayedItems, selectedIds],
  );

  // Bulk delete
  const deleteWords = useCallback(async (ids: string[]) => {
    setBulkDeleting(true);
    const failed: string[] = [];
    let deleted = 0;
    let firstError: unknown;
    let nextIndex = 0;

    const worker = async () => {
      while (nextIndex < ids.length) {
        const id = ids[nextIndex++];
        try {
          await deleteWord(projectId!, id);
          deleted += 1;
        } catch (err) {
          // Someone got there first, which is what was asked for.
          if (getApiErrorStatus(err) === 404) {
            deleted += 1;
          } else {
            failed.push(id);
            firstError ??= err;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, ids.length) }, worker));

    for (const id of ids) {
      if (!failed.includes(id)) {
        queryClient.removeQueries({ queryKey: ['word', projectId, id] });
      }
    }
    await invalidateWordLists(queryClient, projectId!);

    setSelectedIds(new Set(failed));
    setBulkDeleting(false);

    if (failed.length === 0) {
      notifications.show({
        title: 'Deleted',
        message: `${deleted} word${deleted !== 1 ? 's' : ''} deleted successfully.`,
        color: 'green',
        icon: <IconCheck size={16} />,
      });
    } else {
      notifications.show({
        title: deleted > 0 ? 'Some words were not deleted' : 'Error',
        message: `${deleted} deleted, ${failed.length} failed and still selected. ${getApiErrorMessage(firstError, 'Please try again.')}`,
        color: 'red',
      });
    }
  }, [projectId, queryClient]);

  const handleBulkDelete = () => {
    const ids = selectedItems.map((item) => item.id);
    if (ids.length === 0) return;

    modals.openConfirmModal({
      title: 'Delete Selected Words',
      centered: true,
      children: (
        <Text size="sm">
          Are you sure you want to delete {ids.length} word{ids.length > 1 ? 's' : ''}? This action cannot be easily undone.
        </Text>
      ),
      labels: { confirm: 'Delete', cancel: 'Cancel' },
      confirmProps: { color: 'red' },
      onConfirm: () => {
        void deleteWords(ids);
      },
    });
  };

  const handleSort = (field: string) => {
    setSort((prev) => {
      if (prev?.field === field) {
        if (prev.order === 'asc') return { field, order: 'desc' };
        return null;
      }
      return { field, order: 'asc' };
    });
  };

  const toggleSelectAll = () => {
    if (selectedItems.length === displayedItems.length && displayedItems.length > 0) {
      setSelectedIds(new Set());
    } else {
      setSelectedIds(new Set(displayedItems.map((i) => i.id)));
    }
  };

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const toggleColumn = (attrId: string) => {
    setHiddenColumns((prev) => {
      const next = new Set(prev);
      if (next.has(attrId)) {
        next.delete(attrId);
      } else {
        next.add(attrId);
      }
      writeStored(local, hiddenColumnsKey, JSON.stringify([...next]));
      return next;
    });
  };

  const toggleExpandRow = (id: string) => {
    setExpandedRows((prev) => {
      const next = new Set(prev);
      if (next.has(id)) {
        next.delete(id);
      } else {
        next.add(id);
      }
      return next;
    });
  };

  const getSortIcon = (field: string) => {
    if (sort?.field !== field) return null;
    return sort.order === 'asc' ? (
      <IconChevronUp size={14} />
    ) : (
      <IconChevronDown size={14} />
    );
  };

  const handleRowClick = (wordId: string) => {
    writeStored(session, scrollKey, String(window.scrollY));
    navigate(`/projects/${projectId}/words/${wordId}`, {
      state: { listSearch: location.search },
    });
  };

  const handleNewWord = () => {
    navigate(`/projects/${projectId}/words/new`);
  };

  if (attributesLoading) {
    return (
      <Center py="xl">
        <Loader size="lg" color="atlantis" />
      </Center>
    );
  }

  if (attributesError) {
    return (
      <LoadErrorAlert
        title="Error loading attributes"
        error={attributesError}
        fallback="Failed to load project attributes. Please try again."
        onRetry={() => refetchAttributes()}
      />
    );
  }

  const allSelected = displayedItems.length > 0 && selectedItems.length === displayedItems.length;
  const someSelected = selectedItems.length > 0 && selectedItems.length < displayedItems.length;

  return (
    <Stack gap="lg">
      <PageHeader
        icon={<IconSearch size={28} stroke={1.5} />}
        title="Words"
        description="Search, filter, and manage words in this project."
        actions={
          <Button
            size="sm"
            leftSection={<IconPlus size={16} />}
            onClick={handleNewWord}
          >
            New Word
          </Button>
        }
      />

      <Group gap="sm" align="flex-end" wrap="wrap">
        <TextInput
          placeholder="Search words..."
          leftSection={<IconSearch size={16} />}
          value={searchText}
          onChange={(e) => setSearchText(e.currentTarget.value)}
          style={{ flex: 1, minWidth: 200 }}
          rightSection={
            isFetching ? <Loader size="xs" /> : null
          }
        />
        <Button
          variant={advancedOpen ? 'filled' : 'light'}
          leftSection={advancedOpen ? <IconFilterOff size={16} /> : <IconFilter size={16} />}
          onClick={() => setAdvancedOpen((v) => !v)}
          color={advancedOpen ? 'atlantis' : 'gray'}
        >
          {advancedOpen ? 'Hide Filters' : 'Advanced Search'}
        </Button>
        <Select
          label="Per page"
          data={PAGE_SIZE_OPTIONS}
          value={String(pageSize)}
          onChange={(v) => {
            if (v === null) return;
            setPageSize(Number(v));
          }}
          w={110}
          allowDeselect={false}
        />
        <Pagination
          total={totalPages}
          value={page}
          onChange={setPage}
          size="sm"
        />
        <Popover
          opened={columnPopoverOpen}
          onChange={setColumnPopoverOpen}
          position="bottom-end"
          withArrow
        >
          <Popover.Target>
            <Tooltip label="Show/hide columns">
              <ActionIcon
                variant="light"
                size="lg"
                onClick={() => setColumnPopoverOpen((v) => !v)}
              >
                <IconColumns3 size={18} />
              </ActionIcon>
            </Tooltip>
          </Popover.Target>
          <Popover.Dropdown>
            <Stack gap="xs" p="xs">
              <Text size="sm" fw={600}>Visible Columns</Text>
              {attributes.map((attr) => (
                <Checkbox
                  key={attr.id}
                  label={attr.name}
                  checked={!hiddenColumns.has(attr.id)}
                  onChange={() => toggleColumn(attr.id)}
                  size="sm"
                />
              ))}
            </Stack>
          </Popover.Dropdown>
        </Popover>
      </Group>

      <Collapse in={advancedOpen}>
        <Box pt="xs">
          <AdvancedSearchBuilder
            attributes={attributes}
            rootGroup={advancedQuery}
            onQueryChange={setAdvancedQuery}
          />
        </Box>
      </Collapse>

      <BulkSelectionToolbar
        count={selectedItems.length}
        noun="word"
        onClear={() => setSelectedIds(new Set())}
        clearDisabled={bulkDeleting}
        actions={[
          {
            label: 'Delete Selected',
            color: 'red',
            icon: <IconTrash size={14} />,
            onClick: handleBulkDelete,
            loading: bulkDeleting,
          },
        ]}
      />

      {isLoading ? (
        <SkeletonList height={52} />
      ) : isError && !data ? (
        <LoadErrorAlert
          title="Error"
          error={error}
          fallback="Failed to load words. Please try again."
          onRetry={() => refetch()}
          retrying={isFetching}
        />
      ) : displayedItems.length === 0 ? (
        <EmptyStateCard
          icon={<IconSearch size={48} stroke={1} color="var(--mantine-color-dimmed)" />}
          title={isSearchActive ? 'No words match your search' : 'No words yet'}
          description={
            !isSearchActive ? 'Create your first word to start building your language.' : undefined
          }
          action={
            !isSearchActive
              ? {
                  label: 'Create your first word',
                  icon: <IconPlus size={16} />,
                  onClick: handleNewWord,
                }
              : undefined
          }
        />
      ) : (
        <>
          <Card withBorder radius="md" p={0} style={{ overflow: 'auto' }}>
            <Table highlightOnHover>
              <Table.Thead>
                <Table.Tr>
                  <Table.Th style={{ width: 40 }}>
                    <Checkbox
                      checked={allSelected}
                      indeterminate={someSelected}
                      onChange={toggleSelectAll}
                      size="sm"
                    />
                  </Table.Th>
                  {derivativeTypes.length > 0 && (
                    <Table.Th style={{ width: 36 }} />
                  )}
                  {visibleAttributes.map((attr) => (
                    <Table.Th key={attr.id}>
                      <UnstyledButton
                        onClick={() => handleSort(attr.identifier)}
                        style={{ display: 'flex', alignItems: 'center', gap: 4 }}
                      >
                        <Text size="sm" fw={600}>
                          {attr.name}
                        </Text>
                        {getSortIcon(attr.identifier)}
                      </UnstyledButton>
                    </Table.Th>
                  ))}
                  <Table.Th>
                    <UnstyledButton
                      onClick={() => handleSort('createdAt')}
                      style={{ display: 'flex', alignItems: 'center', gap: 4 }}
                    >
                      <Text size="sm" fw={600}>Created</Text>
                      {getSortIcon('createdAt')}
                    </UnstyledButton>
                  </Table.Th>
                </Table.Tr>
              </Table.Thead>
              <Table.Tbody>
                {displayedItems.map((item) => {
                  const isExpanded = expandedRows.has(item.id);
                  return (
                    <Fragment key={item.id}>
                      <Table.Tr
                        style={{ cursor: 'pointer' }}
                        onClick={(e) => {
                          // Don't navigate when clicking checkbox or expand button
                          const target = e.target as HTMLElement;
                          if (
                            target.closest('input[type="checkbox"]') ||
                            target.closest('[data-expand-btn]')
                          ) {
                            return;
                          }
                          handleRowClick(item.id);
                        }}
                      >
                        <Table.Td onClick={(e) => e.stopPropagation()}>
                          <Checkbox
                            checked={selectedIds.has(item.id)}
                            onChange={() => toggleSelect(item.id)}
                            size="sm"
                          />
                        </Table.Td>
                        {derivativeTypes.length > 0 && (
                          <Table.Td onClick={(e) => e.stopPropagation()}>
                            <ActionIcon
                              data-expand-btn
                              variant="subtle"
                              size="xs"
                              color="gray"
                              onClick={() => toggleExpandRow(item.id)}
                            >
                              <IconChevronRight
                                size={14}
                                style={{
                                  transform: isExpanded ? 'rotate(90deg)' : 'none',
                                  transition: 'transform 150ms ease',
                                }}
                              />
                            </ActionIcon>
                          </Table.Td>
                        )}
                        {visibleAttributes.map((attr) => (
                          <Table.Td key={attr.id}>
                            <Text size="sm" lineClamp={1}>
                              {formatAttributeValue(item.attributeValues[attr.identifier])}
                            </Text>
                          </Table.Td>
                        ))}
                        <Table.Td>
                          <Text size="xs" c="dimmed">
                            {formatDate(item.createdAt)}
                          </Text>
                        </Table.Td>
                      </Table.Tr>
                      {isExpanded && derivativeTypes.length > 0 && (
                        <Table.Tr>
                          <Table.Td
                            colSpan={visibleAttributes.length + (derivativeTypes.length > 0 ? 3 : 2)}
                            style={{ backgroundColor: 'var(--mantine-color-dark-7)' }}
                          >
                            <Box px="md" py="xs">
                              <Text size="xs" fw={600} c="dimmed" mb="xs">
                                Derivatives
                              </Text>
                              <Group gap="md" wrap="wrap">
                                {derivativeTypes.map((dt) => {
                                  const derivVal = item.derivatives.find(
                                    (d) => d.derivativeTypeId === dt.id,
                                  );
                                  return (
                                    <Badge
                                      key={dt.id}
                                      variant="light"
                                      color={derivVal?.isUserModified ? 'sunset' : 'gray'}
                                      size="sm"
                                    >
                                      {dt.name}: {derivVal?.value ?? '(none)'}
                                      {derivVal?.isUserModified ? ' *' : ''}
                                    </Badge>
                                  );
                                })}
                              </Group>
                            </Box>
                          </Table.Td>
                        </Table.Tr>
                      )}
                    </Fragment>
                  );
                })}
              </Table.Tbody>
            </Table>
          </Card>

          {/* A failure here says what happened and leaves the rows alone */}
          {isError && (
            <LoadErrorAlert
              title="Could not refresh the list"
              error={error}
              fallback="Please try again."
              onRetry={() => refetch()}
              retrying={isFetching}
            />
          )}

          <Group justify="center" py="sm" gap="sm">
            <Pagination
              total={totalPages}
              value={page}
              onChange={setPage}
              size="sm"
            />
            <Text size="sm" c="dimmed">
              {totalItems} word{totalItems !== 1 ? 's' : ''} total
            </Text>
          </Group>
        </>
      )}
    </Stack>
  );
}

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

// The server's most per request. It trims anything larger without saying so, and the
// page numbers would then skip words.
const PAGE_SIZE_OPTIONS = ['25', '50', '100'];
const DEFAULT_PAGE_SIZE = 100;
const DELETE_CONCURRENCY = 5;
// Proxies refuse very long request lines, and a reload would hit that limit. Filters
// beyond it stay in this tab's storage, and the URL only refers to them.
const MAX_FILTER_PARAM_LENGTH = 4000;
const STORED_FILTERS_PREFIX = 'stored:';
// Earlier entries of the tab's history refer to theirs. The oldest go first past this.
const MAX_STORED_FILTERS = 20;

interface StoredFilters {
  reference: string;
  filters: string;
}

/**
 * Random, because a reference outlives its entry: in history, in a link, in another tab.
 * One derived from the filters could later name different ones. No secure context needed.
 */
function newFiltersReference(): string {
  const bytes = window.crypto.getRandomValues(new Uint8Array(12));
  return `${STORED_FILTERS_PREFIX}${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function readAllStoredFilters(key: string): StoredFilters[] {
  try {
    const stored: unknown = JSON.parse(readStored(session, key) ?? '[]');
    return Array.isArray(stored) ? (stored as StoredFilters[]) : [];
  } catch {
    return [];
  }
}

function readStoredFilters(key: string, reference: string): string | null {
  return readAllStoredFilters(key).find((entry) => entry.reference === reference)?.filters ?? null;
}

/**
 * Returns the reference to these filters, the one they already have if they are stored.
 * Newest first. Past the bound, or if the tab's storage fills up, the oldest make way.
 */
function storeFilters(key: string, filters: string): string {
  const stored = readAllStoredFilters(key);
  const reference = stored.find((entry) => entry.filters === filters)?.reference ?? newFiltersReference();
  const entries = [
    { reference, filters },
    ...stored.filter((entry) => entry.reference !== reference),
  ].slice(0, MAX_STORED_FILTERS);
  while (entries.length > 0) {
    try {
      session().setItem(key, JSON.stringify(entries));
      break;
    } catch {
      entries.pop();
    }
  }
  return reference;
}

/** The search this URL holds. `filtersLost` is a reference to filters this tab doesn't have. */
function readSearchParams(params: URLSearchParams, storedFiltersKey: string) {
  const sortField = params.get('sort');
  const filtersParam = params.get('filters');
  const reference = filtersParam?.startsWith(STORED_FILTERS_PREFIX) ? filtersParam : null;
  const filters = reference ? readStoredFilters(storedFiltersKey, reference) : filtersParam;
  const tree = parseSearchTree(filters);
  const page = Number(params.get('page'));
  const pageSize = params.get('size');
  return {
    text: params.get('q') ?? '',
    sort: sortField
      ? { field: sortField, order: params.get('order') === 'desc' ? ('desc' as const) : ('asc' as const) }
      : null,
    tree,
    filtersLost: reference !== null && tree === null,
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
  storedFiltersKey: string,
): URLSearchParams {
  const params = new URLSearchParams();
  if (text.trim()) params.set('q', text.trim());
  if (sort) {
    params.set('sort', sort.field);
    params.set('order', sort.order);
  }
  const filters = advancedOpen ? serializeSearchTree(tree) : null;
  if (filters && filters.length <= MAX_FILTER_PARAM_LENGTH) {
    params.set('filters', filters);
  } else if (filters) {
    params.set('filters', storeFilters(storedFiltersKey, filters));
  }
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

function selectedOffPageNote(count: number): string {
  if (count === 0) return 'All of them are on this page.';
  return count === 1
    ? '1 of them is not on this page, so you can\'t see it right now.'
    : `${count} of them are not on this page, so you can't see them right now.`;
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

function notifyFiltersLost() {
  notifications.show({
    id: 'word-list-filters-lost',
    title: 'Filters not available',
    message: 'These filters were too long for a link, and only the tab they were made in has them. Showing the list without them.',
    color: 'sunset',
  });
}

/** Which search a page number belongs to. */
function searchFilterKey(
  text: string,
  sort: SortState | null,
  advancedOpen: boolean,
  tree: SearchGroupNode,
  pageSize: number,
): string {
  return JSON.stringify([text.trim(), sort, advancedOpen ? tree : null, pageSize]);
}

/** A debounced value that can also be set at once, for a value that isn't being typed. */
function useSettableDebounce<T>(value: T, wait: number) {
  const [debounced, setDebounced] = useState(value);
  useEffect(() => {
    const timer = window.setTimeout(() => setDebounced(() => value), wait);
    return () => window.clearTimeout(timer);
  }, [value, wait]);
  return [debounced, setDebounced] as const;
}

export default function WordSearchPage() {
  const { projectId } = useParams<{ projectId: string }>();
  const navigate = useNavigate();
  const location = useLocation();
  const queryClient = useQueryClient();
  const [searchParams, setSearchParams] = useSearchParams();
  const storedFiltersKey = `laiven:word-list-filters:${projectId}`;
  const [initialSearch] = useState(() => readSearchParams(searchParams, storedFiltersKey));
  const hiddenColumnsKey = `laiven:word-columns:${projectId}`;
  const scrollKey = `laiven:word-list-scroll:${projectId}`;

  const [searchText, setSearchText] = useState(initialSearch.text);
  const [debouncedSearch, setDebouncedSearch] = useSettableDebounce(searchText, 300);
  const [advancedOpen, setAdvancedOpen] = useState(initialSearch.advancedOpen);
  const [advancedQuery, setAdvancedQuery] = useState<SearchGroupNode>(
    () => initialSearch.tree ?? createEmptyGroup(),
  );
  const [debouncedAdvancedQuery, setDebouncedAdvancedQuery] = useSettableDebounce(advancedQuery, 300);

  const [sort, setSort] = useState<SortState | null>(initialSearch.sort);

  const [pageSize, setPageSize] = useState(initialSearch.pageSize);
  // A page number belongs to the search it was picked in: any other search starts at
  // page 1, without first asking the server for this page of it.
  const filterKey = searchFilterKey(debouncedSearch, sort, advancedOpen, debouncedAdvancedQuery, pageSize);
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
    const next = writeSearchParams(debouncedSearch, sort, debouncedAdvancedQuery, advancedOpen, page, pageSize, storedFiltersKey);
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
    const next = readSearchParams(searchParams, storedFiltersKey);
    const tree = next.tree ?? createEmptyGroup();
    // All in one step and past the debounce, so the page number arrives with its search.
    setSearchText(next.text);
    setDebouncedSearch(next.text);
    setSort(next.sort);
    setAdvancedOpen(next.advancedOpen);
    setAdvancedQuery(tree);
    setDebouncedAdvancedQuery(tree);
    setPageSize(next.pageSize);
    setPageState({
      filterKey: searchFilterKey(next.text, next.sort, next.advancedOpen, tree, next.pageSize),
      page: next.page,
    });
    if (next.filtersLost) notifyFiltersLost();
  }, [searchParams]);

  useEffect(() => {
    if (initialSearch.filtersLost) notifyFiltersLost();
  }, [initialSearch]);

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

  // A selection spans pages, sort orders and page sizes: those show the same words. Another
  // search may not include the words picked in this one, and the server can't say which
  // do, so it ends the selection. Nothing can be deleted from a list that isn't showing.
  const selectionScope = JSON.stringify([
    projectId,
    searchQueryPayload.text ?? null,
    searchQueryPayload.conditions ?? null,
  ]);
  const selectionScopeRef = useRef(selectionScope);
  useEffect(() => {
    if (selectionScopeRef.current === selectionScope) return;
    selectionScopeRef.current = selectionScope;
    if (selectedIds.size === 0) return;
    setSelectedIds(new Set());
    notifications.show({
      title: 'Selection cleared',
      message: `The search changed, so the ${selectedIds.size} selected word${selectedIds.size !== 1 ? 's were' : ' was'} deselected. Nothing was deleted.`,
      color: 'blue',
    });
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [selectionScope]);

  // If the current page is now past the last one (e.g. after deletes shrunk the total),
  // step back to a valid page. keepPreviousData prevents an empty flash meanwhile.
  useEffect(() => {
    if (data && !isPlaceholderData && page > totalPages) {
      setPage(totalPages);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [data, isPlaceholderData, page, totalPages]);

  const selectedOnPage = useMemo(
    () => displayedItems.filter((item) => selectedIds.has(item.id)).length,
    [displayedItems, selectedIds],
  );
  const selectedOffPage = selectedIds.size - selectedOnPage;

  // Bulk delete
  const deleteWords = useCallback(async (ids: string[]) => {
    setBulkDeleting(true);
    const scope = selectionScopeRef.current;
    const deleted: string[] = [];
    let firstError: unknown;
    let rateLimited = false;
    let nextIndex = 0;

    const worker = async () => {
      // Past the rate limit every further request would be refused too.
      while (nextIndex < ids.length && !rateLimited) {
        const id = ids[nextIndex++];
        try {
          await deleteWord(projectId!, id);
          deleted.push(id);
        } catch (err) {
          const status = getApiErrorStatus(err);
          // Someone got there first, which is what was asked for.
          if (status === 404) {
            deleted.push(id);
          } else {
            rateLimited ||= status === 429;
            firstError ??= err;
          }
        }
      }
    };
    await Promise.all(Array.from({ length: Math.min(DELETE_CONCURRENCY, ids.length) }, worker));

    for (const id of deleted) {
      queryClient.removeQueries({ queryKey: ['word', projectId, id] });
    }
    await invalidateWordLists(queryClient, projectId!);

    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const id of deleted) next.delete(id);
      return next;
    });
    setBulkDeleting(false);

    const count = deleted.length;
    const remaining = ids.length - count;
    if (remaining === 0) {
      notifications.show({
        title: 'Deleted',
        message: `${count} word${count !== 1 ? 's' : ''} deleted successfully.`,
        color: 'green',
        icon: <IconCheck size={16} />,
      });
    } else {
      const stillSelected = selectionScopeRef.current === scope ? ' and still selected' : '';
      notifications.show({
        title: count > 0 ? 'Some words were not deleted' : 'Error',
        message: `${count} deleted, ${remaining} not deleted${stillSelected}. ${getApiErrorMessage(firstError, 'Please try again.')}`,
        color: 'red',
      });
    }
  }, [projectId, queryClient]);

  const handleBulkDelete = () => {
    const ids = [...selectedIds];
    if (ids.length === 0) return;
    const plural = ids.length > 1 ? 's' : '';

    modals.openConfirmModal({
      title: 'Delete Selected Words',
      centered: true,
      children: (
        <Stack gap="xs">
          <Text size="sm">
            Are you sure you want to delete {ids.length} word{plural}? {ids.length > 1 ? 'They' : 'It'} will
            disappear from the project, and the app has no way to bring {ids.length > 1 ? 'them' : 'it'} back.
          </Text>
          <Text size="sm" fw={600} c={selectedOffPage > 0 ? 'red' : undefined}>
            {selectedOffPageNote(selectedOffPage)}
          </Text>
        </Stack>
      ),
      labels: { confirm: `Delete ${ids.length} Word${plural}`, cancel: 'Cancel' },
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
    // This page's rows only: what's selected on other pages stays as it is.
    const allOnPage = displayedItems.length > 0 && selectedOnPage === displayedItems.length;
    setSelectedIds((prev) => {
      const next = new Set(prev);
      for (const item of displayedItems) {
        if (allOnPage) next.delete(item.id);
        else next.add(item.id);
      }
      return next;
    });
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
    navigate(`/projects/${projectId}/words/new`, {
      state: { listSearch: location.search },
    });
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

  const allSelected = displayedItems.length > 0 && selectedOnPage === displayedItems.length;
  const someSelected = selectedOnPage > 0 && selectedOnPage < displayedItems.length;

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
        count={selectedIds.size}
        noun="word"
        note={`(${selectedOffPage > 0 ? selectedOffPage : 'none'} off this page)`}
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
                      aria-label="Select all words on this page"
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
                            aria-label="Select word"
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

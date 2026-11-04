// Hard limits for one graph execution. They are enforced in the executor, and
// validateGraph applies the graph-size ones when a graph is saved.
export const MAX_NODES = 1000;
export const MAX_EDGES = 4000;

/** Longest single string a node may read from configuration or produce. */
export const MAX_STRING_LENGTH = 256 * 1024;
/** Characters all nodes of one execution may produce in total. */
export const MAX_TOTAL_OUTPUT_LENGTH = 8 * 1024 * 1024;
/** Strings and lists are cut to these sizes in trace steps. */
export const MAX_TRACE_STRING_LENGTH = 2048;
export const MAX_TRACE_ARRAY_LENGTH = 200;
/** Characters of values all trace steps of one execution may hold together. */
export const MAX_TRACE_TOTAL_LENGTH = 1024 * 1024;

export const MAX_PATTERN_LENGTH = 2048;
/** Wall-clock budget of one regex call. Real patterns finish in microseconds. */
export const REGEX_TIMEOUT_MS = 100;
/** Wall-clock budget of one graph execution, regex calls included. */
export const MAX_EXECUTION_MS = 500;

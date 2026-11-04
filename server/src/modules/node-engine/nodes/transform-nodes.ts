import type { NodeDefinition } from '../types.js';
import { toNfc } from '../../../utils/unicode.js';
import { asString, collectInputs, graphemes, normalizeValue, ownGet, portOrConfig, readCount } from '../coerce.js';
import { MAX_STRING_LENGTH } from '../limits.js';
import { regexReplace } from '../safe-regex.js';

const N_PORT = { id: 'n', label: 'N', type: 'number' } as const;
const CHARACTERS_NOTE = 'A character is a whole letter including its combining marks.';

const transformNodes: NodeDefinition[] = [
  {
    type: 'append',
    label: 'Append',
    category: 'Transform',
    description:
      'Adds a configured suffix to the end of the input string and outputs the result. The classic "add -ed / -rath / -s" step at the end of a builder pipeline.',
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'suffix', label: 'Suffix', type: 'string' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'suffix', label: 'Suffix', type: 'text' }],
    execute: (node, inputs) => {
      return { output: asString(inputs.input) + asString(portOrConfig(inputs.suffix, node.data.suffix)) };
    },
  },

  {
    type: 'prepend',
    label: 'Prepend',
    category: 'Transform',
    description:
      'Adds a configured prefix to the beginning of the input string. Handy for class markers or reduplication.',
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'prefix', label: 'Prefix', type: 'string' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'prefix', label: 'Prefix', type: 'text' }],
    execute: (node, inputs) => {
      return { output: asString(portOrConfig(inputs.prefix, node.data.prefix)) + asString(inputs.input) };
    },
  },

  {
    type: 'remove_last_n',
    label: 'Remove Last N',
    category: 'Transform',
    description:
      'Removes the last N characters from the input string. If N is greater than or equal to the string length the result is an empty string — commonly used to strip a known ending before swapping it for another. ' + CHARACTERS_NOTE,
    inputs: [{ id: 'input', label: 'Input', type: 'string' }, N_PORT],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'n', label: 'N', type: 'number' }],
    execute: (node, inputs) => {
      const characters = graphemes(asString(inputs.input));
      const n = readCount(portOrConfig(inputs.n, node.data.n), 'N');
      return { output: characters.slice(0, Math.max(0, characters.length - n)).join('') };
    },
  },

  {
    type: 'remove_first_n',
    label: 'Remove First N',
    category: 'Transform',
    description:
      'Removes the first N characters from the input string. Useful for stripping a leading class marker before applying further transforms. ' + CHARACTERS_NOTE,
    inputs: [{ id: 'input', label: 'Input', type: 'string' }, N_PORT],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'n', label: 'N', type: 'number' }],
    execute: (node, inputs) => {
      const characters = graphemes(asString(inputs.input));
      const n = readCount(portOrConfig(inputs.n, node.data.n), 'N');
      return { output: characters.slice(n).join('') };
    },
  },

  {
    type: 'replace',
    label: 'Replace',
    category: 'Transform',
    description:
      'Replaces every occurrence of a substring with another string. This is a literal (non-regex) replacement — for a pattern-based version use Replace Pattern instead. An empty search leaves the input unchanged.',
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'search', label: 'Search', type: 'string' },
      { id: 'replaceWith', label: 'Replace With', type: 'string' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [
      { key: 'search', label: 'Search', type: 'text' },
      { key: 'replaceWith', label: 'Replace With', type: 'text' },
    ],
    execute: (node, inputs) => {
      const input = asString(inputs.input);
      const search = asString(portOrConfig(inputs.search, node.data.search));
      const replaceWith = asString(portOrConfig(inputs.replaceWith, node.data.replaceWith));
      if (search === '') return { output: input };

      const parts = input.split(search);
      const length = input.length + (parts.length - 1) * (replaceWith.length - search.length);
      if (length > MAX_STRING_LENGTH) {
        throw new Error(`Result of ${length} characters exceeds the limit of ${MAX_STRING_LENGTH}`);
      }
      return { output: parts.join(replaceWith) };
    },
  },

  {
    type: 'replace_pattern',
    label: 'Replace Pattern',
    category: 'Transform',
    description:
      'Regex-based find and replace, in Unicode mode. Accepts a pattern and replacement string plus optional flags — for example, replacing all vowels or applying ablaut by matching groups. An invalid pattern or one that runs too long is reported as an error.',
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'pattern', label: 'Pattern', type: 'string' },
      { id: 'replaceWith', label: 'Replace With', type: 'string' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [
      { key: 'pattern', label: 'Pattern', type: 'regex' },
      { key: 'replaceWith', label: 'Replace With', type: 'text' },
      {
        key: 'flags',
        label: 'Flags',
        type: 'text',
        description: 'Never set means g (replace every match). Flags without g, including a cleared field, replace only the first match.',
        default: 'g',
        unsetLabel: 'g',
      },
    ],
    execute: (node, inputs, _context, runtime) => {
      const pattern = asString(portOrConfig(inputs.pattern, node.data.pattern));
      const replaceWith = asString(portOrConfig(inputs.replaceWith, node.data.replaceWith));
      const flags = node.data.flags === undefined || node.data.flags === null ? 'g' : asString(node.data.flags);
      return { output: regexReplace(pattern, flags, asString(inputs.input), replaceWith, runtime?.regexTimeoutMs) };
    },
  },

  {
    type: 'substring',
    label: 'Substring',
    category: 'Transform',
    description:
      'Extracts a portion of the input string by start (inclusive) and optional end (exclusive) character index. A negative index is an error — use Get First N or Get Last N for those cases — and an end before the start gives an empty string. ' + CHARACTERS_NOTE,
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'start', label: 'Start', type: 'number' },
      { id: 'end', label: 'End', type: 'number' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [
      { key: 'start', label: 'Start', type: 'number', default: 0 },
      { key: 'end', label: 'End', type: 'number', unsetLabel: 'End of the input' },
    ],
    execute: (node, inputs) => {
      const start = readCount(portOrConfig(inputs.start, node.data.start), 'Start');
      const rawEnd = portOrConfig(inputs.end, node.data.end);
      const end = rawEnd === null || rawEnd === undefined || rawEnd === '' ? undefined : readCount(rawEnd, 'End');
      return { output: graphemes(asString(inputs.input)).slice(start, end).join('') };
    },
  },

  {
    type: 'to_uppercase',
    label: 'To Uppercase',
    category: 'Transform',
    description:
      'Converts the input string to uppercase. Applies locale-agnostic uppercasing using JavaScript default rules.',
    inputs: [{ id: 'input', label: 'Input', type: 'string' }],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    execute: (_node, inputs) => {
      return { output: asString(inputs.input).toUpperCase() };
    },
  },

  {
    type: 'to_lowercase',
    label: 'To Lowercase',
    category: 'Transform',
    description:
      'Converts the input string to lowercase. Useful as a normalization step before comparisons or as a transform in case-insensitive derivative flows.',
    inputs: [{ id: 'input', label: 'Input', type: 'string' }],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    execute: (_node, inputs) => {
      return { output: asString(inputs.input).toLowerCase() };
    },
  },

  {
    type: 'concatenate',
    label: 'Concatenate',
    category: 'Transform',
    description:
      'Joins its inputs together, leaving out empty ones. Supports a configurable separator which is inserted between non-empty parts — useful for hyphenated or dotted compound forms.',
    inputs: [
      { id: 'a', label: 'A', type: 'string' },
      { id: 'b', label: 'B', type: 'string' },
      { id: 'separator', label: 'Separator', type: 'string' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'separator', label: 'Separator', type: 'text' }],
    execute: (node, inputs) => {
      const parts = collectInputs(inputs, ['a', 'b']).map(asString).filter(part => part !== '');
      const separator = asString(portOrConfig(inputs.separator, node.data.separator));
      // Checked before joining: many edges from one long value would allocate far past the limit.
      const length = parts.reduce((sum, part) => sum + part.length, separator.length * Math.max(0, parts.length - 1));
      if (length > MAX_STRING_LENGTH) {
        throw new Error(`Result exceeds the limit of ${MAX_STRING_LENGTH} characters`);
      }
      return { output: parts.join(separator) };
    },
  },

  {
    type: 'get_last_n',
    label: 'Get Last N',
    category: 'Transform',
    description:
      'Returns the last N characters of the input string. Typically used to inspect a word ending before branching — for example, "what sound does this word end in?". ' + CHARACTERS_NOTE,
    inputs: [{ id: 'input', label: 'Input', type: 'string' }, N_PORT],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'n', label: 'N', type: 'number' }],
    execute: (node, inputs) => {
      const characters = graphemes(asString(inputs.input));
      const n = readCount(portOrConfig(inputs.n, node.data.n), 'N');
      return { output: characters.slice(Math.max(0, characters.length - n)).join('') };
    },
  },

  {
    type: 'get_first_n',
    label: 'Get First N',
    category: 'Transform',
    description:
      'Returns the first N characters of the input string. Useful for prefix inspection without destructively slicing the original word. ' + CHARACTERS_NOTE,
    inputs: [{ id: 'input', label: 'Input', type: 'string' }, N_PORT],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [{ key: 'n', label: 'N', type: 'number' }],
    execute: (node, inputs) => {
      const characters = graphemes(asString(inputs.input));
      const n = readCount(portOrConfig(inputs.n, node.data.n), 'N');
      return { output: characters.slice(0, n).join('') };
    },
  },

  {
    type: 'lookup_in_map',
    label: 'Lookup in Map',
    category: 'Transform',
    description:
      'Given a key, returns the corresponding value from a key→value map configured on the node. A default value may also be configured for keys that are not present — great for phenomena like vowel harmony.',
    inputs: [{ id: 'key', label: 'Key', type: 'string' }],
    outputs: [{ id: 'output', label: 'Result', type: 'string' }],
    configFields: [
      { key: 'map', label: 'Map (key→value)', type: 'map' },
      { key: 'defaultValue', label: 'Default', type: 'text' },
    ],
    execute: (node, inputs) => {
      const key = asString(inputs.key);
      const map = (node.data.map ?? {}) as Record<string, string>;
      const matchingKey = Object.keys(map).find(candidate => toNfc(candidate) === key);
      const value = matchingKey === undefined ? undefined : ownGet(map, matchingKey);
      return { output: normalizeValue(value ?? node.data.defaultValue ?? null) };
    },
  },
];

export default transformNodes;

import type { NodeDefinition, NodeOutput } from '../types.js';
import { asList, asString, graphemes, isEmptyValue, portOrConfig, readNumber, valuesEqual } from '../coerce.js';
import { regexTest } from '../safe-regex.js';

function oneOfNode(
  type: string,
  label: string,
  description: string,
  matches: (input: string, item: string) => boolean,
): NodeDefinition {
  return {
    type,
    label,
    category: 'Condition',
    description,
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'items', label: 'Items', type: 'array' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs): NodeOutput => {
      const input = asString(inputs.input);
      // Empty items are ignored: every string contains and starts with ''.
      const items = asList(inputs.items).map(asString).filter(item => item !== '');
      return { output: items.some(item => matches(input, item)) };
    },
  };
}

const conditionNodes: NodeDefinition[] = [
  oneOfNode(
    'contains_one_of',
    'Contains One Of',
    'Returns true if the input string contains any of the items from the connected list. Often paired with a variable reference — for example, "does this word contain any vowel?".',
    (input, item) => input.includes(item),
  ),

  oneOfNode(
    'starts_with_one_of',
    'Starts With One Of',
    'Returns true if the input string begins with any of the items from the connected list. Useful for detecting prefixes such as a gender marker or a class of consonants at the word start.',
    (input, item) => input.startsWith(item),
  ),

  oneOfNode(
    'ends_with_one_of',
    'Ends With One Of',
    'Returns true if the input string ends with any of the items from the connected list. Commonly used to branch a builder based on the final sound of a word — for example, "does this word end in a vowel?".',
    (input, item) => input.endsWith(item),
  ),

  {
    type: 'equals',
    label: 'Equals',
    category: 'Condition',
    description:
      'Returns true if both inputs are equal. Values are compared as strings after Unicode (NFC) normalization, so connecting an integer attribute on one side and a literal of the same number also compares true. All empty values are equal to each other.',
    inputs: [
      { id: 'a', label: 'A', type: 'any' },
      { id: 'b', label: 'B', type: 'any' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      return { output: valuesEqual(inputs.a, inputs.b) };
    },
  },

  {
    type: 'not_equals',
    label: 'Not Equals',
    category: 'Condition',
    description:
      'The inverse of Equals: returns true when the two inputs differ. Use this to gate a branch on a mismatch rather than a match.',
    inputs: [
      { id: 'a', label: 'A', type: 'any' },
      { id: 'b', label: 'B', type: 'any' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      return { output: !valuesEqual(inputs.a, inputs.b) };
    },
  },

  {
    type: 'is_empty',
    label: 'Is Empty',
    category: 'Condition',
    description:
      'Returns true if the input is null, undefined, an empty string or an empty list. Useful for validation rules that fire when an attribute has not been filled in.',
    inputs: [{ id: 'input', label: 'Input', type: 'any' }],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      return { output: isEmptyValue(inputs.input) };
    },
  },

  {
    type: 'length_compare',
    label: 'Length Compare',
    category: 'Condition',
    description:
      'Compares the length of the input in characters (grapheme clusters, so a letter plus its combining marks counts as one) against a number using the selected operator (equals, greater than, less than, etc.). Typical use: "word length must be greater than 2".',
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'value', label: 'Value', type: 'number' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    configFields: [
      {
        key: 'operator',
        label: 'Operator',
        type: 'select',
        options: ['equals', 'not_equals', 'greater_than', 'less_than', 'greater_or_equal', 'less_or_equal'],
        default: 'equals',
        unsetLabel: 'equals',
      },
      {
        key: 'value',
        label: 'Value',
        type: 'number',
        description: 'Used when the Value input is not connected.',
      },
    ],
    execute: (node, inputs) => {
      const compareValue = readNumber(portOrConfig(inputs.value, node.data.value), 'Value');
      const operator = (inputs.operator ?? node.data.operator ?? 'equals') as string; // "operator" is a legacy port
      const len = graphemes(asString(inputs.input)).length;

      switch (operator) {
        case 'equals': return { output: len === compareValue };
        case 'not_equals': return { output: len !== compareValue };
        case 'greater_than': return { output: len > compareValue };
        case 'less_than': return { output: len < compareValue };
        case 'greater_or_equal': return { output: len >= compareValue };
        case 'less_or_equal': return { output: len <= compareValue };
        default: throw new Error(`Unknown operator: ${String(operator).slice(0, 40)}`);
      }
    },
  },

  {
    type: 'matches_pattern',
    label: 'Matches Pattern',
    category: 'Condition',
    description:
      'Tests the input string against a regular expression pattern. Supports standard JavaScript regex syntax in Unicode mode, so \\p{L} works, and optional flags such as "i" for case-insensitive matching — for example, "^[aeiou]" to check if a word starts with a vowel. An invalid pattern or one that runs too long is reported as an error.',
    inputs: [
      { id: 'input', label: 'Input', type: 'string' },
      { id: 'pattern', label: 'Pattern', type: 'string' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    configFields: [
      { key: 'pattern', label: 'Pattern', type: 'regex' },
      { key: 'flags', label: 'Flags', type: 'text', description: 'Optional, for example i. Unicode mode is always on.' },
    ],
    execute: (node, inputs, _context, runtime) => {
      const pattern = asString(portOrConfig(inputs.pattern, node.data.pattern));
      const flags = asString(node.data.flags);
      return { output: regexTest(pattern, flags, asString(inputs.input), runtime?.regexTimeoutMs) };
    },
  },

  {
    type: 'is_one_of',
    label: 'Is One Of',
    category: 'Condition',
    description:
      'Returns true if the input value matches exactly one of the items in the connected list. Unlike Contains One Of this is an exact match against each item, not a substring check.',
    inputs: [
      { id: 'input', label: 'Input', type: 'any' },
      { id: 'items', label: 'Items', type: 'array' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      return { output: asList(inputs.items).some(item => valuesEqual(item, inputs.input)) };
    },
  },

  {
    type: 'attribute_equals',
    label: 'Attribute Equals',
    category: 'Condition',
    description:
      'Compares two attribute values against each other. Equivalent to Equals but clearly signals that both sides are attribute lookups — useful for "word_type equals other_attribute" style checks.',
    inputs: [
      { id: 'a', label: 'Attribute A', type: 'any' },
      { id: 'b', label: 'Attribute B', type: 'any' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      return { output: valuesEqual(inputs.a, inputs.b) };
    },
  },
];

export default conditionNodes;

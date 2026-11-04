import type { NodeDefinition, VariableContext } from '../types.js';
import { normalizeValue, ownGet, readNumber, readWholeNumberText, referenceName } from '../coerce.js';

// Variable items are stored as text, so they take their declared type here.
function parseVariableItem(item: unknown, variable: VariableContext, name: string): unknown {
  if (variable.dataType === 'integer' && typeof item === 'string') {
    const number = readWholeNumberText(item);
    if (number === undefined) {
      throw new Error(`Variable "${name}" holds "${item.slice(0, 40)}", which is not a whole number`);
    }
    return number;
  }
  if (variable.dataType === 'boolean' && typeof item === 'string') {
    if (item !== 'true' && item !== 'false') {
      throw new Error(`Variable "${name}" holds "${item.slice(0, 40)}", which is not true or false`);
    }
    return item === 'true';
  }
  return normalizeValue(item);
}

const inputNodes: NodeDefinition[] = [
  {
    type: 'attribute_input',
    label: 'Attribute Input',
    category: 'Input',
    description:
      'Reads the value of a specified attribute from the current word. This is the primary way to pull word data into a graph — for example, the word text itself, the word type, or any custom attribute.',
    inputs: [],
    outputs: [{ id: 'output', label: 'Value', type: 'any' }],
    configFields: [{ key: 'attributeIdentifier', label: 'Attribute', type: 'attribute' }],
    execute: (node, _inputs, context) => {
      const identifier = referenceName(node.data.attributeIdentifier);
      return { output: normalizeValue(ownGet(context.attributeValues, identifier) ?? null) };
    },
  },

  {
    type: 'derivative_input',
    label: 'Derivative Input',
    category: 'Input',
    description:
      'Reads the value of another derivative on the current word. Use this inside a builder to compose a new derivative from one already computed — for example, building a past participle from an existing past tense.',
    inputs: [],
    outputs: [{ id: 'output', label: 'Value', type: 'string' }],
    configFields: [{ key: 'derivativeIdentifier', label: 'Derivative', type: 'text' }],
    execute: (node, _inputs, context) => {
      const identifier = referenceName(node.data.derivativeIdentifier);
      return { output: normalizeValue(ownGet(context.derivativeValues, identifier) ?? null) };
    },
  },

  {
    type: 'literal_value',
    label: 'Literal Value',
    category: 'Input',
    description:
      'A hardcoded constant that you configure directly on the node. Use it when you need a fixed string, number, or boolean to feed into a downstream comparison or transform — for example, the suffix "ed" or the number 3.',
    inputs: [],
    outputs: [{ id: 'output', label: 'Value', type: 'any' }],
    // The literal field edits valueType along with the value, so the two stay consistent.
    configFields: [{ key: 'value', label: 'Value', type: 'literal', options: ['string', 'integer', 'boolean'], default: '' }],
    execute: (node) => {
      const valueType = node.data.valueType as string | undefined;
      const raw = node.data.value;

      switch (valueType) {
        case 'integer': {
          const n = typeof raw === 'string' && raw.trim() !== '' ? readWholeNumberText(raw) : readNumber(raw, 'Literal value');
          if (n === undefined || (typeof n === 'number' && !Number.isSafeInteger(n))) {
            throw new Error(`Literal value must be a whole number, got "${String(raw).slice(0, 40)}"`);
          }
          return { output: n };
        }
        case 'boolean':
          return { output: raw === true || raw === 'true' };
        case 'string':
          return { output: raw === null || raw === undefined ? '' : normalizeValue(String(raw)) };
        default:
          // No valueType specified — pass through raw value preserving its type
          return { output: normalizeValue(raw ?? null) };
      }
    },
  },

  {
    type: 'variable_reference',
    label: 'Variable Reference',
    category: 'Input',
    description:
      'Reads a project-level variable. For Array variables, outputs the list of items (commonly wired into Contains/Starts/Ends/Is One Of nodes). For Constant variables, outputs the single stored value.',
    inputs: [],
    outputs: [{ id: 'output', label: 'Value', type: 'any' }],
    configFields: [{ key: 'variableName', label: 'Variable', type: 'variable' }],
    execute: (node, _inputs, context) => {
      const name = referenceName(node.data.variableName);
      const variable = ownGet(context.variables, name);
      if (!variable || name === undefined) return { output: null };
      // Constants return the single value; arrays return the list
      if (variable.kind === 'constant') {
        return { output: parseVariableItem(variable.items[0] ?? null, variable, name) };
      }
      return { output: variable.items.map(item => parseVariableItem(item, variable, name)) };
    },
  },
];

export default inputNodes;

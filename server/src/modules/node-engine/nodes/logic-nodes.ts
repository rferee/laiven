import type { NodeDefinition } from '../types.js';
import { collectInputs, toBool } from '../coerce.js';

const logicNodes: NodeDefinition[] = [
  {
    type: 'and',
    label: 'AND',
    category: 'Logic',
    description:
      'Boolean AND: outputs true only when every connected input is true. Use it to combine multiple conditions that must all hold — e.g. "word type is verb AND word ends in vowel".',
    inputs: [
      { id: 'a', label: 'A', type: 'boolean' },
      { id: 'b', label: 'B', type: 'boolean' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      const values = collectInputs(inputs, ['a', 'b']).map(toBool);
      return { output: values.length > 0 && values.every(v => v) };
    },
  },

  {
    type: 'or',
    label: 'OR',
    category: 'Logic',
    description:
      'Boolean OR: outputs true when at least one connected input is true. Use it when any of several alternative conditions should trigger the same branch.',
    inputs: [
      { id: 'a', label: 'A', type: 'boolean' },
      { id: 'b', label: 'B', type: 'boolean' },
    ],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      return { output: collectInputs(inputs, ['a', 'b']).some(toBool) };
    },
  },

  {
    type: 'not',
    label: 'NOT',
    category: 'Logic',
    description:
      'Boolean NOT: outputs the inverse of the input boolean. Wrap any condition in NOT to negate its meaning without rewriting it.',
    inputs: [{ id: 'input', label: 'Input', type: 'boolean' }],
    outputs: [{ id: 'output', label: 'Result', type: 'boolean' }],
    execute: (_node, inputs) => {
      if (inputs.input === undefined) throw new Error('The Input is not connected');
      return { output: !toBool(inputs.input) };
    },
  },
];

export default logicNodes;

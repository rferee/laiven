import type { NodeDefinition } from '../types.js';
import { asString, portOrConfig, toBool } from '../coerce.js';

const flowNodes: NodeDefinition[] = [
  {
    type: 'if_branch',
    label: 'If / Branch',
    category: 'Flow Control',
    description:
      'Takes a boolean condition and a value and routes that value to either the "True" output or the "False" output depending on the condition. Downstream nodes connected to the non-taken branch are skipped.',
    inputs: [
      { id: 'condition', label: 'Condition', type: 'boolean' },
      { id: 'value', label: 'Value', type: 'any' },
    ],
    outputs: [
      { id: 'true', label: 'True', type: 'any' },
      { id: 'false', label: 'False', type: 'any' },
    ],
    execute: (_node, inputs) => {
      const condition = toBool(inputs.condition);
      const branch = condition ? 'true' : 'false';
      // Only an unconnected value defaults to the condition: a connected empty
      // value has to stay empty instead of turning into the text "true".
      const value = inputs.value === undefined ? condition : inputs.value;
      return { [branch]: value, _branch: branch };
    },
  },

  {
    type: 'return_rule',
    label: 'Return (Rule)',
    category: 'Flow Control',
    terminal: 'rule',
    description:
      'Terminal node for a rule graph. Outputs pass (true) or fail (false) based on the boolean input, and can carry an optional message shown to the user when a required rule fails. Pass must be connected: a rule with an unconnected return cannot be evaluated.',
    inputs: [
      { id: 'pass', label: 'Pass', type: 'boolean' },
      { id: 'message', label: 'Message', type: 'string' },
    ],
    outputs: [],
    configFields: [{ key: 'message', label: 'Message', type: 'text' }],
    execute: (node, inputs) => {
      let pass: boolean;
      if (inputs.pass !== undefined) {
        pass = toBool(inputs.pass);
      } else if (typeof node.data.pass === 'boolean') {
        pass = node.data.pass;
      } else {
        throw new Error('The Pass input is not connected');
      }
      return { output: pass, message: asString(portOrConfig(inputs.message, node.data.message)), _terminal: true, _type: 'rule' };
    },
  },

  {
    type: 'return_builder',
    label: 'Return (Builder)',
    category: 'Flow Control',
    terminal: 'builder',
    description:
      'Terminal node for a builder graph. Outputs the final constructed string that becomes the derivative value for the current word.',
    inputs: [{ id: 'value', label: 'Value', type: 'string' }],
    outputs: [],
    execute: (_node, inputs) => {
      const value = inputs.value !== undefined ? inputs.value : inputs.input; // "input" is a legacy port in stored graphs
      if (value === undefined) throw new Error('The Value input is not connected');
      return { output: asString(value), _terminal: true, _type: 'builder' };
    },
  },

  {
    type: 'merge',
    label: 'Merge',
    category: 'Flow Control',
    description:
      'Joins two branches of an If/Branch back into a single path, taking whichever branch was active. Use this when both branches flow into common downstream nodes.',
    inputs: [
      { id: 'true', label: 'True Path', type: 'any' },
      { id: 'false', label: 'False Path', type: 'any' },
    ],
    outputs: [{ id: 'output', label: 'Output', type: 'any' }],
    execute: (_node, inputs) => {
      return { output: inputs.true ?? inputs.false ?? inputs.input ?? null }; // "input" is a legacy port
    },
  },
];

export default flowNodes;

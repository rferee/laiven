import vm from 'node:vm';
import { MAX_PATTERN_LENGTH, MAX_STRING_LENGTH, REGEX_TIMEOUT_MS } from './limits.js';

// User-authored patterns can backtrack exponentially, and neither try/catch nor
// a timer can interrupt that on the event loop. A vm script's timeout can: V8
// checks for termination while matching, and the catastrophic patterns below
// stopped on time on Node 20.20, 22.22 and 26.13 (`^(a+)+$`, `^(a|a)*$`, backreferences,
// lookaheads). The script is sync and keeps JavaScript regex syntax, so stored
// patterns with lookaround or backreferences keep working.
//
// Replacement loops over exec instead of calling String.prototype.replace. Native
// `$&` and `$'` expansion allocates in C++, where the timeout cannot fire (600 MB and
// 800 ms measured), and a global replace buffers every match before its first
// callback, so the output budget has to be checked one match at a time.
const SCRIPT_SOURCE = `(function (a) {
  var re = new RegExp(a.pattern, a.flags);
  if (a.op === 'compile') return true;
  if (a.op === 'test') return re.test(a.input);

  var input = a.input;
  var template = a.replacement;
  var max = a.maxLength;
  var isPlain = template.indexOf('$') === -1;
  var total = input.length;

  function tooLong() {
    throw new Error('Replacement result exceeds the limit of ' + max + ' characters');
  }

  // GetSubstitution from the ECMAScript specification.
  function expand(match, captures, position, groups) {
    var out = '';
    var i = 0;
    var len = template.length;
    while (i < len) {
      var d = template.indexOf('$', i);
      if (d === -1 || d === len - 1) { out += template.slice(i); break; }
      out += template.slice(i, d);
      var c = template[d + 1];
      if (c === '$') { out += '$'; i = d + 2; }
      else if (c === '&') { out += match; i = d + 2; }
      else if (c === '\`') { out += input.slice(0, position); i = d + 2; }
      else if (c === "'") { out += input.slice(position + match.length); i = d + 2; }
      else if (c >= '0' && c <= '9') {
        var next = template[d + 2];
        var two = next >= '0' && next <= '9' ? Number(c + next) : 0;
        var index = two >= 1 && two <= captures.length ? two : Number(c);
        if (index >= 1 && index <= captures.length) {
          var capture = captures[index - 1];
          if (capture !== undefined) out += capture;
          i = d + (index === two ? 3 : 2);
        } else { out += '$'; i = d + 1; }
      } else if (c === '<' && groups !== undefined) {
        var close = template.indexOf('>', d + 2);
        if (close === -1) { out += '$'; i = d + 1; }
        else {
          var named = groups[template.slice(d + 2, close)];
          if (named !== undefined) out += named;
          i = close + 1;
        }
      } else { out += '$'; i = d + 1; }
      if (out.length > max) tooLong();
    }
    return out;
  }

  var fullUnicode = re.unicode || re.unicodeSets;
  var out = '';
  var next = 0;
  for (;;) {
    var m = re.exec(input);
    if (m === null) break;
    var match = m[0];
    var result = isPlain ? template : expand(match, m.slice(1), m.index, m.groups);
    total += result.length - match.length;
    if (total > max) tooLong();
    out += input.slice(next, m.index) + result;
    next = m.index + match.length;
    if (!re.global) break;
    if (match === '') {
      var at = re.lastIndex;
      var code = fullUnicode && at < input.length ? input.codePointAt(at) : 0;
      re.lastIndex = at + (code > 0xffff ? 2 : 1);
    }
  }
  return out + input.slice(next);
})(args)`;

interface RegexCall {
  op: 'compile' | 'test' | 'replace';
  pattern: string;
  flags: string;
  input?: string;
  replacement?: string;
  maxLength?: number;
}

const box: { args?: RegexCall } = {};
const context = vm.createContext(box, { codeGeneration: { strings: false, wasm: false } });
const script = new vm.Script(SCRIPT_SOURCE, { filename: 'safe-regex.vm.js' });

export class RegexTimeoutError extends Error {
  constructor() {
    super('Regular expression took too long and was stopped');
    this.name = 'RegexTimeoutError';
  }
}

/** Without Unicode mode `\p{L}` silently never matches and astral letters split, so it is on by default. */
function withUnicodeFlag(flags: string): string {
  return /[uv]/.test(flags) ? flags : `${flags}u`;
}

function run(call: RegexCall, timeoutMs: number): unknown {
  box.args = call;
  try {
    return script.runInContext(context, { timeout: Math.max(1, Math.ceil(timeoutMs)) });
  } catch (err) {
    if ((err as { code?: string } | null)?.code === 'ERR_SCRIPT_EXECUTION_TIMEOUT') {
      throw new RegexTimeoutError();
    }
    // Errors thrown in the vm come from another realm: instanceof Error is false there.
    throw new Error(String((err as { message?: unknown } | null)?.message ?? err));
  } finally {
    box.args = undefined;
  }
}

function compiles(pattern: string, flags: string): boolean {
  try {
    run({ op: 'compile', pattern, flags }, REGEX_TIMEOUT_MS);
    return true;
  } catch {
    return false;
  }
}

function execute(call: RegexCall, timeoutMs: number): unknown {
  const { flags } = call;
  if (call.pattern === '') throw new Error('Regular expression pattern is empty');
  if (call.pattern.length > MAX_PATTERN_LENGTH) {
    throw new Error(`Regular expression pattern exceeds the limit of ${MAX_PATTERN_LENGTH} characters`);
  }
  const pattern = call.pattern.normalize('NFC');
  const unicodeFlags = withUnicodeFlag(flags);

  if (unicodeFlags === flags || compiles(pattern, unicodeFlags) || !compiles(pattern, flags)) {
    return run({ ...call, pattern, flags: unicodeFlags }, timeoutMs);
  }
  // Stored patterns with loose escapes such as \- are only invalid in the Unicode mode
  // added here, so they keep their original meaning. A pattern asking for Unicode
  // syntax would silently never match without it, so that is an error instead.
  if (/\\[pP]\{|\\u\{/.test(pattern)) {
    throw new Error('Invalid regular expression: uses Unicode syntax together with an escape that Unicode mode rejects');
  }
  return run({ ...call, pattern }, timeoutMs);
}

/** Throws when the pattern or flags cannot be compiled. For checking a graph at save time. */
export function assertValidRegex(pattern: string, flags: string): void {
  execute({ op: 'compile', pattern, flags }, REGEX_TIMEOUT_MS);
}

export function regexTest(pattern: string, flags: string, input: string, timeoutMs = REGEX_TIMEOUT_MS): boolean {
  return execute({ op: 'test', pattern, flags, input }, timeoutMs) as boolean;
}

export function regexReplace(
  pattern: string,
  flags: string,
  input: string,
  replacement: string,
  timeoutMs = REGEX_TIMEOUT_MS,
): string {
  return execute({ op: 'replace', pattern, flags, input, replacement, maxLength: MAX_STRING_LENGTH }, timeoutMs) as string;
}

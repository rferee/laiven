// Shared value handling for node executors, so that Unicode and validation
// rules live in one place. A "character" is a grapheme cluster, and all text
// is compared and produced in NFC.

import { toNfc } from '../../utils/unicode.js';

const segmenter = new Intl.Segmenter('und', { granularity: 'grapheme' });
const PRINTABLE_ASCII = /^[\x20-\x7e]*$/;

export function graphemes(text: string): string[] {
  if (PRINTABLE_ASCII.test(text)) return text.split('');
  return Array.from(segmenter.segment(text), part => part.segment);
}

/** NFC-normalizes strings, including those inside lists. */
export function normalizeValue(value: unknown): unknown {
  if (typeof value === 'string') return toNfc(value);
  if (Array.isArray(value)) return value.map(normalizeValue);
  return value;
}

export function asString(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return toNfc(value);
  if (typeof value === 'object' && !Array.isArray(value)) {
    throw new Error('Expected text but received an object');
  }
  return toNfc(String(value));
}

/** Reads a list port. A single value counts as a list of one. */
export function asList(value: unknown): unknown[] {
  if (value === null || value === undefined) return [];
  return Array.isArray(value) ? value : [value];
}

export function toBool(value: unknown): boolean {
  if (typeof value === 'string') {
    const text = value.trim().toLowerCase();
    return value !== '' && text !== 'false' && text !== '0';
  }
  if (Array.isArray(value)) return value.length > 0;
  return Boolean(value);
}

export function isEmptyValue(value: unknown): boolean {
  return value === null || value === undefined || value === '' || (Array.isArray(value) && value.length === 0);
}

/** Equality for graph values: compared as NFC strings, and every kind of empty is equal. */
export function valuesEqual(a: unknown, b: unknown): boolean {
  if (isEmptyValue(a) || isEmptyValue(b)) return isEmptyValue(a) && isEmptyValue(b);
  if (Array.isArray(a) || Array.isArray(b)) {
    return Array.isArray(a) && Array.isArray(b)
      && a.length === b.length
      && a.every((item, index) => valuesEqual(item, b[index]));
  }
  if (typeof a === 'object' || typeof b === 'object') return a === b;
  return asString(a) === asString(b);
}

function describeValue(value: unknown): string {
  return String(value).slice(0, 40);
}

function isBlank(value: unknown): boolean {
  return value === null || value === undefined || (typeof value === 'string' && value.trim() === '');
}

/** Reads a required number. A field that was never filled in or was cleared counts as 0. */
export function readNumber(value: unknown, label: string): number {
  if (isBlank(value)) return 0;
  const number = typeof value === 'number' || typeof value === 'string' ? Number(value) : NaN;
  if (!Number.isFinite(number)) throw new Error(`${label} must be a number, got "${describeValue(value)}"`);
  return number;
}

/**
 * A configurable port's value. Configuration applies only while the port is not
 * connected: a connected port that delivers null stays empty.
 */
export function portOrConfig(input: unknown, config: unknown): unknown {
  return input === undefined ? config : input;
}

const WHOLE_NUMBER_TEXT = /^[+-]?\d+$/;

/**
 * Reads whole-number text. Beyond the range a number holds exactly, digits stay text:
 * rounding would change the value, and two different numbers would compare equal.
 */
export function readWholeNumberText(text: string): number | string | undefined {
  const number = Number(text);
  if (text.trim() === '' || !Number.isInteger(number)) return undefined;
  if (Number.isSafeInteger(number)) return number;
  return WHOLE_NUMBER_TEXT.test(text.trim()) ? text.trim() : undefined;
}

/** Reads a count or index: a non-negative whole number. */
export function readCount(value: unknown, label: string): number {
  const number = readNumber(value, label);
  if (!Number.isInteger(number) || number < 0) {
    throw new Error(`${label} must be a non-negative whole number, got "${describeValue(value)}"`);
  }
  return number;
}

/**
 * The name a node's reference field reads, or undefined when none is selected. Saves
 * only accept text, but stored graphs can hold other JSON, which is read by its text
 * form. Execution, reference checks and renames all go through this, so they agree.
 */
export function referenceName(value: unknown): string | undefined {
  return value === null || value === undefined ? undefined : String(value);
}

/** Looks up a key without reaching inherited properties such as "constructor". */
export function ownGet<T>(record: Record<string, T> | null | undefined, key: string | undefined): T | undefined {
  if (record === null || typeof record !== 'object' || key === undefined) return undefined;
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

const VARIADIC_HANDLE = /^input_(\d+)$/;

export function isVariadicHandle(handle: string): boolean {
  return VARIADIC_HANDLE.test(handle);
}

/** Values of the named ports followed by every input_N port in numeric order. */
export function collectInputs(inputs: Record<string, unknown>, ports: string[]): unknown[] {
  const variadic = Object.keys(inputs)
    .filter(isVariadicHandle)
    .sort((a, b) => Number(a.slice(6)) - Number(b.slice(6)));
  return [...ports, ...variadic]
    .map(handle => inputs[handle])
    .filter(value => value !== undefined);
}

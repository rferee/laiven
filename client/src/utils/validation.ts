/**
 * Shared form validators, compatible with Mantine useForm `validate` functions.
 * The limits match the server's. Text fields are validated as they will be sent:
 * trimmed. Passwords are left exactly as typed.
 */

export const EMAIL_REGEX = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;
export const MAX_TEXT_LENGTH = 255;
export const MAX_EMAIL_BYTES = 2000;
export const MIN_PASSWORD_LENGTH = 8;
// bcrypt ignores everything after the first 72 bytes, so the server refuses more.
export const MAX_PASSWORD_BYTES = 72;

/** Length as the server counts it for text it stores as sent: characters, not surrogates. */
export function characterCount(value: string): number {
  return [...value].length;
}

/** The same for what the server stores in NFC: attribute, type and variable names, options, identifiers. */
export function nfcCharacterCount(value: string): number {
  return characterCount(value.normalize('NFC'));
}

/** Validate an email field (required, format, length). */
export function validateEmail(value: string): string | null {
  const email = value.trim();
  if (!email) return 'Email is required';
  if (new TextEncoder().encode(email.toLowerCase()).length > MAX_EMAIL_BYTES) return 'Email is too long';
  if (!EMAIL_REGEX.test(email)) return 'Invalid email address';
  return null;
}

/** Validate a new password. Use `label` when the field isn't simply "Password". */
export function validatePassword(value: string, label = 'Password'): string | null {
  if (!value) return `${label} is required`;
  if (value.length < MIN_PASSWORD_LENGTH) return `${label} must be at least ${MIN_PASSWORD_LENGTH} characters`;
  if (new TextEncoder().encode(value).length > MAX_PASSWORD_BYTES) {
    return `${label} must be at most ${MAX_PASSWORD_BYTES} bytes`;
  }
  return null;
}

/** Returns a validator for a required text field, such as a name. */
export function requiredText(label: string, maxLength = MAX_TEXT_LENGTH): (value: string) => string | null {
  return (value) => {
    const text = value.trim();
    if (!text) return `${label} is required`;
    if (characterCount(text) > maxLength) return `${label} must be at most ${maxLength} characters`;
    return null;
  };
}

/**
 * Returns a validator that checks the confirmation field matches the given password.
 *
 * Usage with Mantine useForm:
 *   confirmPassword: (v, values) => validateConfirmPassword(values.password)(v)
 */
export function validateConfirmPassword(password: string): (value: string) => string | null {
  return (value: string) => (value !== password ? 'Passwords do not match' : null);
}

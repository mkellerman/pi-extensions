export const TERMINAL_TRUNCATION_INDICATOR = '…[truncated]' as const;

// Practical, deterministic limits for child-controlled evidence rendered in the parent terminal/UI.
export const TERMINAL_STRING_LIMITS = {
  label: 120,
  summary: 2_000,
  claim: 1_000,
  citation: 300,
  artifactPath: 500,
  artifactDescription: 1_000,
  command: 1_000,
  unresolved: 1_000,
} as const;

export const OSC_PATTERN = /(?:\u001b\]|\u009d)[\s\S]*?(?:\u0007|\u001b\\|\u009c)/g;
export const STRING_TERMINATED_CONTROL_PATTERN = /\u001b[PX^_][\s\S]*?(?:\u001b\\|\u009c)/g;
export const ANSI_ESCAPE_PATTERN = /(?:\u001b\[[0-?]*[ -/]*[@-~]|\u009b[0-?]*[ -/]*[@-~]|\u001b[@-Z\\-_]|\u001b\([A-Za-z0-9]|\u001b\)[A-Za-z0-9])/g;
export const CONTROL_CHARACTER_PATTERN = /[\u0000-\u001f\u007f-\u009f]/g;

export type TerminalStringField = keyof typeof TERMINAL_STRING_LIMITS;

export interface SanitizeTerminalStringOptions {
  maxChars?: number;
  trim?: boolean;
}

export function truncateTerminalString(value: string, maxChars: number): string {
  if (maxChars < 0) maxChars = 0;
  if (value.length <= maxChars) return value;
  if (maxChars === 0) return '';
  if (maxChars <= TERMINAL_TRUNCATION_INDICATOR.length) {
    return TERMINAL_TRUNCATION_INDICATOR.slice(0, maxChars);
  }
  return `${value.slice(0, maxChars - TERMINAL_TRUNCATION_INDICATOR.length)}${TERMINAL_TRUNCATION_INDICATOR}`;
}

export function stripTerminalControls(value: string): string {
  return value
    .replace(OSC_PATTERN, '')
    .replace(STRING_TERMINATED_CONTROL_PATTERN, '')
    .replace(ANSI_ESCAPE_PATTERN, '')
    .replace(CONTROL_CHARACTER_PATTERN, '');
}

export function sanitizeTerminalString(value: string, options: SanitizeTerminalStringOptions = {}): string {
  const stripped = stripTerminalControls(value);
  const normalized = options.trim === false ? stripped : stripped.trim();
  return typeof options.maxChars === 'number' ? truncateTerminalString(normalized, options.maxChars) : normalized;
}

export function sanitizeTerminalField(field: TerminalStringField, value: string, options: Omit<SanitizeTerminalStringOptions, 'maxChars'> = {}): string {
  return sanitizeTerminalString(value, { ...options, maxChars: TERMINAL_STRING_LIMITS[field] });
}

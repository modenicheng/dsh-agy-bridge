/**
 * Small, dependency-free sizing helpers shared by the MCP proxy, handlers and
 * transcript projection.
 *
 * AGY spills text above roughly 12–15 KB to a file.  The bridge targets a
 * 14 KB soft budget measured against compact JSON, which is stricter than the
 * old pretty-printed payloads and keeps responses inline in normal use.
 */

export const DEFAULT_RESPONSE_CHARS = 14_000;
export const DEFAULT_MAX_ITEMS = 80;
export const MAX_RESPONSE_CHARS = 200_000;

export interface ClippedText {
  readonly text: string;
  readonly truncated: boolean;
  readonly totalChars: number;
}

export function clampInteger(
  value: unknown,
  fallback: number,
  min: number,
  max: number,
): number {
  if (typeof value !== 'number' || !Number.isFinite(value)) return fallback;
  return Math.min(Math.max(Math.trunc(value), min), max);
}

export function clipText(text: string, maxChars: number): ClippedText {
  if (text.length <= maxChars) {
    return { text, truncated: false, totalChars: text.length };
  }
  const suffix = `\n... [truncated ${text.length - maxChars} chars; use dsh_session_inspect with this itemId]`;
  return {
    text: `${text.slice(0, maxChars)}${suffix}`,
    truncated: true,
    totalChars: text.length,
  };
}

/** Trim a one-line summary without adding a newline. */
export function clipInline(text: string, maxChars: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  if (clean.length <= maxChars) return clean;
  if (maxChars <= 3) return clean.slice(0, Math.max(0, maxChars));
  return `${clean.slice(0, maxChars - 3).trimEnd()}...`;
}

export function compactJson(value: unknown): string {
  return JSON.stringify(value);
}

export function serializedSize(value: unknown): { readonly chars: number; readonly bytes: number } {
  const json = compactJson(value);
  return { chars: json.length, bytes: Buffer.byteLength(json, 'utf8') };
}

export function fitsBudget(value: unknown, maxResponseChars: number): boolean {
  const size = serializedSize(value);
  return size.chars <= maxResponseChars && size.bytes <= maxResponseChars;
}

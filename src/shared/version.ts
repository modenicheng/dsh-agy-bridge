/**
 * Single source of truth for the bridge package version.
 *
 * Resolved relative to `import.meta.url` so both `src/` (direct Node type
 * stripping) and compiled `dist/` modules read the repository's package.json.
 */

import { readFileSync } from 'node:fs';
import { fileURLToPath } from 'node:url';

const DEFAULT_PACKAGE_JSON_URL = new URL('../../package.json', import.meta.url);

export function readPackageVersion(
  packageJsonUrl: URL | string = DEFAULT_PACKAGE_JSON_URL,
): string {
  let raw: string;
  try {
    raw = readFileSync(packageJsonUrl, 'utf8');
  } catch (error) {
    const location = packageJsonUrl instanceof URL ? fileURLToPath(packageJsonUrl) : packageJsonUrl;
    throw new Error(
      `Unable to read package version from ${location}: ${error instanceof Error ? error.message : String(error)}`,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('Unable to read package version: package.json contains invalid JSON.');
  }

  const version =
    typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>).version
      : undefined;
  if (typeof version !== 'string' || version.trim().length === 0) {
    throw new Error('Unable to read package version: package.json is missing a non-empty "version".');
  }
  return version.trim();
}

export const BRIDGE_VERSION: string = readPackageVersion();

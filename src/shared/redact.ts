/**
 * Focused scrubber that ensures the bridge's own ephemeral IPC token
 * can never leak back through tool results, transcripts, or diagnostics,
 * without mangling user code or workspace .env values.
 */

export class BridgeTokenScrubber {
  private readonly tokens = new Set<string>();

  register(token: string): () => void {
    if (token.length >= 16) {
      this.tokens.add(token);
    }
    return () => {
      this.tokens.delete(token);
    };
  }

  scrubString(input: string): string {
    if (this.tokens.size === 0 || input.length === 0) return input;
    let out = input;
    for (const token of this.tokens) {
      if (out.includes(token)) {
        out = out.split(token).join('[REDACTED_BRIDGE_TOKEN]');
      }
    }
    return out;
  }

  scrubValue<T>(value: T): T {
    if (this.tokens.size === 0 || value === null || value === undefined) return value;
    if (typeof value === 'string') {
      return this.scrubString(value) as T;
    }
    if (Array.isArray(value)) {
      let changed = false;
      const copy = value.map((item) => {
        const next = this.scrubValue(item);
        if (next !== item) changed = true;
        return next;
      });
      return (changed ? copy : value) as T;
    }
    if (typeof value === 'object') {
      let changed = false;
      const out: Record<string, unknown> = {};
      for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
        const next = this.scrubValue(val);
        if (next !== val) changed = true;
        out[key] = next;
      }
      return (changed ? out : value) as T;
    }
    return value;
  }
}

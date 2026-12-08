/**
 * Splits a stream of LLM text deltas into speakable chunks so TTS can start
 * on the first sentence while the model is still writing the rest.
 */

const ABBREVIATIONS = new Set([
  "dr", "mr", "mrs", "ms", "st", "no", "vs", "etc", "e.g", "i.e", "approx", "rs", "jr", "sr", "prof",
]);

export interface ChunkerOptions {
  /** Minimum characters before the first chunk is emitted (lower = faster first audio). */
  firstMinChars?: number;
  /** Minimum characters for later chunks (higher = better prosody, fewer requests). */
  minChars?: number;
  /** Force a split at a comma or space once a chunk grows this long. */
  maxChars?: number;
}

export class SentenceChunker {
  private buffer = "";
  private emitted = 0;
  private readonly firstMinChars: number;
  private readonly minChars: number;
  private readonly maxChars: number;

  constructor(options: ChunkerOptions = {}) {
    this.firstMinChars = options.firstMinChars ?? 12;
    this.minChars = options.minChars ?? 40;
    this.maxChars = options.maxChars ?? 220;
  }

  /** Add a delta; returns zero or more complete chunks. */
  push(delta: string): string[] {
    this.buffer += delta;
    const out: string[] = [];
    for (;;) {
      const cut = this.findCut();
      if (cut < 0) break;
      const chunk = this.buffer.slice(0, cut).trim();
      this.buffer = this.buffer.slice(cut);
      if (chunk) {
        out.push(chunk);
        this.emitted++;
      }
    }
    return out;
  }

  /** Returns whatever text remains, as a final chunk. */
  flush(): string[] {
    const rest = this.buffer.trim();
    this.buffer = "";
    if (!rest) return [];
    this.emitted++;
    return [rest];
  }

  private findCut(): number {
    const min = this.emitted === 0 ? this.firstMinChars : this.minChars;
    const text = this.buffer;

    for (let i = 0; i < text.length; i++) {
      const ch = text[i]!;
      const next = text[i + 1];
      if (ch === "\n" && i >= 1 && text.slice(0, i).trim()) return i + 1;
      // Sentence end: . ! ? or Devanagari danda, followed by whitespace (we need the
      // following char to know a decimal like "3.5" or "Dr." is not an ending).
      if ((ch === "." || ch === "!" || ch === "?" || ch === "।") && next !== undefined && /\s/.test(next)) {
        if (i + 1 < min) continue;
        if (ch === "." && this.isAbbreviation(text, i)) continue;
        return i + 1;
      }
    }

    if (text.length >= this.maxChars) {
      const window = text.slice(0, this.maxChars);
      const comma = Math.max(window.lastIndexOf(", "), window.lastIndexOf("; "));
      if (comma >= min) return comma + 1;
      const space = window.lastIndexOf(" ");
      if (space >= min) return space;
      return this.maxChars;
    }
    return -1;
  }

  private isAbbreviation(text: string, dotIndex: number): boolean {
    const before = text.slice(0, dotIndex);
    const word = before.split(/\s/).pop()?.toLowerCase().replace(/^[("']/, "") ?? "";
    if (ABBREVIATIONS.has(word)) return true;
    // Single capital letter initials such as "A. Sharma".
    return /^[a-z]$/i.test(word) && word === word.toUpperCase() && word.length === 1;
  }
}

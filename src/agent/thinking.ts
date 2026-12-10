import type { LLMProvider, LLMStreamOptions, ToolCall } from "../sdk/types.js";

const OPEN = /<(thinking|think|reasoning)>/i;
const TAGS = ["<thinking>", "</thinking>", "<think>", "</think>", "<reasoning>", "</reasoning>"];

/**
 * Removes a model's reasoning (`<thinking>…</thinking>`, as Amazon Nova writes before tool calls,
 * or `<think>…</think>`) from streamed text, so it is never spoken or sent. Tags can arrive split
 * across deltas, so text that could be the start of one is held back until it can tell.
 */
export class ThinkingFilter {
  private held = "";
  private inside: string | undefined; // the closing tag being waited for

  push(delta: string): string {
    let text = this.held + delta;
    this.held = "";
    let out = "";
    for (;;) {
      if (this.inside) {
        const end = text.toLowerCase().indexOf(this.inside);
        if (end === -1) {
          // Still thinking: drop it, but keep a tail that may be the start of the closing tag.
          this.held = partialTail(text, [this.inside]);
          return out;
        }
        text = text.slice(end + this.inside.length);
        this.inside = undefined;
        continue;
      }
      const open = OPEN.exec(text);
      if (!open) break;
      out += text.slice(0, open.index);
      this.inside = `</${open[1]!.toLowerCase()}>`;
      text = text.slice(open.index + open[0].length);
    }
    // A stray closing tag (the model started thinking before our first delta) is dropped too.
    text = text.replace(/<\/(thinking|think|reasoning)>/gi, "");
    this.held = partialTail(text, TAGS);
    return out + text.slice(0, text.length - this.held.length);
  }

  /** What was held back at the end; an unfinished thought is dropped. */
  flush(): string {
    const rest = this.inside ? "" : this.held;
    this.held = "";
    this.inside = undefined;
    return rest;
  }
}

/** The longest end of `text` that is the beginning of one of `tags`. */
function partialTail(text: string, tags: string[]): string {
  const lower = text.toLowerCase();
  const longest = Math.max(...tags.map((t) => t.length)) - 1;
  for (let len = Math.min(longest, text.length); len > 0; len--) {
    const tail = lower.slice(-len);
    if (tags.some((t) => t.startsWith(tail))) return text.slice(-len);
  }
  return "";
}

/** The same provider, with reasoning removed from its text. */
export function withoutThinking(llm: LLMProvider): LLMProvider {
  return {
    id: llm.id,
    async *stream(options: LLMStreamOptions): AsyncIterable<string | ToolCall> {
      const filter = new ThinkingFilter();
      for await (const piece of llm.stream(options)) {
        if (typeof piece !== "string") {
          yield piece;
          continue;
        }
        const text = filter.push(piece);
        if (text) yield text;
      }
      const rest = filter.flush();
      if (rest) yield rest;
    },
  };
}

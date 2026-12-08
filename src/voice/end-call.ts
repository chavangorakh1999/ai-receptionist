/** Written by the LLM at the very end of its goodbye when the conversation is over. Never spoken. */
export const END_CALL_MARKER = "[[END_CALL]]";
/** Written by the LLM at the start of a reply that needs live information. Plays a "let me check" line. Never spoken. */
export const CHECK_MARKER = "[[CHECK]]";

/**
 * Removes a control marker from streamed LLM text. The marker can arrive split across
 * deltas ("[[END", "_CALL]]"), so text that could be the start of it is held back until it can tell.
 */
export class MarkerFilter {
  found = false;
  private held = "";

  constructor(private readonly marker: string) {}

  push(delta: string): string {
    let text = this.held + delta;
    this.held = "";
    const at = text.indexOf(this.marker);
    if (at !== -1) {
      this.found = true;
      text = text.slice(0, at) + text.slice(at + this.marker.length);
    }
    // Hold back a tail that might be the beginning of the marker.
    for (let len = Math.min(this.marker.length - 1, text.length); len > 0; len--) {
      if (this.marker.startsWith(text.slice(-len))) {
        this.held = text.slice(-len);
        return text.slice(0, -len);
      }
    }
    return text;
  }

  flush(): string {
    const rest = this.held;
    this.held = "";
    return rest;
  }
}

export class EndCallFilter extends MarkerFilter {
  constructor() {
    super(END_CALL_MARKER);
  }
}

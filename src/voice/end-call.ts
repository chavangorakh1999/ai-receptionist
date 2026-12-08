/** Written by the LLM at the very end of its goodbye when the conversation is over. Never spoken. */
export const END_CALL_MARKER = "[[END_CALL]]";

/**
 * Removes the end-call marker from streamed LLM text. The marker can arrive split across
 * deltas ("[[END", "_CALL]]"), so text that could be the start of it is held back until it can tell.
 */
export class EndCallFilter {
  found = false;
  private held = "";

  push(delta: string): string {
    let text = this.held + delta;
    this.held = "";
    const at = text.indexOf(END_CALL_MARKER);
    if (at !== -1) {
      this.found = true;
      text = text.slice(0, at) + text.slice(at + END_CALL_MARKER.length);
    }
    // Hold back a tail that might be the beginning of the marker.
    for (let len = Math.min(END_CALL_MARKER.length - 1, text.length); len > 0; len--) {
      if (END_CALL_MARKER.startsWith(text.slice(-len))) {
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

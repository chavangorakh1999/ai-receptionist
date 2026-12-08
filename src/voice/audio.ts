import type { PcmChunk } from "../sdk/types.js";

/** Duration in ms of a PCM16 mono chunk. */
export function pcmDurationMs(chunk: PcmChunk, sampleRate: number): number {
  return (chunk.length / 2 / sampleRate) * 1000;
}

/**
 * Re-frames an arbitrary byte stream into even-length PCM16 chunks, carrying an
 * odd trailing byte over to the next chunk.
 */
export async function* evenPcm(source: AsyncIterable<Uint8Array>): AsyncIterable<PcmChunk> {
  let carry: Buffer | null = null;
  for await (const piece of source) {
    let buf = Buffer.from(piece);
    if (carry) {
      buf = Buffer.concat([carry, buf]);
      carry = null;
    }
    if (buf.length % 2 === 1) {
      carry = buf.subarray(buf.length - 1);
      buf = buf.subarray(0, buf.length - 1);
    }
    if (buf.length) yield buf;
  }
}

/** Generates a soft tone, used by the mock TTS so the audio path can be tested without keys. */
export function toneChunk(durationMs: number, sampleRate: number, frequency: number): PcmChunk {
  const samples = Math.round((durationMs / 1000) * sampleRate);
  const buf = Buffer.alloc(samples * 2);
  for (let i = 0; i < samples; i++) {
    const fade = Math.min(1, i / 400, (samples - i) / 400);
    const value = Math.sin((2 * Math.PI * frequency * i) / sampleRate) * 0.15 * fade;
    buf.writeInt16LE(Math.round(value * 32767), i * 2);
  }
  return buf;
}

/** Simple async queue: one producer pushes, one consumer iterates. */
export class AsyncQueue<T> implements AsyncIterable<T> {
  private items: T[] = [];
  private waiters: Array<(r: IteratorResult<T>) => void> = [];
  private closed = false;

  push(item: T): void {
    if (this.closed) return;
    const waiter = this.waiters.shift();
    if (waiter) waiter({ value: item, done: false });
    else this.items.push(item);
  }

  close(): void {
    this.closed = true;
    for (const w of this.waiters.splice(0)) w({ value: undefined as never, done: true });
  }

  [Symbol.asyncIterator](): AsyncIterator<T> {
    return {
      next: () => {
        const item = this.items.shift();
        if (item !== undefined) return Promise.resolve({ value: item, done: false });
        if (this.closed) return Promise.resolve({ value: undefined as never, done: true });
        return new Promise((resolve) => this.waiters.push(resolve));
      },
    };
  }
}

export function isAbortError(err: unknown): boolean {
  return (
    err instanceof Error &&
    (err.name === "AbortError" || (err as { code?: string }).code === "ABORT_ERR")
  );
}

import { afterEach, describe, expect, it, vi } from "vitest";
import { ElevenLabsTTS } from "../src/plugins/tts-elevenlabs.js";

const signal = new AbortController().signal;

function audioResponse(requestId: string, status = 200): Response {
  return new Response(status === 200 ? new Uint8Array(480) : "bad request", {
    status,
    headers: { "request-id": requestId },
  });
}

async function drain(iterable: AsyncIterable<Buffer>): Promise<number> {
  let bytes = 0;
  for await (const chunk of iterable) bytes += chunk.length;
  return bytes;
}

afterEach(() => vi.unstubAllGlobals());

describe("ElevenLabs", () => {
  it("passes earlier sentences' request IDs so a reply sounds continuous", async () => {
    const bodies: Record<string, unknown>[] = [];
    let n = 0;
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      bodies.push(JSON.parse(String(init.body)));
      return audioResponse(`req-${++n}`);
    });
    const tts = new ElevenLabsTTS({ apiKey: "k", voiceId: "v", stability: 0.3 });
    const turnContext: Record<string, unknown> = {};
    for (const sentence of ["One.", "Two.", "Three.", "Four.", "Five."]) {
      expect(await drain(tts.synthesize(sentence, { signal, turnContext }))).toBe(480);
    }
    expect(bodies[0]!.previous_request_ids).toBeUndefined();
    expect(bodies[1]!.previous_request_ids).toEqual(["req-1"]);
    expect(bodies[4]!.previous_request_ids).toEqual(["req-2", "req-3", "req-4"]); // at most 3
    expect(bodies[0]!.voice_settings).toMatchObject({ stability: 0.3, similarity_boost: 0.75 });
  });

  it("falls back to plain requests if the API rejects stitching", async () => {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal("fetch", async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body)) as Record<string, unknown>;
      bodies.push(body);
      return audioResponse("req-x", body.previous_request_ids ? 400 : 200);
    });
    const tts = new ElevenLabsTTS({ apiKey: "k", voiceId: "v" });
    const turnContext: Record<string, unknown> = {};
    await drain(tts.synthesize("One.", { signal, turnContext }));
    expect(await drain(tts.synthesize("Two.", { signal, turnContext }))).toBe(480);
    await drain(tts.synthesize("Three.", { signal, turnContext }));
    expect(bodies.map((b) => Boolean(b.previous_request_ids))).toEqual([false, true, false, false]);
  });
});

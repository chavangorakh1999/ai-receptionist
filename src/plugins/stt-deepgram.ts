import WebSocket from "ws";
import type { STTEvent, STTOpenOptions, STTProvider, STTStream } from "../sdk/types.js";

export interface DeepgramOptions {
  apiKey: string;
  model?: string;
  /** Silence (ms) after speech before Deepgram marks `speech_final`. Lower = snappier, higher = fewer cut-offs. */
  endpointingMs?: number;
  /** Backstop: emit UtteranceEnd after this many ms without new words. Minimum 1000. */
  utteranceEndMs?: number;
}

/**
 * Deepgram live transcription over WebSocket.
 * Docs: https://developers.deepgram.com/docs/live-streaming-audio (verify parameters against current docs).
 */
export class DeepgramSTT implements STTProvider {
  readonly id = "deepgram";
  constructor(private readonly options: DeepgramOptions) {}

  async open({ language, sampleRate, onEvent }: STTOpenOptions): Promise<STTStream> {
    const params = new URLSearchParams({
      model: this.options.model ?? "nova-3",
      language,
      encoding: "linear16",
      sample_rate: String(sampleRate),
      channels: "1",
      interim_results: "true",
      smart_format: "true",
      punctuate: "true",
      vad_events: "true",
      endpointing: String(this.options.endpointingMs ?? 300),
      utterance_end_ms: String(Math.max(1000, this.options.utteranceEndMs ?? 1000)),
    });
    const ws = new WebSocket(`wss://api.deepgram.com/v1/listen?${params}`, {
      headers: { Authorization: `Token ${this.options.apiKey}` },
    });

    await new Promise<void>((resolve, reject) => {
      ws.once("open", () => resolve());
      ws.once("unexpected-response", (_req, res) => {
        reject(new Error(`Deepgram refused the connection: HTTP ${res.statusCode}. Check DEEPGRAM_API_KEY and the model/language.`));
      });
      ws.once("error", reject);
    });

    let closing = false;
    const emit = (e: STTEvent) => onEvent(e);
    const keepAlive = setInterval(() => {
      if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify({ type: "KeepAlive" }));
    }, 8000);

    ws.on("message", (data, isBinary) => {
      if (isBinary) return;
      let msg: DeepgramMessage;
      try {
        msg = JSON.parse(data.toString()) as DeepgramMessage;
      } catch {
        return;
      }
      if (msg.type === "SpeechStarted") emit({ type: "speech_started" });
      else if (msg.type === "UtteranceEnd") emit({ type: "end_of_turn" });
      else if (msg.type === "Results") {
        const text = msg.channel?.alternatives?.[0]?.transcript?.trim() ?? "";
        if (msg.is_final) {
          if (text) emit({ type: "final", text, language: msg.channel?.alternatives?.[0]?.languages?.[0] });
          if (msg.speech_final) emit({ type: "end_of_turn" });
        } else if (text) {
          emit({ type: "interim", text });
        }
      }
    });
    ws.on("error", (err) => emit({ type: "error", error: err }));
    ws.on("close", (code, reason) => {
      clearInterval(keepAlive);
      if (!closing) emit({ type: "error", error: new Error(`Deepgram connection closed (${code} ${reason.toString()})`) });
    });

    return {
      write(chunk) {
        if (ws.readyState === WebSocket.OPEN) ws.send(chunk);
      },
      async close() {
        closing = true;
        clearInterval(keepAlive);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: "CloseStream" }));
          ws.close();
        }
      },
    };
  }
}

interface DeepgramMessage {
  type: string;
  is_final?: boolean;
  speech_final?: boolean;
  channel?: { alternatives?: Array<{ transcript?: string; languages?: string[] }> };
}

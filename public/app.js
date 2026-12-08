// Browser side of the test call: mic -> WebSocket -> server, server audio -> speakers.
const $ = (id) => document.getElementById(id);
const callButton = $("call");
const textInput = $("text");
const sendButton = $("send");
const log = $("log");

let call = null;

callButton.addEventListener("click", () => (call ? call.end("You ended the call.") : startCall()));
$("text-form").addEventListener("submit", (event) => {
  event.preventDefault();
  const text = textInput.value.trim();
  if (!text || !call) return;
  call.sendJson({ type: "text", text });
  textInput.value = "";
});

async function startCall() {
  callButton.disabled = true;
  log.replaceChildren();
  $("metrics").replaceChildren();
  try {
    call = await Call.start();
    callButton.textContent = "End call";
    callButton.className = "danger";
    textInput.disabled = sendButton.disabled = false;
    textInput.focus();
  } catch (err) {
    addLine("error", `Could not start: ${err.message}`);
    call = null;
  } finally {
    callButton.disabled = false;
  }
}

function onCallEnded() {
  hideThinking();
  call = null;
  callButton.textContent = "Start call";
  callButton.className = "primary";
  textInput.disabled = sendButton.disabled = true;
  setState("idle");
  $("level").style.width = "0";
}

class Call {
  static async start() {
    const stream = await navigator.mediaDevices.getUserMedia({
      audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true, channelCount: 1 },
    });
    const ctx = new AudioContext({ latencyHint: "interactive" });
    await ctx.audioWorklet.addModule("/mic-worklet.js");
    const protocol = location.protocol === "https:" ? "wss" : "ws";
    const ws = new WebSocket(`${protocol}://${location.host}/voice`);
    ws.binaryType = "arraybuffer";
    await new Promise((resolve, reject) => {
      ws.onopen = resolve;
      ws.onerror = () => reject(new Error("could not connect to the server"));
    });
    return new Call(stream, ctx, ws);
  }

  constructor(stream, ctx, ws) {
    this.stream = stream;
    this.ctx = ctx;
    this.ws = ws;
    this.outputRate = 24000;
    this.sources = new Set();
    this.nextTime = 0;
    this.playTurn = null; // { id, startTime }
    this.discarding = false;
    this.userTurnEndedAt = null;
    this.heardAfter = new Map();
    this.agentBubbles = new Map();
    this.interimBubble = null;
    this.ended = false;

    ws.onmessage = (event) => (typeof event.data === "string" ? this.onJson(JSON.parse(event.data)) : this.onAudio(event.data));
    ws.onclose = () => this.end("Call ended.");

    const source = ctx.createMediaStreamSource(stream);
    this.mic = new AudioWorkletNode(ctx, "mic-processor", { processorOptions: { targetRate: 16000 } });
    this.mic.port.onmessage = (event) => {
      if (ws.readyState === WebSocket.OPEN) ws.send(event.data);
      this.showLevel(new Int16Array(event.data));
    };
    source.connect(this.mic);
  }

  sendJson(message) {
    if (this.ws.readyState === WebSocket.OPEN) this.ws.send(JSON.stringify(message));
  }

  onJson(msg) {
    switch (msg.type) {
      case "ready":
        this.outputRate = msg.outputSampleRate;
        $("title").textContent = `${msg.business} — test call`;
        $("providers").textContent = `${msg.providers.stt} · ${msg.providers.llm} · ${msg.providers.tts}`;
        break;
      case "state":
        setState(msg.state);
        if (msg.state === "thinking") showThinking(this.callerLanguage);
        else if (msg.state !== "speaking") hideThinking(); // keep the dots through a "hmm…"
        break;
      case "user_interim":
        if (!this.interimBubble) this.interimBubble = addLine("user interim", "");
        this.interimBubble.textContent = msg.text;
        break;
      case "user_final":
        this.userTurnEndedAt = performance.now();
        this.pendingTurn = msg.turnId;
        this.callerLanguage = msg.language;
        if (this.interimBubble) this.interimBubble.remove();
        this.interimBubble = null;
        addLine("user", msg.text);
        break;
      case "assistant_sentence": {
        hideThinking();
        let bubble = this.agentBubbles.get(msg.turnId);
        if (!bubble) {
          bubble = addLine("agent", "");
          this.agentBubbles.set(msg.turnId, bubble);
        }
        bubble.textContent = `${bubble.textContent} ${msg.text}`.trim();
        scrollLog();
        break;
      }
      case "assistant_interrupted": {
        const bubble = this.agentBubbles.get(msg.turnId);
        if (bubble) {
          const full = bubble.textContent;
          const spoken = msg.spokenText;
          const rest = full.startsWith(spoken) ? full.slice(spoken.length) : "";
          bubble.replaceChildren(document.createTextNode(spoken ? `${spoken} ` : ""));
          if (rest.trim()) {
            const cut = document.createElement("span");
            cut.className = "cut";
            cut.textContent = rest.trim();
            bubble.append(cut);
          }
        }
        break;
      }
      case "audio_start":
        this.discarding = false;
        this.playTurn = { id: msg.turnId, startTime: null };
        break;
      case "clear":
        this.clearPlayback(msg.turnId);
        break;
      case "metrics":
        addMetrics(msg.metrics, this.heardAfter.get(msg.metrics.turnId));
        break;
      case "hangup":
        this.end(
          {
            "conversation finished": "The receptionist ended the call.",
            "time limit": "The call reached its time limit.",
            silence: "The receptionist hung up after no response.",
          }[msg.reason] ?? "The receptionist ended the call.",
        );
        break;
      case "error":
        addLine("error", msg.message);
        break;
    }
  }

  onAudio(arrayBuffer) {
    if (this.discarding || !this.playTurn) return;
    const pcm = new Int16Array(arrayBuffer);
    const buffer = this.ctx.createBuffer(1, pcm.length, this.outputRate);
    const channel = buffer.getChannelData(0);
    for (let i = 0; i < pcm.length; i++) channel[i] = pcm[i] / 0x8000;

    const node = this.ctx.createBufferSource();
    node.buffer = buffer;
    node.connect(this.ctx.destination);
    const startAt = Math.max(this.nextTime, this.ctx.currentTime + 0.03);
    if (this.playTurn.startTime === null) {
      this.playTurn.startTime = startAt;
      if (this.userTurnEndedAt !== null && this.pendingTurn === this.playTurn.id) {
        const heard = performance.now() - this.userTurnEndedAt + (startAt - this.ctx.currentTime) * 1000;
        this.heardAfter.set(this.playTurn.id, Math.round(heard));
        updateHeard(this.playTurn.id, Math.round(heard));
      }
    }
    node.start(startAt);
    this.nextTime = startAt + buffer.duration;
    this.sources.add(node);
    node.onended = () => {
      this.sources.delete(node);
      if (this.sources.size === 0 && !this.discarding) this.sendJson({ type: "playback_idle" });
    };
  }

  clearPlayback(turnId) {
    this.discarding = true;
    let playedMs = 0;
    if (this.playTurn && this.playTurn.id === turnId && this.playTurn.startTime !== null) {
      const scheduledEnd = this.nextTime;
      const now = Math.min(this.ctx.currentTime, scheduledEnd);
      playedMs = Math.max(0, (now - this.playTurn.startTime) * 1000);
    }
    for (const node of this.sources) {
      node.onended = null;
      try {
        node.stop();
      } catch {}
    }
    this.sources.clear();
    this.nextTime = 0;
    this.sendJson({ type: "cleared", turnId, playedMs: Math.round(playedMs) });
  }

  showLevel(frame) {
    let peak = 0;
    for (let i = 0; i < frame.length; i += 8) peak = Math.max(peak, Math.abs(frame[i]));
    $("level").style.width = `${Math.min(100, (peak / 12000) * 100)}%`;
  }

  end(reason) {
    if (this.ended) return;
    this.ended = true;
    this.sendJson({ type: "hangup" });
    try {
      this.ws.close();
    } catch {}
    this.stream.getTracks().forEach((t) => t.stop());
    this.ctx.close();
    addLine("system", reason);
    onCallEnded();
  }
}

// ------------------------------------------------------------------ thinking indicator

const THINKING_WORDS = {
  en: ["Thinking", "Analysing", "Checking the details", "Working it out"],
  hi: ["सोच रही हूँ", "देख रही हूँ", "जानकारी चेक कर रही हूँ"],
};
let thinking = null;

/** An agent bubble with bouncing dots and a changing "thinking…" word, shown until the reply arrives. */
function showThinking(language) {
  if (thinking) return;
  const words = THINKING_WORDS[language] ?? THINKING_WORDS.en;
  const el = addLine("agent thinking", "");
  const label = document.createElement("span");
  label.className = "thinking-label";
  const dots = document.createElement("span");
  dots.className = "dots";
  dots.setAttribute("aria-hidden", "true");
  dots.append(...[0, 1, 2].map(() => document.createElement("i")));
  el.append(label, dots);
  el.setAttribute("aria-live", "polite");
  let i = 0;
  label.textContent = words[0];
  const timer = setInterval(() => {
    i = (i + 1) % words.length;
    label.classList.remove("swap");
    void label.offsetWidth; // restart the fade
    label.classList.add("swap");
    label.textContent = words[i];
  }, 1400);
  thinking = { el, timer };
}

function hideThinking() {
  if (!thinking) return;
  clearInterval(thinking.timer);
  thinking.el.remove();
  thinking = null;
}

function setState(state) {
  $("state").dataset.state = state;
  $("state-text").textContent = state;
}

function addLine(kind, text) {
  const el = document.createElement("div");
  el.className = `msg ${kind}`;
  el.textContent = text;
  log.append(el);
  scrollLog();
  return el;
}

function scrollLog() {
  log.scrollTop = log.scrollHeight;
}

function addMetrics(m, heard) {
  const row = document.createElement("tr");
  row.id = `metrics-${m.turnId}`;
  const cells = [
    m.turnId,
    m.kind + (m.fillerMs !== undefined ? ` (hmm at ${m.fillerMs})` : "") + (m.interrupted ? " (cut)" : ""),
    m.llmFirstTokenMs ?? "—",
    m.firstChunkMs ?? "—",
    m.ttsFirstAudioMs ?? "—",
    m.firstAudioMs ?? "—",
    heard ?? "—",
    m.audioMs,
  ];
  for (const value of cells) {
    const td = document.createElement("td");
    td.textContent = value;
    row.append(td);
  }
  $("metrics").prepend(row);
}

function updateHeard(turnId, ms) {
  const row = document.getElementById(`metrics-${turnId}`);
  if (row && row.children[6]) row.children[6].textContent = ms;
}

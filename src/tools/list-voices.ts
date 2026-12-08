import "dotenv/config";

/** Lists the voices in your ElevenLabs account so you can pick ELEVENLABS_VOICE_ID. */
const key = process.env.ELEVENLABS_API_KEY;
if (!key) {
  console.error("Set ELEVENLABS_API_KEY in .env first.");
  process.exit(1);
}

const res = await fetch("https://api.elevenlabs.io/v1/voices", { headers: { "xi-api-key": key } });
if (!res.ok) {
  console.error(`ElevenLabs returned HTTP ${res.status}: ${(await res.text()).slice(0, 200)}`);
  process.exit(1);
}
const { voices } = (await res.json()) as {
  voices: Array<{ voice_id: string; name: string; labels?: Record<string, string> }>;
};

console.log(`\n${voices.length} voices. Copy an id into ELEVENLABS_VOICE_ID:\n`);
for (const v of voices) {
  const labels = Object.values(v.labels ?? {}).filter(Boolean).join(", ");
  console.log(`  ${v.voice_id}  ${v.name}${labels ? `  (${labels})` : ""}`);
}
console.log();

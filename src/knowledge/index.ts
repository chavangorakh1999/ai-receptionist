import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { extname, join, relative } from "node:path";

export interface Chunk {
  id: number;
  /** File it came from, relative to the knowledge folder. */
  source: string;
  /** Heading path inside the file, if any. */
  title?: string;
  text: string;
}

const TEXT_TYPES = new Set([".md", ".markdown", ".txt"]);
const MAX_CHUNK = 700;

/** Splits markdown or plain text into chunks of a few paragraphs, each carrying its heading. */
export function chunkText(source: string, content: string): Omit<Chunk, "id">[] {
  const chunks: Omit<Chunk, "id">[] = [];
  const headings: string[] = [];
  let buffer: string[] = [];
  const flush = () => {
    const text = buffer.join("\n").trim();
    buffer = [];
    if (text) chunks.push({ source, title: headings.filter(Boolean).join(" › ") || undefined, text });
  };
  for (const line of content.replace(/\r\n/g, "\n").split("\n")) {
    const heading = /^(#{1,6})\s+(.*)$/.exec(line);
    if (heading) {
      flush();
      const level = heading[1]!.length;
      headings.length = level - 1;
      headings[level - 1] = heading[2]!.trim();
      continue;
    }
    const size = buffer.join("\n").length;
    if (size + line.length > MAX_CHUNK && line.trim() === "") flush();
    else if (size + line.length > MAX_CHUNK * 1.5) flush();
    buffer.push(line);
  }
  flush();
  return chunks;
}

/** A CSV (e.g. a price list) becomes "column: value" lines, ten rows per chunk. */
export function chunkCsv(source: string, content: string): Omit<Chunk, "id">[] {
  const rows = parseCsv(content).filter((r) => r.some((c) => c.trim()));
  const [header, ...data] = rows;
  if (!header) return [];
  const lines = data.map((row) => header.map((h, i) => `${h.trim()}: ${(row[i] ?? "").trim()}`).filter((p) => !p.endsWith(": ")).join("; "));
  const chunks: Omit<Chunk, "id">[] = [];
  for (let i = 0; i < lines.length; i += 10) chunks.push({ source, text: lines.slice(i, i + 10).join("\n") });
  return chunks;
}

function parseCsv(content: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = "";
  let quoted = false;
  for (let i = 0; i < content.length; i++) {
    const ch = content[i]!;
    if (quoted) {
      if (ch === '"' && content[i + 1] === '"') {
        cell += '"';
        i++;
      } else if (ch === '"') quoted = false;
      else cell += ch;
    } else if (ch === '"') quoted = true;
    else if (ch === ",") {
      row.push(cell);
      cell = "";
    } else if (ch === "\n" || ch === "\r") {
      if (ch === "\r" && content[i + 1] === "\n") i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = "";
    } else cell += ch;
  }
  if (cell || row.length) rows.push([...row, cell]);
  return rows;
}

const STOPWORDS = new Set(
  "a an the is are was were be been do does did of to in on at for from by with and or but if then than so as it its this that these those i you he she we they me my your our their what which who whom how when where why can could will would should may might shall please tell about any some there here have has had not no yes".split(" "),
);

export function tokenize(text: string): string[] {
  return (text.toLowerCase().match(/[\p{L}\p{M}\p{N}]+/gu) ?? []).filter((t) => t.length > 1 && !STOPWORDS.has(t)).map(stem);
}

/** Very light English stemming so "cleanings" finds "cleaning" and "prices" finds "price". */
function stem(t: string): string {
  if (/^[a-z]+$/.test(t) && t.length > 3) {
    if (t.endsWith("ies")) return `${t.slice(0, -3)}y`;
    if (t.endsWith("es") && /(ch|sh|x|ss)es$/.test(t)) return t.slice(0, -2);
    if (t.endsWith("s") && !t.endsWith("ss")) return t.slice(0, -1);
  }
  return t;
}

/**
 * The business's documents. Small sets go into the prompt whole (most accurate, nothing to miss);
 * larger ones are searched per turn with BM25 and through the search_knowledge tool.
 */
export class KnowledgeBase {
  readonly chunks: Chunk[];
  private readonly docTokens: string[][];
  private readonly df = new Map<string, number>();
  private readonly avgLen: number;

  constructor(chunks: Omit<Chunk, "id">[]) {
    this.chunks = chunks.map((c, id) => ({ ...c, id }));
    this.docTokens = this.chunks.map((c) => tokenize(`${c.title ?? ""} ${c.text}`));
    for (const tokens of this.docTokens) for (const t of new Set(tokens)) this.df.set(t, (this.df.get(t) ?? 0) + 1);
    this.avgLen = this.docTokens.reduce((n, t) => n + t.length, 0) / Math.max(1, this.docTokens.length);
  }

  get size(): number {
    return this.chunks.reduce((n, c) => n + c.text.length, 0);
  }

  get sources(): string[] {
    return [...new Set(this.chunks.map((c) => c.source))];
  }

  search(query: string, limit = 4): Chunk[] {
    const terms = [...new Set(tokenize(query))];
    if (!terms.length) return [];
    const n = this.chunks.length;
    const scored = this.docTokens.map((tokens, i) => {
      let score = 0;
      for (const term of terms) {
        const tf = tokens.filter((t) => t === term).length;
        if (!tf) continue;
        const df = this.df.get(term) ?? 0;
        const idf = Math.log(1 + (n - df + 0.5) / (df + 0.5));
        score += (idf * tf * 2.2) / (tf + 1.2 * (0.25 + 0.75 * (tokens.length / this.avgLen)));
      }
      return { i, score };
    });
    return scored
      .filter((s) => s.score > 0)
      .sort((a, b) => b.score - a.score)
      .slice(0, limit)
      .map((s) => this.chunks[s.i]!);
  }

  /** Chunks as text for the model, each labelled with its source. */
  static format(chunks: Chunk[]): string {
    return chunks.map((c) => `[${c.source}${c.title ? ` › ${c.title}` : ""}]\n${c.text}`).join("\n\n");
  }
}

/** Reads every .md, .txt and .csv file under `dir`. A missing folder means no knowledge. */
export function loadKnowledge(dir: string): KnowledgeBase | undefined {
  if (!existsSync(dir)) return undefined;
  const chunks: Omit<Chunk, "id">[] = [];
  const walk = (path: string) => {
    for (const name of readdirSync(path).sort()) {
      if (name.startsWith(".")) continue;
      const full = join(path, name);
      if (statSync(full).isDirectory()) {
        walk(full);
        continue;
      }
      const ext = extname(name).toLowerCase();
      const source = relative(dir, full);
      const content = () => readFileSync(full, "utf8");
      if (TEXT_TYPES.has(ext)) chunks.push(...chunkText(source, content()));
      else if (ext === ".csv") chunks.push(...chunkCsv(source, content()));
    }
  };
  walk(dir);
  return chunks.length ? new KnowledgeBase(chunks) : undefined;
}

import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import type { ChatSummary } from "../../../protocol/index.ts";
import { redact } from "./redact.ts";
import { withoutIdeContext } from "./render.ts";
import { head } from "./text.ts";
import { chatFolders, type Entry, entryText, promptText, transcriptLastActivity } from "./transcript.ts";

/** The past chats of a folder, read (redacted, read-only) from Claude Code's transcripts, for `/resume` on the phone. */

export const CHAT_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const TITLE_CHARS = 200;

interface Facts {
  title: string | null;
  firstMessage: string | null;
  messages: number;
}

const cache = new Map<string, { size: number; mtimeMs: number; facts: Facts }>();

const oneLine = (text: string) =>
  head(redact(withoutIdeContext(text)).replace(/\s+/g, " ").trim(), TITLE_CHARS);

function parse(line: string): (Entry & { customTitle?: unknown; aiTitle?: unknown }) | null {
  try {
    const entry = JSON.parse(line);
    return entry && typeof entry === "object" ? entry : null;
  } catch {
    return null;
  }
}

/** A name from Claude Code (`/rename` wins over the generated one), the first message, and how many messages the chat holds. */
function factsOf(path: string): Facts {
  const st = statSync(path);
  const hit = cache.get(path);
  if (hit && hit.size === st.size && hit.mtimeMs === st.mtimeMs) return hit.facts;
  let custom: string | null = null;
  let generated: string | null = null;
  let firstMessage: string | null = null;
  let messages = 0;
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line) continue;
    const named = line.includes('"customTitle"') || line.includes('"aiTitle"');
    const counted = line.includes('"type":"user"') || line.includes('"type":"assistant"');
    if (!named && !counted) continue;
    const entry = parse(line);
    if (!entry) continue;
    if (typeof entry.customTitle === "string" && entry.customTitle.trim()) custom = entry.customTitle;
    if (typeof entry.aiTitle === "string" && entry.aiTitle.trim()) generated = entry.aiTitle;
    if (entry.isSidechain) continue;
    if (entry.type === "user") {
      const text = promptText(entry);
      if (text === null) continue;
      messages++;
      if (!firstMessage) firstMessage = oneLine(text) || null;
    } else if (entry.type === "assistant" && !entry.isMeta && entryText(entry)?.trim()) messages++;
  }
  const facts = {
    title: (custom ?? generated) ? oneLine((custom ?? generated) as string) : null,
    firstMessage: firstMessage || null,
    messages,
  };
  cache.set(path, { size: st.size, mtimeMs: st.mtimeMs, facts });
  return facts;
}

/** The chat files in the folders of `cwd`, newest activity first. */
function chatFiles(cwd: string): { id: string; path: string; at: number }[] {
  const seen = new Set<string>();
  const files: { id: string; path: string; at: number }[] = [];
  for (const dir of chatFolders(cwd)) {
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch {
      continue;
    }
    for (const name of names) {
      const id = name.slice(0, -".jsonl".length);
      if (!name.endsWith(".jsonl") || !CHAT_ID.test(id) || seen.has(id)) continue;
      const path = join(dir, name);
      try {
        const st = statSync(path);
        if (!st.isFile()) continue;
        seen.add(id);
        files.push({ id, path, at: transcriptLastActivity(path) ?? st.mtimeMs });
      } catch {
        // Gone while listing.
      }
    }
  }
  return files.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
}

/** The file of one chat of `cwd`'s folder, or null: only a real chat file under ~/.claude/projects, never a path from the phone. */
export function chatFile(cwd: string, chatId: string): string | null {
  if (!CHAT_ID.test(chatId)) return null;
  for (const dir of chatFolders(cwd)) {
    try {
      const real = realpathSync(join(dir, `${chatId}.jsonl`));
      if (real.startsWith(`${realpathSync(dir)}/`) && statSync(real).isFile()) return real;
    } catch {
      // Not in this folder.
    }
  }
  return null;
}

/**
 * The chats of `cwd`, newest first, without ones that hold no message. `query` keeps those whose title or first
 * message contains it (any case). A transcript that can't be read is left out.
 */
export function listChats(
  cwd: string,
  opts: { query?: string; offset: number; limit: number; isOpen: (id: string) => boolean },
): { chats: ChatSummary[]; more: boolean } {
  const q = opts.query?.trim().toLowerCase() ?? "";
  const out: ChatSummary[] = [];
  let skipped = 0;
  let more = false;
  for (const file of chatFiles(cwd)) {
    let facts: Facts;
    try {
      facts = factsOf(file.path);
    } catch {
      continue;
    }
    if (facts.messages === 0) continue;
    const title = facts.title ?? facts.firstMessage ?? "";
    if (q && !`${title}\n${facts.firstMessage ?? ""}`.toLowerCase().includes(q)) continue;
    if (skipped < opts.offset) {
      skipped++;
      continue;
    }
    if (out.length === opts.limit) {
      more = true;
      break;
    }
    out.push({
      id: file.id,
      title,
      updatedAt: file.at,
      messages: facts.messages,
      ...(opts.isOpen(file.id) ? { open: true } : {}),
    });
  }
  return { chats: out, more };
}

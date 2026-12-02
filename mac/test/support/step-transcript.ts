import { appendFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/** A transcript file that grows with each tool hook a test sends, as Claude Code writes it. */
export class StepTranscript {
  private readonly dir = mkdtempSync(join(tmpdir(), "relay-step-transcript-"));
  readonly path: string;

  /** `inProjects`: under a `projects` folder like Claude Code's, which the helper requires to follow a transcript again after a restart. */
  constructor(inProjects = false) {
    const folder = inProjects ? join(this.dir, "projects", "p") : this.dir;
    mkdirSync(folder, { recursive: true });
    this.path = join(folder, "t.jsonl");
    writeFileSync(this.path, "");
  }

  remove(): void {
    rmSync(this.dir, { recursive: true, force: true });
  }

  prompt(text: string): void {
    this.write({ type: "user", timestamp: new Date().toISOString(), message: { content: text } });
  }

  /** The transcript line a tool hook stands for: PreToolUse is the call, the others its result. */
  hook(
    event: string,
    id: string | undefined,
    name: string,
    input: Record<string, unknown>,
    sidechain = false,
  ): void {
    const timestamp = new Date().toISOString();
    const side = sidechain ? { isSidechain: true } : {};
    if (event === "PreToolUse") {
      const block = { type: "tool_use", ...(id ? { id } : {}), name, input };
      this.write({ type: "assistant", timestamp, message: { content: [block] }, ...side });
    } else if (id) {
      const failed = event !== "PostToolUse";
      const block = { type: "tool_result", tool_use_id: id, is_error: failed, content: "" };
      this.write({ type: "user", timestamp, message: { content: [block] }, ...side });
    }
  }

  write(line: object): void {
    appendFileSync(this.path, `${JSON.stringify(line)}\n`);
  }
}

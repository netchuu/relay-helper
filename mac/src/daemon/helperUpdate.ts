import type { EventBody } from "../../../protocol/index.ts";
import { errMessage, log } from "../log.ts";
import { FORMULA, UpdateLock } from "./brewUpdate.ts";

/**
 * The phone's "Update": runs `brew upgrade` now, tells every phone how it goes as `helper.update` events, and lets
 * selfUpdate.ts install and restart. When Homebrew fails, a Claude Code chat on the computer takes over.
 */

export class UpdateRefused extends Error {
  constructor(
    readonly code: "unavailable" | "conflict",
    message: string,
  ) {
    super(message);
  }
}

export interface HelperUpdateDeps {
  /** Homebrew's `brew`, when this helper was installed by it; otherwise null. */
  brew(): string | null;
  /** False when nothing would start the new version after the daemon exits (no launchd or systemd). */
  restartsOnExit: boolean;
  run(cmd: string[]): Promise<{ code: number; out: string }>;
  /** True while a prompt waits for an answer. */
  busy(): boolean;
  /** True while a session is working. */
  working(): boolean;
  /** The newest release the daily look found, if any. */
  latest(): string | undefined;
  /** Shared with the daily BrewUpdater so only one `brew upgrade` runs. */
  lock?: UpdateLock;
  emit(body: EventBody): void;
  /** Starts a Claude Code chat with this first message and returns its session id; throws when it can't. */
  startChat(text: string): Promise<string>;
  /** Installs what Homebrew put in place and restarts the daemon (SelfUpdater.check). */
  install(): Promise<"none" | "busy" | "updated" | "failed">;
}

const WHY = {
  notHomebrew: "This Relay wasn't installed with Homebrew, so it can't update itself.",
  noRestart: "Nothing would start Relay again after an update on this computer, so it can't update itself.",
  busy: "Relay can't update while Claude is waiting for you or working. Try again when it's done.",
  running: "An update is already running.",
} as const;

const FAILED = "Homebrew couldn't update Relay.";
const FAILED_FIXING = `${FAILED} Claude is looking into it on your computer.`;

export function fixPrompt(out: string): string {
  const tail = out.trim().slice(-1500);
  return [
    `Updating Relay's helper with \`brew upgrade ${FORMULA}\` failed.`,
    "Run it again, find out why it fails, and fix it. Then check that `relay --version` shows the new version.",
    tail ? `This is the end of what Homebrew printed:\n${tail}` : "",
  ]
    .filter(Boolean)
    .join("\n\n");
}

export class HelperUpdate {
  private readonly lock: UpdateLock;

  constructor(private readonly deps: HelperUpdateDeps) {
    this.lock = deps.lock ?? new UpdateLock();
  }

  /** Whether `helper.update` works here at all; sent to phones as HostInfo.canUpdate. */
  available(): boolean {
    return this.deps.restartsOnExit && this.deps.brew() !== null;
  }

  /** Checks the update can start now and starts it in the background; throws UpdateRefused when it can't. */
  request(): { state: "started" } {
    const brew = this.deps.brew();
    if (!brew) throw new UpdateRefused("unavailable", WHY.notHomebrew);
    if (!this.deps.restartsOnExit) throw new UpdateRefused("unavailable", WHY.noRestart);
    if (this.deps.busy() || this.deps.working()) throw new UpdateRefused("conflict", WHY.busy);
    if (!this.lock.take()) throw new UpdateRefused("conflict", WHY.running);
    void this.run(brew)
      .catch((err) => {
        log.warn("helper.update", { err: errMessage(err) });
        this.deps.emit({ type: "helper.update", state: "failed", message: FAILED });
      })
      .finally(() => {
        this.lock.release();
      });
    return { state: "started" };
  }

  private async run(brew: string): Promise<void> {
    const version = this.deps.latest();
    const v = version ? { version } : {};
    this.deps.emit({ type: "helper.update", state: "started", ...v });
    const upgrade = await this.deps.run([brew, "upgrade", FORMULA]);
    if (upgrade.code !== 0) {
      log.warn("brew upgrade failed (phone)", { out: upgrade.out.slice(-300) });
      return await this.fail(upgrade.out, v);
    }
    // `done` first: the restart that follows drops the phone's link.
    this.deps.emit({ type: "helper.update", state: "done", ...v });
    const installed = await this.deps.install();
    if (installed === "failed") await this.fail("The new version's install step failed.", v);
  }

  private async fail(out: string, v: { version?: string }): Promise<void> {
    let sessionId: string | undefined;
    try {
      sessionId = await this.deps.startChat(fixPrompt(out));
    } catch (err) {
      log.warn("helper.update: the fixing chat didn't start", { err: errMessage(err) });
    }
    this.deps.emit({
      type: "helper.update",
      state: "failed",
      ...v,
      message: sessionId ? FAILED_FIXING : FAILED,
      ...(sessionId ? { sessionId } : {}),
    });
  }
}

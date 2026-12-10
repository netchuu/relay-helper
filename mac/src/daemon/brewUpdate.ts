import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { errMessage, log } from "../log.ts";

/**
 * Once a day, asks Homebrew whether `netchuu/tap/relay` has a newer release and upgrades it. The new
 * binary then lands where selfUpdate.ts looks, which installs it and restarts the daemon.
 */

export const FORMULA = "netchuu/tap/relay";
export const DAY_MS = 24 * 60 * 60_000;
export const POLL_MS = 10 * 60_000;

export type UpdateOutcome = "newer" | "latest" | "busy" | "failed" | "off" | "not-homebrew";

export interface UpdateCheck {
  at: number;
  outcome: UpdateOutcome;
}

export interface BrewUpdateDeps {
  /** Whether the person left automatic updates on (`relay config auto-update`). */
  enabled(): boolean;
  /** Homebrew's `brew`, when this helper was installed by it; otherwise null. */
  brew(): string | null;
  run(cmd: string[]): Promise<{ code: number; out: string }>;
  /** True while a prompt waits for an answer. */
  busy(): boolean;
  /** True while a session is working. */
  working(): boolean;
  last(): UpdateCheck | null;
  save(check: UpdateCheck): void;
  now?(): number;
}

/** The `brew` next to a Homebrew-installed `relay` (macOS and Linuxbrew), or null for any other install. */
export function findBrew(candidates: string[]): string | null {
  for (const candidate of candidates) {
    if (!existsSync(candidate)) continue;
    const real = realpathSync(candidate);
    if (!real.includes("/Cellar/")) continue;
    const brew = join(dirname(candidate), "brew");
    if (existsSync(brew)) return brew;
  }
  return null;
}

export function readCheck(path: string): UpdateCheck | null {
  try {
    const v = JSON.parse(readFileSync(path, "utf8"));
    return typeof v.at === "number" && typeof v.outcome === "string" ? v : null;
  } catch {
    return null;
  }
}

export function writeCheck(path: string, check: UpdateCheck): void {
  writeFileSync(path, `${JSON.stringify(check)}\n`, { mode: 0o600 });
}

export class BrewUpdater {
  private timer: ReturnType<typeof setInterval> | null = null;
  private running = false;

  constructor(private readonly deps: BrewUpdateDeps) {}

  start(everyMs = POLL_MS): void {
    const tick = () => void this.check().catch((err) => log.warn("brew update", { err: errMessage(err) }));
    tick();
    this.timer = setInterval(tick, everyMs);
  }

  stop(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Does nothing until a day has passed since the last look. Returns what happened, or null when not due. */
  async check(): Promise<UpdateOutcome | null> {
    if (this.running) return null;
    const now = (this.deps.now ?? Date.now)();
    const last = this.deps.last();
    // A busy day is retried on the next poll: only a finished look counts as a day's check.
    if (last && last.outcome !== "busy" && now - last.at < DAY_MS) return null;
    const outcome = await this.look();
    if (outcome !== "off") this.deps.save({ at: now, outcome });
    return outcome;
  }

  private async look(): Promise<UpdateOutcome> {
    if (!this.deps.enabled()) return "off";
    const brew = this.deps.brew();
    if (!brew) return "not-homebrew";
    this.running = true;
    try {
      // `brew outdated` refreshes Homebrew's own metadata first, so a release made today shows up.
      const outdated = await this.deps.run([brew, "outdated", "--formula", "--quiet", FORMULA]);
      if (outdated.code !== 0) {
        log.warn("brew outdated failed", { out: outdated.out.slice(-300) });
        return "failed";
      }
      if (!outdated.out.trim()) return "latest";
      if (this.deps.busy() || this.deps.working()) return "busy";
      log.info("a newer helper is out; upgrading through Homebrew");
      const upgrade = await this.deps.run([brew, "upgrade", FORMULA]);
      if (upgrade.code !== 0) {
        log.warn("brew upgrade failed", { out: upgrade.out.slice(-300) });
        return "failed";
      }
      return "newer";
    } finally {
      this.running = false;
    }
  }
}

const OUTCOME_WORDS: Record<UpdateOutcome, string> = {
  newer: "upgraded to a newer release",
  latest: "already the latest",
  busy: "a prompt or session was busy, will retry",
  failed: "Homebrew failed, will try again tomorrow",
  off: "off",
  "not-homebrew": "not installed with Homebrew",
};

/** One line for `relay doctor`: whether automatic updates are on and when they last looked. */
export function describeUpdates(
  enabled: boolean,
  homebrew: boolean,
  last: UpdateCheck | null,
  now = Date.now(),
): { level: "ok" | "warn"; text: string } {
  if (!enabled) return { level: "ok", text: "updates: off (`relay config auto-update on` turns them on)" };
  if (!homebrew)
    return {
      level: "ok",
      text: "updates: on, but only for Homebrew installs; this one isn't, so it skips them",
    };
  if (!last) return { level: "ok", text: "updates: on, daily through Homebrew; not checked yet" };
  const hours = Math.floor((now - last.at) / 3_600_000);
  const ago =
    hours < 1
      ? "less than an hour ago"
      : hours < 48
        ? `${hours} h ago`
        : `${Math.floor(hours / 24)} days ago`;
  const text = `updates: on, last checked ${ago}: ${OUTCOME_WORDS[last.outcome]}`;
  return { level: last.outcome === "failed" ? "warn" : "ok", text };
}

/** `relay config [auto-update [on|off]]`: returns the lines to print and the new setting, when it changed. */
export function configCommand(
  args: string[],
  current: boolean,
): { lines: string[]; autoUpdate?: boolean; error?: string } {
  const [key, value] = args;
  const state = (on: boolean) => `auto-update: ${on ? "on" : "off"}`;
  if (!key) return { lines: [state(current)] };
  if (key !== "auto-update")
    return { lines: [], error: `unknown setting "${key}"; try: relay config auto-update on|off` };
  if (!value) return { lines: [state(current)] };
  if (value !== "on" && value !== "off") return { lines: [], error: "use: relay config auto-update on|off" };
  return { lines: [state(value === "on")], autoUpdate: value === "on" };
}

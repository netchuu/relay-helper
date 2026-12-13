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

export type UpdateOutcome = "newer" | "latest" | "busy" | "failed" | "untrusted" | "off" | "not-homebrew";

export interface UpdateCheck {
  at: number;
  outcome: UpdateOutcome;
  /** The newest release Homebrew knew of at that look; absent when the look didn't get that far. */
  latest?: string;
}

export interface BrewUpdateDeps {
  /** Whether the person left automatic updates on (`relay config auto-update`). */
  enabled(): boolean;
  /** Homebrew's `brew`, when this helper was installed by it; otherwise null. */
  brew(): string | null;
  run(cmd: string[]): Promise<{ code: number; out: string; err?: string }>;
  /** True while a prompt waits for an answer. */
  busy(): boolean;
  /** True while a session is working. */
  working(): boolean;
  last(): UpdateCheck | null;
  save(check: UpdateCheck): void;
  /** Shared with HelperUpdate so only one `brew upgrade` runs. */
  lock?: UpdateLock;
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

/** The release `brew outdated --json=v2` names for the formula, null when it is current; throws on anything else. */
export function parseOutdated(out: string): string | null {
  const v = JSON.parse(out) as { formulae?: { current_version?: unknown }[] };
  const version = v.formulae?.[0]?.current_version;
  if (typeof version === "string" && version) return version;
  if (v.formulae?.length) throw new Error("no version in brew's answer");
  return null;
}

/** Homebrew 7 refuses a formula from a tap the person hasn't trusted: no stdout, `Refusing to load … from untrusted tap` on stderr. */
export function isUntrustedTap(r: { out: string; err?: string }): boolean {
  return /refusing to load .*untrusted tap/i.test(joinOutput({ out: r.out, err: r.err ?? "" }));
}

export const TRUST_COMMAND = `brew trust --formula ${FORMULA}`;

export function writeCheck(path: string, check: UpdateCheck): void {
  writeFileSync(path, `${JSON.stringify(check)}\n`, { mode: 0o600 });
}

/** Both streams: `brew` prints progress to stdout and `Error: …` to stderr. */
export function joinOutput(r: { out: string; err: string }): string {
  return [r.out, r.err].filter(Boolean).join("\n");
}

/** Adapts a process runner for BrewUpdater, keeping stdout apart from stderr so brew's notices can't break its JSON. */
export function brewRun(
  run: (cmd: string[]) => Promise<{ code: number; out: string; err: string }>,
): BrewUpdateDeps["run"] {
  return async (cmd) => {
    const r = await run(cmd);
    return { code: r.code, out: r.out, err: r.err };
  };
}

/** One `brew` job at a time: Homebrew's own lock would fail the second upgrade. */
export class UpdateLock {
  private held = false;

  take(): boolean {
    if (this.held) return false;
    this.held = true;
    return true;
  }

  release(): void {
    this.held = false;
  }
}

export class BrewUpdater {
  private timer: ReturnType<typeof setInterval> | null = null;
  private readonly lock: UpdateLock;

  constructor(private readonly deps: BrewUpdateDeps) {
    this.lock = deps.lock ?? new UpdateLock();
  }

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
    const now = (this.deps.now ?? Date.now)();
    const last = this.deps.last();
    // A busy day is retried on the next poll: only a finished look counts as a day's check.
    const retry = last?.outcome === "busy" || (last?.outcome === "off" && this.deps.enabled());
    if (last && !retry && now - last.at < DAY_MS) return null;
    const lock = this.lock;
    if (!lock.take()) return null;
    try {
      const { outcome, latest } = await this.look();
      this.deps.save({ at: now, outcome, ...(latest ? { latest } : {}) });
      return outcome;
    } finally {
      lock.release();
    }
  }

  private async look(): Promise<{ outcome: UpdateOutcome; latest?: string }> {
    const brew = this.deps.brew();
    if (!brew) return { outcome: "not-homebrew" };
    // `brew outdated` refreshes Homebrew's own metadata first, so a release made today shows up.
    const outdated = await this.deps.run([brew, "outdated", "--formula", "--json=v2", FORMULA]);
    // `brew outdated <formula>` exits 1 when that formula is outdated.
    if (isUntrustedTap(outdated)) {
      log.warn("Homebrew won't load the relay formula: its tap isn't trusted", { run: TRUST_COMMAND });
      return { outcome: "untrusted" };
    }
    if (outdated.code !== 0 && outdated.code !== 1) {
      log.warn("brew outdated failed", { out: joinOutput({ err: "", ...outdated }).slice(-300) });
      return { outcome: "failed" };
    }
    // stdout alone: brew's auto-update notice goes to stderr.
    let latest: string | null;
    try {
      latest = parseOutdated(outdated.out);
    } catch {
      log.warn("brew outdated answered something unexpected", {
        out: joinOutput({ err: "", ...outdated }).slice(-300),
      });
      return { outcome: "failed" };
    }
    if (!latest) return outdated.code === 0 ? { outcome: "latest" } : { outcome: "failed" };
    if (!this.deps.enabled()) return { outcome: "off", latest };
    if (this.deps.busy() || this.deps.working()) return { outcome: "busy", latest };
    log.info("a newer helper is out; upgrading through Homebrew");
    const upgrade = await this.deps.run([brew, "upgrade", FORMULA]);
    if (upgrade.code !== 0) {
      if (isUntrustedTap(upgrade)) {
        log.warn("Homebrew won't load the relay formula: its tap isn't trusted", { run: TRUST_COMMAND });
        return { outcome: "untrusted", latest };
      }
      log.warn("brew upgrade failed", { out: joinOutput({ err: "", ...upgrade }).slice(-300) });
      return { outcome: "failed", latest };
    }
    return { outcome: "newer", latest };
  }
}

const OUTCOME_WORDS: Record<UpdateOutcome, string> = {
  newer: "upgraded to a newer release",
  latest: "already the latest",
  busy: "a prompt or session was busy, will retry",
  failed: "Homebrew failed, will try again tomorrow",
  untrusted: `Homebrew doesn't trust the tap; run \`${TRUST_COMMAND}\` to allow updates`,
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
  return { level: last.outcome === "failed" || last.outcome === "untrusted" ? "warn" : "ok", text };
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

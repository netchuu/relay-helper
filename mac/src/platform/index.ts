import { darwin } from "./darwin.ts";
import { linux } from "./linux.ts";
import type { HostInfo, Platform } from "./types.ts";

export type * from "./types.ts";

/** Chosen once at startup. Other systems get the macOS code; install.sh only offers macOS and Linux. */
export const platform: Platform = process.platform === "linux" ? linux : darwin;

let cachedHost: Promise<HostInfo> | null = null;

/** What the phone shows for the paired computer ("Mac" or "computer", and its name). */
export async function hostInfo(): Promise<HostInfo> {
  cachedHost ??= platform
    .computerName()
    .catch(() => "")
    .then((name) => ({ os: platform.name === "linux" ? "linux" : "macos", name: name.slice(0, 80) }));
  const host = await cachedHost;
  const stops = platform.name === "linux" ? {} : { canStopBackground: true, canStopBackgroundAgents: true };
  const notice = claudeNoticeText ? { claudeNotice: claudeNoticeText } : {};
  const capabilities = [
    "promptIdTurns",
    "rev",
    "resume",
    "phonePieces",
    "attachmentBody",
    "ledger",
    "turnStop",
    "pickIds",
    "dialogHold",
  ];
  const update = updateInfo?.() ?? {};
  return canStartSessions
    ? {
        ...host,
        ...stops,
        ...notice,
        ...update,
        capabilities,
        canStartSessions: true,
        canStartEmpty: true,
        canResumeChats: true,
      }
    : { ...host, ...stops, ...notice, ...update, capabilities };
}

let updateInfo: (() => Pick<HostInfo, "version" | "latestVersion" | "canUpdate">) | null = null;

/** The daemon says which version it is, the latest it knows of, and whether the phone may start an update. */
export function setUpdateInfo(info: () => Pick<HostInfo, "version" | "latestVersion" | "canUpdate">): void {
  updateInfo = info;
}

let canStartSessions = false;
let claudeNoticeText: string | null = null;

/** The daemon read a Claude Code older than Relay needs: `hello` and `pair` carry this notice for the phone. */
export function setClaudeNotice(notice: string | null): void {
  claudeNoticeText = notice;
}

/** The daemon found `claude`, so the phone may offer to start sessions (same on macOS and Linux). */
export function setCanStartSessions(can: boolean): void {
  canStartSessions = can;
}

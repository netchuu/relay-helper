import type { HookEnv } from "./registry.ts";

/** Where the helper reaches a session: the first of these the address has. `host` is a terminal Relay started for a phone chat. */
export type ChannelKind = "host" | "pty" | "tmux" | "wezterm" | "kitty" | "inbox" | "none";

/** What the last hook (and the terminal Relay holds) said about the process, whole: a field the hook didn't have is null. */
export interface ChannelAddress {
  terminal: string | null;
  socket: string | null;
  token: string | null;
  tmuxPane: string | null;
  tmuxSocket: string | null;
  ptySocket: string | null;
  ptyToken: string | null;
  /** The id of the host terminal Relay started, while `ptySocket` is that terminal's. */
  hostId: string | null;
  weztermPane: string | null;
  weztermSocket: string | null;
  kittyListenOn: string | null;
  kittyWindowId: string | null;
}

/** The one record per session. It is computed from the latest observation, never carried over from an older one. */
export interface ChannelRecord {
  kind: ChannelKind;
  address: ChannelAddress;
  resolvedAt: number;
  /** When the chat left Relay's own terminal for the person's. */
  movedAt: number | null;
}

export const EMPTY_ADDRESS: ChannelAddress = {
  terminal: null,
  socket: null,
  token: null,
  tmuxPane: null,
  tmuxSocket: null,
  ptySocket: null,
  ptyToken: null,
  hostId: null,
  weztermPane: null,
  weztermSocket: null,
  kittyListenOn: null,
  kittyWindowId: null,
};

/** Whether a hook env is a whole look at the process's terminal (the hook client always sends every field, null when unset). */
export function reportsRoute(env: HookEnv): boolean {
  return [
    env.socket,
    env.token,
    env.termProgram,
    env.tmux,
    env.tmuxPane,
    env.pty,
    env.ptyToken,
    env.weztermPane,
    env.weztermSocket,
    env.kittyListenOn,
    env.kittyWindowId,
  ].some((v) => v !== undefined);
}

export function addressOf(env: HookEnv): ChannelAddress {
  return {
    terminal: env.termProgram ?? null,
    socket: env.socket ?? null,
    token: env.token ?? null,
    tmuxPane: env.tmuxPane ?? null,
    tmuxSocket: env.tmux ? (env.tmux.split(",")[0] ?? null) : null,
    ptySocket: env.pty ?? null,
    ptyToken: env.ptyToken ?? null,
    hostId: env.pty ? (env.hostId ?? null) : null,
    weztermPane: env.weztermPane ?? null,
    weztermSocket: env.weztermSocket ?? null,
    kittyListenOn: env.kittyListenOn ?? null,
    kittyWindowId: env.kittyWindowId ?? null,
  };
}

export function kindOf(a: ChannelAddress): ChannelKind {
  if (a.ptySocket) return a.hostId ? "host" : "pty";
  if (a.tmuxPane && a.tmuxSocket) return "tmux";
  if (a.weztermPane) return "wezterm";
  if (a.kittyWindowId) return "kitty";
  return a.socket ? "inbox" : "none";
}

/** The terminal a session sits in, to tell whether two sessions share one: null for a terminal that has no address. */
export function terminalKey(a: ChannelAddress | undefined): string | null {
  if (!a) return null;
  if (a.ptySocket) return `pty:${a.ptySocket}`;
  if (a.tmuxPane && a.tmuxSocket) return `tmux:${a.tmuxSocket}|${a.tmuxPane}`;
  return null;
}

/** Routes the helper reaches through a terminal's own interface, not a terminal it owns: they offer fewer actions. */
export function isResidual(kind: ChannelKind): boolean {
  return kind === "tmux" || kind === "wezterm" || kind === "kitty" || kind === "inbox";
}

/** Terminal panes Relay types into: `/background` can be typed there. The inbox and the desktop apps can't take a command. */
export function canMakeBackground(kind: ChannelKind): boolean {
  return kind === "tmux" || kind === "wezterm" || kind === "kitty";
}

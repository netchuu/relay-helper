// Phone picks Claude Code can't take yet (working, or a question in the way), kept in memory until it can.
export interface Picks {
  model?: string;
  effort?: string;
  permissionMode?: string;
}

export class PendingPicks {
  private readonly picks = new Map<string, Picks>();
  private readonly refusals = new Map<string, string>();

  private readonly blocked = new Set<string>();

  /** Whether the session's picks wait for the screen, not just for Claude to finish. */
  isBlocked(sessionId: string): boolean {
    return this.blocked.has(sessionId) && this.picks.has(sessionId);
  }

  setBlocked(sessionId: string, blocked: boolean): void {
    if (blocked) this.blocked.add(sessionId);
    else this.blocked.delete(sessionId);
  }

  set(sessionId: string, kind: keyof Picks, value: string): void {
    this.picks.set(sessionId, { ...this.picks.get(sessionId), [kind]: value });
    this.refusals.delete(sessionId);
  }

  get(sessionId: string): Picks {
    return this.picks.get(sessionId) ?? {};
  }

  /** Sessions with a pick waiting. */
  ids(): string[] {
    return [...this.picks.keys()];
  }

  /** One kind, or all of the session's picks. */
  clear(sessionId: string, kind?: keyof Picks): void {
    const left = kind ? { ...this.picks.get(sessionId), [kind]: undefined } : {};
    if (Object.values(left).some((v) => v !== undefined)) this.picks.set(sessionId, left);
    else {
      this.picks.delete(sessionId);
      this.blocked.delete(sessionId);
    }
  }

  refuse(sessionId: string, message: string): void {
    this.refusals.set(sessionId, message);
  }

  /** The refusal the next session update carries. */
  refusal(sessionId: string): string | undefined {
    return this.refusals.get(sessionId);
  }

  clearRefusal(sessionId: string): void {
    this.refusals.delete(sessionId);
  }
}

export const pendingPicks = new PendingPicks();

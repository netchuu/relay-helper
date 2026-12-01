import { waitFor } from "./wait.ts";

type Proc = { exitCode: number | null; signalCode?: string | number | null };

/** Waits until the daemon answers on its hook socket; fails at once, with its exit code, when it exits first. */
export async function waitForHelper(proc: Proc, sock: string, ms = 60_000): Promise<void> {
  const exitNote = () =>
    proc.exitCode !== null || proc.signalCode
      ? `the helper exited (${proc.exitCode !== null ? `code ${proc.exitCode}` : proc.signalCode}) before ${sock} answered`
      : null;
  const ready = waitFor(
    () => exitNote() !== null || fetch("http://relay/health", { unix: sock }).then((r) => r.ok),
    ms,
    `the helper's ${sock}`,
    () => "the helper is still running but did not answer",
  );
  await ready;
  const note = exitNote();
  if (note) throw new Error(note);
}

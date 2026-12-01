import { join } from "node:path";
import { relayHome } from "../home.ts";

export interface PtyOffer {
  socket: string;
  token: string;
  pid: number;
  argv: string[];
}

const REPEAT_MS = 20_000;
const TIMEOUT_MS = 1500;

async function post(path: string, body: object): Promise<void> {
  try {
    await fetch(`http://relay${path}`, {
      method: "POST",
      unix: join(relayHome(), "hook.sock"),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    } as BunFetchRequestInit);
  } catch {
    // No helper running: Claude Code works the same, and the offer is made again later.
  }
}

/** Tells the helper which terminal runs which process, again every so often so a helper started later hears it too. */
export function offerPty(offer: PtyOffer): { withdraw(): Promise<void> } {
  const send = () => post("/pty/register", offer);
  void send();
  const timer = setInterval(() => void send(), REPEAT_MS);
  timer.unref();
  return {
    async withdraw() {
      clearInterval(timer);
      await post("/pty/unregister", { socket: offer.socket });
    },
  };
}

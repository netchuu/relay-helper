import { join } from "node:path";
import { relayHome } from "../home.ts";

export interface PtyOffer {
  socket: string;
  token: string;
  pid: number;
  argv: string[];
}

const REPEAT_MS = 20_000;
const RETRY_MS = 1000;
const TIMEOUT_MS = 1500;

async function post(path: string, body: object): Promise<boolean> {
  try {
    const res = await fetch(`http://relay${path}`, {
      method: "POST",
      unix: join(relayHome(), "hook.sock"),
      headers: { "content-type": "application/json" },
      body: JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    } as BunFetchRequestInit);
    return res.ok;
  } catch {
    // No helper running: Claude Code works the same, and the offer is made again later.
    return false;
  }
}

/** Tells the helper which terminal runs which process: every second until it answers, then every so often so a restarted helper hears it too. */
export function offerPty(offer: PtyOffer): { withdraw(): Promise<void> } {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stopped = false;
  const send = async () => {
    const heard = await post("/pty/register", offer);
    if (stopped) return;
    timer = setTimeout(() => void send(), heard ? REPEAT_MS : RETRY_MS);
    timer.unref();
  };
  void send();
  return {
    async withdraw() {
      stopped = true;
      clearTimeout(timer);
      await post("/pty/unregister", { socket: offer.socket });
    },
  };
}

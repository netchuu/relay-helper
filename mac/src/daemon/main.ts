import { existsSync, unlinkSync } from "node:fs";
import { homedir } from "node:os";
import { ensureHome, isTestHelper, loadConfig, paths, resolveClaudeBin, VERSION } from "../config.ts";
import { RELAY_BIN } from "../install.ts";
import { askForAccessibility, axAllowed, setAccessibilityAskStore } from "../integrations/claudeDesktop.ts";
import { errMessage, log } from "../log.ts";
import { run } from "../platform/exec.ts";
import { setCanStartSessions, setClaudeNotice, setUpdateInfo } from "../platform/index.ts";
import { watchAccessibility } from "./accessibilityWatch.ts";
import { startAppServer, startLocalServer } from "./api.ts";
import { AttachmentStore } from "./attachments.ts";
import { BackgroundTracker } from "./background.ts";
import {
  BrewUpdater,
  brewRun,
  findBrew,
  joinOutput,
  readCheck,
  UpdateLock,
  writeCheck,
} from "./brewUpdate.ts";
import { Broker } from "./broker.ts";
import { atLedgerFloor, claudeNotice, readClaudeVersion } from "./claudeFloor.ts";
import { getSetting, openDb, setSetting } from "./db.ts";
import { closeOrphaned, DialogWatcher } from "./dialogWatch.ts";
import { loadOrCreateIdentity } from "./e2e.ts";
import { EventLog } from "./events.ts";
import { Handover } from "./handover.ts";
import { HeldReplies } from "./held.ts";
import { HelperUpdate } from "./helperUpdate.ts";
import { HiddenAttach } from "./hiddenAttach.ts";
import { HookHandler } from "./hooks.ts";
import { setHiddenAttach } from "./inject.ts";
import { closeOnKeptOpen } from "./keptOpen.ts";
import { listAgents, SessionLedger, ShadowCheck, takeSnapshot, worthLooking } from "./ledger.ts";
import { lockDaemon } from "./lock.ts";
import { MessageTracker } from "./messages.ts";
import { Notifier } from "./notifier.ts";
import { pendingPicks } from "./pendingPick.ts";
import { Phones } from "./phones.ts";
import { PresenceMonitor } from "./presence.ts";
import { promptStatusSync } from "./promptStatus.ts";
import { PtyBindings } from "./ptyBindings.ts";
import { PushOutcomes } from "./pushOutcomes.ts";
import { Registry, setTypingPreferred } from "./registry.ts";
import { RelayLink } from "./relayLink.ts";
import { RelayApns, RelayFcm } from "./relayPush.ts";
import { deliverQueued, ReplyQueue } from "./replyQueue.ts";
import { createRpc } from "./rpc.ts";
import { anySessionWorking, brewCandidates, SelfUpdater, underServiceManager } from "./selfUpdate.ts";
import { SentMessages } from "./sentMessages.ts";
import { startSession } from "./startSession.ts";
import { StepTracker } from "./steps.ts";
import { TurnStopper } from "./stop.ts";
import { SuggestionWatcher } from "./suggestion.ts";
import { bindSuggestionSeen } from "./suggestionSeen.ts";
import { hostLauncher } from "./terminalHost.ts";
import { TurnShadow } from "./turnShadow.ts";

export async function runDaemon(): Promise<void> {
  ensureHome();
  if (lockDaemon(paths.lock) === "other")
    throw new Error(`another relay daemon is already running (${paths.lock})`);
  const config = loadConfig();
  const claudeBin = resolveClaudeBin(config);
  const db = openDb(paths.db);
  bindSuggestionSeen(db);
  const events = new EventLog(db);
  setTypingPreferred(config.preferTyping);
  const registry = new Registry(db, events);
  let syncStatus = (_sessionId: string): void => {};
  const broker = new Broker(db, events, (sessionId) => syncStatus(sessionId));
  syncStatus = promptStatusSync(registry, broker);
  const phones = new Phones();
  const presence = new PresenceMonitor(db, events, config.idleAwaySeconds, () =>
    replies.list().some((r) => r.waitsFor === "unlock"),
  );
  // The hosted relay holds the push keys; this Mac only signs its requests.
  let apns: Pick<RelayApns, "send"> | null = null;
  let fcm: Pick<RelayFcm, "send"> | null = null;
  if (config.relayUrl) {
    const identity = loadOrCreateIdentity(paths.identity);
    apns = new RelayApns(config.relayUrl, identity);
    fcm = new RelayFcm(config.relayUrl, identity);
  }
  const notifier =
    apns || fcm
      ? new Notifier(
          db,
          events,
          presence,
          registry,
          broker,
          { apns, fcm },
          new PushOutcomes(paths.pushOutcomes),
        )
      : null;
  const terminal = hostLauncher();
  const ledger = new SessionLedger();
  const ptys = new PtyBindings(registry, undefined, claudeBin ? () => listAgents(claudeBin) : undefined);
  const hiddenAttach = new HiddenAttach({ registry, ptys, claudeBin: () => claudeBin });
  hiddenAttach.sweep();
  setHiddenAttach(hiddenAttach);
  const baseDeps = { db, events, registry, broker, presence, config, notifier, claudeBin, terminal };
  setCanStartSessions(Boolean(claudeBin));
  const steps = new StepTracker(events);
  const messages = new MessageTracker(events);
  const background = new BackgroundTracker(events);
  // The lists the phones last saw survive a restart (background-work).
  background.restore((id) => {
    const s = registry.get(id);
    return Boolean(s && s.status !== "ended" && !s.idleStopped);
  });
  const held = new HeldReplies({ events, registry });
  const sent = new SentMessages(undefined, undefined, undefined, db, (c) =>
    events.emit({ type: "message.state", ...c }),
  );
  const stopper = new TurnStopper({ db, events, registry, broker, config, steps, messages, held, sent });
  const replies = new ReplyQueue(db, events, registry);
  // Claude desktop app users: macOS asks for the Accessibility relay needs to type replies in as them, at
  // startup and again (at most daily) when a reply needs it.
  setAccessibilityAskStore({
    get: () => getSetting<number | null>(db, "accessibility.askedAt", null),
    set: (at) => setSetting(db, "accessibility.askedAt", at),
  });
  // Never from a test helper (its own RELAY_HOME): test runs that reset it often would start one a minute.
  if (!isTestHelper()) {
    setTimeout(() => {
      const result = askForAccessibility();
      if (result !== "skipped") log.info("accessibility", { result });
    }, 3_000);
  }
  // Accessibility allowed or taken away: sessions are announced again, so the phone's "allow Relay in Accessibility"
  // hint goes away (or comes back) within about 10 s, without waiting for the session to do something.
  if (process.platform === "darwin" && !isTestHelper()) {
    watchAccessibility({
      check: axAllowed,
      onChange: (allowed) => {
        log.info("accessibility changed", { allowed });
        for (const s of registry.list()) if (s.status !== "ended") registry.publish(s.id);
      },
    });
  }
  // Photos and files from the phone (attachments): unfinished uploads go after an hour, saved files after 7 days.
  const attachments = new AttachmentStore(db, paths.attachments);
  const sweepAttachments = () => {
    try {
      const swept = attachments.sweep();
      if (swept.uploads || swept.files) log.info("attachments cleaned up", swept);
    } catch (err) {
      log.warn("attachments cleanup", { err: errMessage(err) });
    }
  };
  sweepAttachments();
  const suggestions = new SuggestionWatcher({ registry, phoneConnected: () => phones.connected });
  phones.onFirst(() => suggestions.lookNow());
  const dialogs = new DialogWatcher({
    registry,
    events,
    broker,
    phoneConnected: () => phones.connected,
    hasOpen: (id) => broker.listOpen(id).some((p) => !p.dialog),
    held: (id) => pendingPicks.isBlocked(id) || replies.list(id).some((r) => r.waitsFor === "dialog"),
    steps,
  });
  dialogs.start();
  const handover = new Handover({
    registry,
    terminal,
    stop: (id) => stopper.interrupt(id, "handover"),
    openTurn: (id) =>
      db
        .query<{ id: string }, [string]>(
          "SELECT id FROM turns WHERE session_id = ? AND ended_at IS NULL ORDER BY started_at DESC LIMIT 1",
        )
        .get(id)?.id ?? null,
  });
  const updateLock = new UpdateLock();
  const helperUpdate = new HelperUpdate({
    lock: updateLock,
    brew: () => findBrew(brewCandidates()),
    restartsOnExit: VERSION !== "0.1.0" && underServiceManager(),
    run: async (cmd) => {
      const r = await run(cmd, { timeoutMs: 600_000 });
      return { code: r.code, out: joinOutput(r) };
    },
    busy: () => broker.listOpen().length > 0,
    working: () => anySessionWorking(registry.list()),
    latest: () => readCheck(paths.updateCheck)?.latest,
    emit: (body) => void events.emit(body),
    startChat: async (text) =>
      (
        await startSession({
          db,
          registry,
          claudeBin,
          terminal,
          sent,
          directory: homedir(),
          text,
          ownFolder: true,
        })
      ).sessionId,
    install: () => updater.check(),
  });
  setUpdateInfo(() => {
    const latest = readCheck(paths.updateCheck)?.latest;
    return {
      version: VERSION,
      ...(latest ? { latestVersion: latest } : {}),
      canUpdate: helperUpdate.available(),
    };
  });
  const deps = {
    ...baseDeps,
    handover,
    helperUpdate,
    held,
    sent,
    stopper,
    steps,
    messages,
    background,
    replies,
    attachments,
    suggestions,
    dialogs,
    turnShadow: process.env.RELAY_TURN_SHADOW === "0" ? undefined : new TurnShadow(db),
    ledger,
    ptys,
  };
  registry.onEnded = (id) => deps.turnShadow?.forget(id);
  closeOnKeptOpen({ db, registry, broker, stopper, dialogs });
  const lastAliveAt = getSetting<number | null>(db, "helper.lastAliveAt", null);
  if (lastAliveAt !== null) {
    const kept = registry.reviveAfterReboot(lastAliveAt);
    if (kept > 0) log.info("chats kept open after a reboot", { kept });
  }
  // Before any phone asks: nothing whose process is gone is shown as running.
  registry.sweepDead();
  const beat = () => setSetting(db, "helper.lastAliveAt", Date.now());
  beat();
  const hooks = new HookHandler(deps);
  const shadow = new ShadowCheck(ledger);
  hooks.resumeOpenTurns();
  const rpc = createRpc(deps);

  // Prompts from before a restart have no waiting hook any more; their terminals still show the dialog.
  const showOrphaned = closeOrphaned(registry, ledger, broker, dialogs);

  if (existsSync(paths.hookSock)) {
    const alive = await fetch("http://relay/health", { unix: paths.hookSock }).then(
      () => true,
      () => false,
    );
    if (alive) throw new Error(`another relay daemon is already running (${paths.hookSock})`);
    unlinkSync(paths.hookSock);
  }

  const local = startLocalServer({
    socketPath: paths.hookSock,
    hooks,
    rpc,
    events,
    db,
    publicUrl: () => config.publicUrl,
    ptys,
  });
  const app = startAppServer({ port: config.port, rpc, events, db, phones });
  presence.start();
  notifier?.start();
  let relayLink: RelayLink | null = null;
  if (config.relayUrl) {
    relayLink = new RelayLink(config.relayUrl, loadOrCreateIdentity(paths.identity), {
      rpc,
      events,
      db,
      phones,
    });
    relayLink.start();
  }

  const timers = [
    setInterval(() => broker.expire(config.promptTimeoutSeconds * 1000), 60_000),
    // A slash command typed on the phone writes no hook: its echo is looked for while the send is fresh.
    setInterval(() => {
      for (const id of hooks.pendingSlashSessions()) hooks.scanCommands(id);
    }, 500),
    setInterval(
      () => void rpc.applyStops().catch((err) => log.warn("held stops", { err: errMessage(err) })),
      1_000,
    ),
    // Replies an older helper left waiting go out now.
    setInterval(
      () =>
        void rpc
          .applyPicks()
          .catch((err) => log.warn("queued picks", { err: errMessage(err) }))
          .then(() =>
            replies.drain(
              deliverQueued({
                preferTyping: config.preferTyping,
                hasOpenPrompt: (id) => broker.hasOpen(id),
                held,
                sent,
              }),
            ),
          ),
      1_000,
    ),
    setInterval(() => events.prune(7 * 86_400_000), 3_600_000),
    setInterval(sweepAttachments, 10 * 60_000),
    setInterval(() => stopper.endLeftover(), 2_000),
    setInterval(beat, 10_000),
  ];
  if (claudeBin) {
    const version = await readClaudeVersion(claudeBin);
    setClaudeNotice(claudeNotice(version));
    if (version && atLedgerFloor(version)) {
      showOrphaned();
      registry.useLedger(ledger);
    } else log.info("claude below the ledger floor: the registry keeps its own status logic", { version });
    const reconcile = () =>
      registry
        .reconcile(claudeBin)
        // Esc at the computer: the turns it stopped end as stopped once Claude Code reports the session idle.
        .then(() => stopper.endLeftover())
        .catch((err) => log.warn("reconcile", { err: errMessage(err) }));
    void reconcile();
    timers.push(setInterval(reconcile, 20_000));
    // Shadow only: the ledger's view is compared with the registry's and disagreements are logged.
    let looking = false;
    timers.push(
      setInterval(() => {
        if (looking) return;
        if (!worthLooking(registry.list())) return;
        looking = true;
        void takeSnapshot(ledger, () => listAgents(claudeBin))
          .then((ok) => {
            if (!ok) return;
            stopper.followSnapshot(ledger);
            shadow.check(registry.list(true));
          })
          .catch((err) => log.debug("ledger", { err: errMessage(err) }))
          .finally(() => {
            looking = false;
          });
      }, 2_000),
    );
  } else {
    log.warn("claude binary not found; session list relies on hooks only");
  }

  // Exit code 75: systemd units from 0.5.0 restart only on failure; launchd restarts on any exit.
  const updater = new SelfUpdater({
    current: VERSION,
    candidates: brewCandidates(),
    ownBin: RELAY_BIN,
    run: async (cmd) => {
      const r = await run(cmd, { timeoutMs: 120_000 });
      return { code: r.code, out: joinOutput(r) };
    },
    restartsOnExit: underServiceManager(),
    busy: () => broker.listOpen().length > 0,
    working: () => anySessionWorking(registry.list()),
    exit: () => shutdown("self-update", 75),
  });
  // A release build only: from source, `relay install` builds the checkout instead.
  if (VERSION !== "0.1.0") updater.start();
  const brewUpdater = new BrewUpdater({
    lock: updateLock,
    enabled: () => loadConfig().autoUpdate,
    brew: () => findBrew(brewCandidates()),
    run: brewRun((cmd) => run(cmd, { timeoutMs: 600_000 })),
    busy: () => broker.listOpen().length > 0,
    working: () => anySessionWorking(registry.list()),
    last: () => readCheck(paths.updateCheck),
    save: (check) => writeCheck(paths.updateCheck, check),
  });
  if (VERSION !== "0.1.0" && underServiceManager()) brewUpdater.start();

  log.info("relay daemon started", {
    version: VERSION,
    hookSock: paths.hookSock,
    app: `http://127.0.0.1:${config.port}`,
    claudeBin,
    push: apns ? "relay" : "off",
    relay: config.relayUrl ?? "off",
  });

  const shutdown = (signal: string, code = 0) => {
    log.info("shutting down", { signal });
    beat();
    updater.stop();
    brewUpdater.stop();
    for (const t of timers) clearInterval(t);
    presence.stop();
    dialogs.stop();
    relayLink?.stop();
    hiddenAttach.closeAll();
    broker.shutDown();
    local.stop(true);
    app.stop(true);
    try {
      unlinkSync(paths.hookSock);
    } catch {
      // already gone
    }
    db.close();
    process.exit(code);
  };
  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
}

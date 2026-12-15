/** The public pages the App Store requires (privacy, terms, support): plain HTML, no scripts, cookies or analytics. */

// Published on the support and privacy pages; the App Store needs a reachable contact.
const SUPPORT_EMAIL = "medenov.azamat.t@gmail.com";
const UPDATED = "15 December 2026";
const TERMS_UPDATED = "25 November 2026";

const PAGES: Record<string, { title: string; body: string }> = {
  "/": {
    title: "Relay",
    body: `
<h1>Relay</h1>
<p class="lead">Answer Claude Code from your phone. When a session on your Mac asks a question, wants a plan
approved or needs permission to run something, Relay shows it on your iPhone. Tap an answer and the session
carries on.</p>
<p>Relay is made by an independent developer and isn't affiliated with Anthropic. Claude and Claude Code are
Anthropic's trademarks.</p>
<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of use</a> · <a href="/support">Support</a></p>`,
  },
  "/terms": {
    title: "Terms of use · Relay",
    body: `
<h1>Terms of use</h1>
<p class="muted">Last updated ${TERMS_UPDATED}</p>
<p class="lead">These terms cover the Relay app for iPhone, the Relay helper for macOS and Linux, and
the relay server. By using any of them you agree to these terms.</p>

<h2>Who makes Relay</h2>
<p>Relay is made by Azamat Medenov, an independent developer. It isn't made, endorsed or supported by Anthropic.
Claude and Claude Code are Anthropic's trademarks, used here only to say what Relay works with.</p>

<h2>What you need</h2>
<p>Relay works with Claude Code that you install and sign in to yourself, on a computer you own or control. Relay
doesn't sell, include or pay for any Claude usage, and it never asks for or handles your Claude login. Your use
of Claude Code, including what it costs and its limits, stays under your own agreement with Anthropic.</p>

<h2>You stay in charge of your computer</h2>
<p>When you answer a question, approve a plan, allow a command or send a message from your phone, Claude Code acts
on it on your computer exactly as if you had done it there. You're responsible for what you approve. Read a
request before you allow it, and don't pair a phone you don't control. If a phone is lost, revoke it with
<code>relay devices revoke</code>.</p>

<h2>Fair use</h2>
<p>Don't use Relay to break the law or anyone's rights, to get into computers you aren't allowed to use, or to
overload, probe or work around the limits of the relay server. We may block a computer or phone that does.</p>

<h2>Subscriptions</h2>
<p>Relay Pro is sold through the App Store. Apple handles payment, the free trial, renewal, cancellation and
refunds under its own terms. A subscription renews automatically until you cancel it, at least 24 hours before
the end of the current period, in Settings on the iPhone (tap your name, then Subscriptions). For apps from the
App Store, Apple's <a href="https://www.apple.com/legal/internet-services/itunes/dev/stdeula/">Licensed
Application End User License Agreement</a> also applies. If it conflicts with these terms, Apple's agreement
wins on matters between you and Apple.</p>

<h2>The relay server</h2>
<p>The relay is offered as it is, without a promise that it will always be available. It may be down for
maintenance or change without notice. If it's down, nothing on your computer is lost; the phone reconnects
when it's back.</p>

<h2>Software licence</h2>
<p>You may install and use the Relay apps and helper on devices you own or control. You may not sell,
sublicense or redistribute them, or reverse engineer them except where the law allows.</p>

<h2>No warranty</h2>
<p>Relay is provided "as is". To the extent the law allows, we make no warranties and aren't liable for indirect
or consequential damage, lost data or lost profits from using it, or for anything Claude Code does on your
computer. Nothing in these terms limits rights you have under law that can't be waived, for example as a
consumer in the EU.</p>

<h2>Changes and contact</h2>
<p>If these terms change, this page and the date at the top will change with it. Questions:
<a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>
<p><a href="/privacy">Privacy policy</a> · <a href="/support">Support</a></p>`,
  },
  "/privacy": {
    title: "Privacy policy · Relay",
    body: `
<h1>Privacy policy</h1>
<p class="muted">Last updated ${UPDATED}</p>
<p class="lead">Relay connects your iPhone to your own Mac. There's no Relay account and no analytics, and the
messages between your phone and your Mac are encrypted so that only those two devices can read them.</p>

<h2>Your Mac</h2>
<p>The Relay helper keeps a local database in <code>~/.relay</code>: session names, recent questions and your
answers, short summaries of Claude's replies, and a log of paired phones. It removes keys, tokens and passwords it
recognises from summaries and notifications. <code>relay uninstall</code> stops the helper; deleting
<code>~/.relay</code> removes the data. Once a day the helper asks Homebrew whether a newer version exists and
installs it; <code>relay config auto-update off</code> turns that off.</p>

<h2>Your iPhone</h2>
<p>The app stores the key it got when you paired (in the Keychain), your Mac's address, your settings and a copy of
recent sessions so it can show them offline. The copy isn't included in backups. Unpairing deletes all of it and
also cancels the key on your Mac.</p>

<h2>The relay server</h2>
<p>If your phone and Mac aren't on the same private network, they talk through a relay we run on Cloudflare
Workers. The relay passes encrypted data along and can't decrypt it. It does see a random ID for your Mac, IP
addresses, when connections open and close, and how much data goes through. It doesn't store any of the content.
It uses an address only to count requests, so one client can't flood it, and keeps no address, token or ID in its
own logs; the per-request logs Cloudflare offers are switched off. Cloudflare runs the network the relay sits on
and handles connections under <a href="https://www.cloudflare.com/privacypolicy/">Cloudflare's privacy
policy</a>.</p>

<h2>Notifications</h2>
<p>While you're away from your Mac, Relay sends notifications through Apple's push service. A notification holds a
short text, for example the session name and the question, with secrets removed, plus IDs so its buttons work.
The text is encrypted on your Mac and only decrypted on your iPhone, so neither the relay nor Apple can read it.
See <a href="https://www.apple.com/legal/privacy/">Apple's privacy policy</a>.</p>

<h2>Photos and voice</h2>
<p>Photos you pick in the app are sent, encrypted, to Claude Code on your Mac, and the app asks for access to your
photos or camera only when you use them. Dictation uses Apple's speech recognition, on your iPhone when the
language's model is installed. Otherwise Apple's speech service may process the audio, under
<a href="https://www.apple.com/legal/privacy/">Apple's privacy policy</a>. Only the text you choose to send goes to
your Mac.</p>

<h2>Subscriptions</h2>
<p>Apple handles the subscription. We don't see your name, Apple ID or payment details.</p>

<h2>Claude Code</h2>
<p>Your answers, messages, photos and dictated text go into Claude Code on your Mac, which sends them to Anthropic's
Claude like anything else you type into it, under your own Claude account. That's covered by your agreement with
Anthropic. The app explains this and asks you to agree once, right after pairing; you can read it again in
Settings → What Relay Sends.</p>

<h2>Who else handles your data</h2>
<p>Relay uses two companies. <a href="https://www.cloudflare.com/privacypolicy/">Cloudflare</a> passes the encrypted
data along and can't read it. <a href="https://www.apple.com/legal/privacy/">Apple</a> handles notifications,
dictation and the subscription. Both commit in their own policies to safeguard personal data and not to sell it, the
same protection we promise here. Relay shares your data with no one else and never sells it.</p>
<p>What you send also goes to <a href="https://www.anthropic.com/legal/privacy">Anthropic</a>, because Claude Code on
your computer works under your own Claude account. Anthropic protects it under its own privacy policy and your
agreement with them. Your Claude account's settings and plan decide how long it is kept and whether it may be used to
improve Claude.</p>

<h2>Changing your mind</h2>
<p>To withdraw your agreement, tap Unpair This iPhone in Settings. Nothing more is sent from the app, and it deletes
its copy. For what already reached Anthropic, use your Claude account's privacy settings or ask Anthropic.</p>

<h2>Children</h2>
<p>Relay is a tool for software developers and isn't meant for children under 13.</p>

<h2>Questions and requests</h2>
<p>Since the data lives on your own devices, you can see and delete it yourself as described above. For anything
else, including requests under the GDPR or CCPA, write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.</p>

<h2>Changes</h2>
<p>If this policy changes, this page and the date at the top will change with it.</p>`,
  },
  "/support": {
    title: "Support · Relay",
    body: `
<h1>Support</h1>
<p class="lead">Something not working, or an idea? Write to <a href="mailto:${SUPPORT_EMAIL}">${SUPPORT_EMAIL}</a>.
Include your macOS or Linux version, your Claude Code version and the output of <code>relay doctor</code> if it's
about the computer side.</p>

<h2>Setting up</h2>
<ol>
<li>On your Mac or Linux machine (including WSL), run
<code>curl -fsSL https://raw.githubusercontent.com/netchuu/homebrew-tap/main/install.sh | sh</code>, or with
Homebrew <code>brew install netchuu/tap/relay &amp;&amp; relay pair</code>.</li>
<li>Scan the code it shows with the Relay app.</li>
<li>On a Linux server, also run <code>sudo loginctl enable-linger $USER</code> so the helper keeps running after
you log out, and start Claude Code inside tmux.</li>
<li>Use Claude Code as usual. Questions, plans and permission requests appear on your phone.</li>
</ol>

<h2>Common problems</h2>
<h3>"Can't reach your Mac"</h3>
<p>The computer is asleep or offline, or the helper isn't running. Run <code>relay doctor</code> on it.</p>
<h3>No notifications</h3>
<p>Relay only notifies you when you're away from the Mac: it's been idle for two minutes, the screen is locked,
or you set yourself to Away in the app. Also check Settings → Notifications → Relay on the iPhone.</p>
<h3>My reply shows up as a message "from another session"</h3>
<p>Relay types your reply into the session as if you'd typed it, in every supported terminal and editor. It falls
back to that label only when it can't type there: on a Mac, when Accessibility (or Automation for iTerm) isn't
allowed for <code>relay</code>, or in Zed with a custom shell. <code>relay doctor</code> says which and how to fix
it. On Linux, run Claude Code inside tmux.</p>
<h3>My message hasn't arrived</h3>
<p>While your Mac is locked or you're typing in the session, a message waits and is sent when you unlock it or
stop typing. The app says so under the message.</p>
<h3>The app says the helper is out of date</h3>
<p>Tap Update on the Sessions screen or in Settings; the Mac runs <code>brew upgrade</code> and the app shows how
it goes. The helper also checks for a new version once a day and installs it by itself. To stop that, run
<code>relay config auto-update off</code>.</p>
<h3>I lost my phone</h3>
<p>On the Mac, run <code>relay devices</code> to find it, then <code>relay devices revoke &lt;id&gt;</code>.</p>

<h2>Subscription</h2>
<p>Relay Pro is free for the first week, then renews monthly or yearly until you cancel. To cancel, open Settings
on the iPhone, tap your name, then Subscriptions. Apple handles refunds at
<a href="https://reportaproblem.apple.com">reportaproblem.apple.com</a>.</p>
<p><a href="/privacy">Privacy policy</a> · <a href="/terms">Terms of use</a></p>`,
  },
};

const STYLE = `
:root { color-scheme: light dark; --bg: #FAF9F5; --text: #1A1918; --muted: #5E5A53; --accent: #B4532A; --card: #F0EEE6; }
@media (prefers-color-scheme: dark) { :root { --bg: #242322; --text: #F7F5F0; --muted: #ADA99F; --accent: #EF9068; --card: #2F2D2B; } }
* { box-sizing: border-box; }
html { font: 17px -apple-system, BlinkMacSystemFont, "Segoe UI", sans-serif; }
/* iPhone and iPad only (touch-callout): on a Mac this font is 13px. */
@supports (font: -apple-system-body) and (-webkit-touch-callout: none) { html { font: -apple-system-body; } }
body { margin: 0; background: var(--bg); color: var(--text); line-height: 1.6; }
main { max-width: 680px; margin: 0 auto; padding: 48px 16px 64px; }
h1 { font-family: ui-serif, Georgia, serif; font-weight: 600; font-size: 2.2rem; line-height: 1.2; margin: 0 0 8px; }
h2 { font-size: 1.15rem; margin: 2em 0 0.5em; }
h3 { font-size: 1rem; margin: 1.4em 0 0.2em; }
.lead { font-size: 1.1rem; }
.muted { color: var(--muted); margin-top: 0; }
a { color: var(--accent); }
code { background: var(--card); padding: 1px 6px; border-radius: 6px; font-size: 0.9em; }
li { margin: 0.4em 0; }
`;

export function sitePage(pathname: string): Response | null {
  const page = PAGES[pathname.replace(/\/+$/, "") || "/"];
  if (!page) return null;
  const html = `<!doctype html><html lang="en"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1"><title>${page.title}</title>
<style>${STYLE}</style></head><body><main>${page.body}</main></body></html>`;
  return new Response(html, {
    headers: {
      "content-type": "text/html; charset=utf-8",
      "content-security-policy":
        "default-src 'none'; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'",
      "x-content-type-options": "nosniff",
      "referrer-policy": "no-referrer",
      "cache-control": "public, max-age=300",
    },
  });
}

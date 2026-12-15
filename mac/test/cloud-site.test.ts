import { expect, test } from "bun:test";
import { sitePage } from "../../cloud/src/site.ts";

test("the pages follow the reader's text size on iPhone and iPad, and stay 17px on a Mac", async () => {
  for (const path of ["/", "/privacy", "/terms", "/support"]) {
    const html = await (sitePage(path) as Response).text();
    expect(html).toContain("html { font: 17px ");
    expect(html).toContain("(-webkit-touch-callout: none) { html { font: -apple-system-body; } }");
    // A pixel size on body would stop rem and em sizes from following it.
    expect(html).not.toMatch(/body \{[^}]*font:/);
  }
});

test("the privacy policy says who else handles the data and how to withdraw", async () => {
  const html = await (sitePage("/privacy") as Response).text();
  const text = html.replace(/<[^>]+>/g, "").replace(/\s+/g, " ");
  expect(text).toContain("Last updated 15 December 2026");
  expect(text).toContain("Who else handles your data");
  expect(text).toContain(
    "Relay uses two companies. Cloudflare passes the encrypted data along and can't read it. Apple handles notifications, dictation and the subscription. Both commit in their own policies to safeguard personal data and not to sell it, the same protection we promise here. Relay shares your data with no one else and never sells it.",
  );
  expect(text).toContain(
    "What you send also goes to Anthropic, because Claude Code on your computer works under your own Claude account. Anthropic protects it under its own privacy policy and your agreement with them. Your Claude account's settings and plan decide how long it is kept and whether it may be used to improve Claude.",
  );
  expect(text).toContain("Changing your mind");
  expect(text).toContain(
    "To withdraw your agreement, tap Unpair This iPhone in Settings. Nothing more is sent from the app, and it deletes its copy. For what already reached Anthropic, use your Claude account's privacy settings or ask Anthropic.",
  );
  expect(html).toContain('<a href="https://www.cloudflare.com/privacypolicy/">Cloudflare</a>');
  expect(html).toContain('<a href="https://www.apple.com/legal/privacy/">Apple</a>');
  expect(html).toContain('<a href="https://www.anthropic.com/legal/privacy">Anthropic</a>');
});

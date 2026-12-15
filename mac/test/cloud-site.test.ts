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

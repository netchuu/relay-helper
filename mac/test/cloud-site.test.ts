import { expect, test } from "bun:test";
import { sitePage } from "../../cloud/src/site.ts";

test("the pages follow the reader's text size on Apple devices", async () => {
  for (const path of ["/", "/privacy", "/terms", "/support"]) {
    const html = await (sitePage(path) as Response).text();
    expect(html).toContain("html { font: -apple-system-body; }");
    // A pixel size on body would stop rem and em sizes from following it.
    expect(html).not.toMatch(/body \{[^}]*font:/);
  }
});

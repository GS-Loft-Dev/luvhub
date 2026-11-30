import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.STORAGE = "fs";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "luvhub-watch-"));
process.env.SESSION_SECRET = "s".repeat(40);

const w = await import("../src/lib/publish-watch");

afterEach(() => vi.unstubAllGlobals());

const page = (sha: string) => `<html><head><script type="module" src="/assets/index-${sha}.js"></script><script defer src="/__l5e/events.js" data-commit-sha="${sha}abc1234"></script></head></html>`;

describe("watching Publish in Lovable", () => {
  it("reads the version Lovable stamps on the published page, or the files it loads", () => {
    expect(w.siteVersion(page("aaaa"))).toBe("commit:aaaaabc1234");
    const a = w.siteVersion('<script src="/assets/index-1.js"></script>');
    expect(a).toMatch(/^files:/);
    expect(w.siteVersion('<script src="/assets/index-2.js"></script>')).not.toBe(a);
  });

  it("keeps the GitHub token encrypted", () => {
    const sealed = w.sealToken("gho_secret");
    expect(sealed).not.toContain("gho_secret");
    expect(w.openToken(sealed)).toBe("gho_secret");
  });

  it("starts the sync only when the site was published again", async () => {
    let html = page("aaaa");
    vi.stubGlobal("fetch", async () => new Response(html));
    await w.watchPublish({ repo: "acme/site", branch: "main", url: "https://acme.lovable.app/", workflow: "luvhub.yml", token: "gho_x" });
    // Setting up doesn't wait on the site: the first round reads its version.
    expect((await w.getWatch("acme/site"))?.version).toBeNull();

    const dispatched: string[] = [];
    const dispatch = async (token: string, watch: { repo: string }) => {
      dispatched.push(`${watch.repo}:${token}`);
    };
    expect((await w.checkWatches(() => undefined, dispatch)).triggered).toEqual([]);
    expect((await w.getWatch("acme/site"))?.version).toBe("commit:aaaaabc1234");

    html = page("bbbb");
    expect((await w.checkWatches(() => undefined, dispatch)).triggered).toEqual(["acme/site"]);
    expect(dispatched).toEqual(["acme/site:gho_x"]);
    expect((await w.checkWatches(() => undefined, dispatch)).triggered).toEqual([]);
  });

  it("retries a failed start next time, and stops after repeated failures", async () => {
    let html = page("cccc");
    vi.stubGlobal("fetch", async () => new Response(html));
    await w.watchPublish({ repo: "acme/fail", branch: "main", url: "https://fail.lovable.app/", workflow: "luvhub.yml", token: "t" });
    await w.checkWatches(() => undefined, async () => undefined);
    html = page("dddd");
    const failing = async () => {
      throw new Error("Bad credentials");
    };
    for (let i = 0; i < 7; i++) await w.checkWatches(() => undefined, failing);
    const watch = await w.getWatch("acme/fail");
    expect(watch?.failures).toBe(5);
    expect(watch?.lastError).toBe("Bad credentials");
    expect(watch?.version).toBe("commit:ccccabc1234");
    await w.unwatchPublish("acme/fail");
    expect(await w.getWatch("acme/fail")).toBeNull();
  });
});

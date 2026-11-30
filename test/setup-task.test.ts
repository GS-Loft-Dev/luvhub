import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";

process.env.STORAGE = "fs";
process.env.DATA_DIR = mkdtempSync(join(tmpdir(), "luvhub-setup-"));
process.env.SESSION_SECRET = "q".repeat(40);
process.env.APP_URL = "https://luvhub.example";

const setUpSync = vi.fn();
vi.mock("../src/lib/sync/setup", () => ({ setUpSync: (...a: unknown[]) => setUpSync(...a) }));

const { HttpError } = await import("../src/lib/errors");
const { createJob } = await import("../src/lib/jobs");
const { runSetupTask, setupStatus, startSetup } = await import("../src/lib/sync/setup-task");

afterEach(() => vi.unstubAllGlobals());

const model = { name: "x", label: "X", htmlLang: "it", bodyAttrs: "", headLinks: [], css: "", pages: [], modules: [], assets: [], warnings: [] };

describe("sync setup in the background", () => {
  it("hands the work over signed, then reports the result to the owner only", async () => {
    const job = await createJob("me", { kind: "url", label: "x" }, model, []);
    let sent: Record<string, unknown> = {};
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      expect(url).toBe("https://luvhub.example/.netlify/functions/setup-background");
      sent = JSON.parse(String(init.body));
      return new Response(null, { status: 202 });
    });
    const payload = { jobId: job.id, owner: "me", conn: { token: "gho_x", login: "me" }, body: { repo: "acme/site" } };
    await startSetup(payload);
    expect(await setupStatus(job.id, "me")).toEqual({ state: "running" });
    expect(await setupStatus(job.id, "someone-else")).toBeNull();

    await expect(runSetupTask({ ...payload, sig: "forged" })).rejects.toThrow("unsigned");
    await expect(runSetupTask({ ...(sent as typeof payload), body: { repo: "evil/repo" }, sig: sent.sig as string })).rejects.toThrow("unsigned");

    setUpSync.mockResolvedValueOnce({ repo: "acme/site", branch: "main", started: "push", portalId: 1, actionsUrl: "a", configUrl: "c" });
    await runSetupTask(sent as typeof payload & { sig: string });
    expect(setUpSync).toHaveBeenCalledWith(expect.objectContaining({ id: job.id }), { token: "gho_x", login: "me" }, { repo: "acme/site" });
    expect(await setupStatus(job.id, "me")).toMatchObject({ state: "ready", result: { repo: "acme/site" } });

    setUpSync.mockRejectedValueOnce(new HttpError(400, "Paste the HubSpot private app token: this repository doesn't have it yet."));
    await runSetupTask(sent as typeof payload & { sig: string });
    expect(await setupStatus(job.id, "me")).toEqual({ state: "failed", status: 400, error: "Paste the HubSpot private app token: this repository doesn't have it yet." });
  });
});

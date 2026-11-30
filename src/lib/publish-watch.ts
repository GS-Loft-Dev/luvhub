/**
 * Following Publish in Lovable without the Lovable API.
 *
 * Publishing in Lovable doesn't push to GitHub or call any webhook, so the
 * published site is watched instead: a scheduled function (Netlify) reads its
 * version every couple of minutes and, when it changes, starts the luvhub
 * workflow in the project's repository, which updates HubSpot.
 *
 * Starting a workflow needs a GitHub token: the one of whoever set up the
 * sync, kept encrypted (AES-256-GCM, key derived from SESSION_SECRET) and used
 * only to start that repository's luvhub workflow.
 */
import { createCipheriv, createDecipheriv, createHash, randomBytes } from "node:crypto";
import { config } from "./config";
import { dispatchWorkflow, GitHubError } from "./integrations/github";
import { getStore } from "./storage";

export interface PublishWatch {
  repo: string;
  branch: string;
  /** The published Lovable site. */
  url: string;
  workflow: string;
  /** Encrypted GitHub token. */
  token: string;
  /** Last version seen; null until the site answers. */
  version: string | null;
  checkedAt?: string;
  triggeredAt?: string;
  /** Consecutive failures to start the workflow; the watch stops at MAX_FAILURES. */
  failures: number;
  lastError?: string;
}

const INDEX = "watches/index.json";
const MAX_FAILURES = 5;

function key(): Buffer {
  return createHash("sha256").update(`luvhub-watch:${config.sessionSecret()}`).digest();
}

export function sealToken(token: string): string {
  const iv = randomBytes(12);
  const c = createCipheriv("aes-256-gcm", key(), iv);
  const body = Buffer.concat([c.update(token, "utf8"), c.final()]);
  return [iv, c.getAuthTag(), body].map((b) => b.toString("base64url")).join(".");
}

export function openToken(sealed: string): string {
  const [iv, tag, body] = sealed.split(".").map((p) => Buffer.from(p, "base64url"));
  const d = createDecipheriv("aes-256-gcm", key(), iv);
  d.setAuthTag(tag);
  return Buffer.concat([d.update(body), d.final()]).toString("utf8");
}

/**
 * A fingerprint of a published Lovable page: the commit Lovable stamps on it,
 * or else the hashed file names it loads (they change with every build).
 */
export function siteVersion(html: string): string {
  const sha = html.match(/data-commit-sha="([a-f0-9]{7,64})"/i)?.[1];
  if (sha) return `commit:${sha}`;
  const files = [...html.matchAll(/(?:src|href)="([^"]*\/assets\/[^"]+)"/g)].map((m) => m[1]).sort();
  return `files:${createHash("sha256").update(files.join("\n") || html).digest("hex").slice(0, 16)}`;
}

export async function fetchVersion(url: string): Promise<string | null> {
  try {
    const res = await fetch(url, { headers: { "cache-control": "no-cache" }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    return siteVersion(await res.text());
  } catch {
    return null;
  }
}

async function loadIndex(): Promise<Record<string, PublishWatch>> {
  return (await getStore().getJSON<Record<string, PublishWatch>>(INDEX)) ?? {};
}

async function saveIndex(index: Record<string, PublishWatch>): Promise<void> {
  await getStore().setJSON(INDEX, index);
}

/** Watches `url` for `repo`, starting from the version it has now. */
export async function watchPublish(opts: { repo: string; branch: string; url: string; workflow: string; token: string }): Promise<void> {
  const index = await loadIndex();
  index[opts.repo] = {
    repo: opts.repo,
    branch: opts.branch,
    url: opts.url,
    workflow: opts.workflow,
    token: sealToken(opts.token),
    // Read on the watcher's first round, so setting up never waits on the site.
    version: null,
    failures: 0,
  };
  await saveIndex(index);
}

export async function unwatchPublish(repo: string): Promise<void> {
  const index = await loadIndex();
  if (!index[repo]) return;
  delete index[repo];
  await saveIndex(index);
}

export async function getWatch(repo: string): Promise<PublishWatch | null> {
  return (await loadIndex())[repo] ?? null;
}

/**
 * One round: for each watched site whose version changed, start the workflow.
 * `dispatch` is replaceable for tests.
 */
export async function checkWatches(
  log: (s: string) => void = console.log,
  dispatch: (token: string, w: PublishWatch) => Promise<void> = (token, w) =>
    dispatchWorkflow({ token, login: "" }, w.repo, w.workflow, w.branch, { force: "false" }),
): Promise<{ checked: number; triggered: string[] }> {
  const index = await loadIndex();
  const triggered: string[] = [];
  let checked = 0;
  for (const w of Object.values(index)) {
    if (w.failures >= MAX_FAILURES) continue;
    const version = await fetchVersion(w.url);
    checked++;
    w.checkedAt = new Date().toISOString();
    if (!version || version === w.version) continue;
    if (w.version === null) {
      // First answer from the site: nothing to compare with yet.
      w.version = version;
      continue;
    }
    try {
      await dispatch(openToken(w.token), w);
      log(`luvhub: ${w.url} was published again (${version}), started the sync in ${w.repo}.`);
      w.version = version;
      w.triggeredAt = w.checkedAt;
      w.failures = 0;
      delete w.lastError;
      triggered.push(w.repo);
    } catch (e) {
      w.failures++;
      w.lastError = e instanceof GitHubError ? `GitHub ${e.status}: ${e.message}` : (e as Error).message;
      log(`luvhub: couldn't start the sync in ${w.repo}: ${w.lastError}`);
    }
  }
  if (checked) await saveIndex(index);
  return { checked, triggered };
}

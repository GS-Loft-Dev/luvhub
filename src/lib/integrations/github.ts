/**
 * GitHub client for setting up the sync: lists repositories, writes
 * luvhub.json and the workflow, stores the HubSpot token as an encrypted
 * Actions secret and starts runs.
 */
import sodium from "libsodium-wrappers";
import { config } from "../config";
import type { SessionData } from "../session";

const API = "https://api.github.com";
export const GITHUB_AUTHORIZE_URL = "https://github.com/login/oauth/authorize";
export const GITHUB_TOKEN_URL = "https://github.com/login/oauth/access_token";

export interface GitHubConnection {
  token: string;
  login: string;
}

export class GitHubError extends Error {
  constructor(public status: number, message: string) {
    super(message);
  }
}

async function api<T>(token: string, path: string, init: RequestInit = {}): Promise<T> {
  const headers = new Headers(init.headers);
  headers.set("authorization", `Bearer ${token}`);
  headers.set("accept", "application/vnd.github+json");
  headers.set("x-github-api-version", "2022-11-28");
  if (init.body) headers.set("content-type", "application/json");
  // A request to luvhub has about 30 seconds on Netlify: never wait long on one call.
  const res = await fetch(`${API}${path}`, { ...init, headers, signal: init.signal ?? AbortSignal.timeout(12_000) });
  const text = await res.text();
  if (!res.ok) {
    let message = text.slice(0, 300);
    try {
      message = (JSON.parse(text) as { message?: string }).message ?? message;
    } catch {
      // keep the raw text
    }
    const hint = res.status === 404 ? " (no access to this repository with the current GitHub login?)" : "";
    throw new GitHubError(res.status, `GitHub ${res.status}: ${message}${hint}`);
  }
  return (text ? JSON.parse(text) : {}) as T;
}

/** OAuth session first; a server-wide token (LUVHUB_GITHUB_TOKEN) as a fallback. */
export async function githubConnection(session: SessionData): Promise<GitHubConnection | null> {
  if (session.github) return { token: session.github.accessToken, login: session.github.login };
  const token = config.github.token();
  if (!token) return null;
  return { token, login: (await api<{ login: string }>(token, "/user")).login };
}

export async function githubLogin(token: string): Promise<string> {
  return (await api<{ login: string }>(token, "/user")).login;
}

export interface RepoSummary {
  fullName: string;
  owner: string;
  private: boolean;
  defaultBranch: string;
  pushedAt: string | null;
  description: string | null;
}

export interface OwnerSummary {
  login: string;
  kind: "user" | "org";
  avatarUrl: string;
  repos: number;
}

/** Repositories the user can push to, most recently pushed first, and the accounts that own them. */
export async function listRepos(conn: GitHubConnection): Promise<{ repos: RepoSummary[]; owners: OwnerSummary[] }> {
  const raw = await api<
    {
      full_name: string;
      private: boolean;
      default_branch: string;
      pushed_at: string | null;
      description: string | null;
      permissions?: { push?: boolean };
      owner: { login: string; type: string; avatar_url: string };
    }[]
  >(conn.token, "/user/repos?per_page=100&sort=pushed&affiliation=owner,collaborator,organization_member");
  const usable = raw.filter((r) => r.permissions?.push !== false);
  const owners = new Map<string, OwnerSummary>();
  for (const r of usable) {
    const o = owners.get(r.owner.login) ?? {
      login: r.owner.login,
      kind: r.owner.type === "Organization" ? "org" : "user",
      avatarUrl: r.owner.avatar_url,
      repos: 0,
    };
    o.repos++;
    owners.set(r.owner.login, o);
  }
  // The signed-in account first, then organizations by name.
  const sorted = [...owners.values()].sort((a, b) =>
    a.login === conn.login ? -1 : b.login === conn.login ? 1 : a.kind !== b.kind ? (a.kind === "user" ? -1 : 1) : a.login.localeCompare(b.login),
  );
  return {
    repos: usable.map((r) => ({
      fullName: r.full_name,
      owner: r.owner.login,
      private: r.private,
      defaultBranch: r.default_branch,
      pushedAt: r.pushed_at,
      description: r.description,
    })),
    owners: sorted,
  };
}

export function checkRepoName(repo: string): string {
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) throw new GitHubError(400, "Pick a repository like owner/name.");
  return repo;
}

export async function getRepo(conn: GitHubConnection, repo: string): Promise<{ defaultBranch: string; canPush: boolean; htmlUrl: string }> {
  const r = await api<{ default_branch: string; html_url: string; permissions?: { push?: boolean } }>(conn.token, `/repos/${checkRepoName(repo)}`);
  return { defaultBranch: r.default_branch, canPush: r.permissions?.push !== false, htmlUrl: r.html_url };
}

const encodePath = (path: string) => path.split("/").map(encodeURIComponent).join("/");

/** Current text and sha of a file, or null when it doesn't exist. */
export async function readFile(conn: GitHubConnection, repo: string, path: string, branch: string): Promise<{ text: string; sha: string } | null> {
  try {
    const f = await api<{ content: string; sha: string; encoding: string }>(
      conn.token,
      `/repos/${checkRepoName(repo)}/contents/${encodePath(path)}?ref=${encodeURIComponent(branch)}`,
    );
    return { text: Buffer.from(f.content, (f.encoding as BufferEncoding) || "base64").toString("utf8"), sha: f.sha };
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return null;
    throw e;
  }
}

/** Creates or updates a file with one commit. Returns false when the content was already the same. */
export async function writeFile(
  conn: GitHubConnection,
  repo: string,
  path: string,
  text: string,
  message: string,
  branch: string,
): Promise<boolean> {
  const current = await readFile(conn, repo, path, branch);
  if (current?.text === text) return false;
  await api(conn.token, `/repos/${checkRepoName(repo)}/contents/${encodePath(path)}`, {
    method: "PUT",
    body: JSON.stringify({ message, content: Buffer.from(text).toString("base64"), branch, ...(current ? { sha: current.sha } : {}) }),
  });
  return true;
}

export async function secretExists(conn: GitHubConnection, repo: string, name: string): Promise<boolean> {
  try {
    await api(conn.token, `/repos/${checkRepoName(repo)}/actions/secrets/${encodeURIComponent(name)}`);
    return true;
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return false;
    throw e;
  }
}

/** Encrypts a value for a repository's Actions public key (libsodium sealed box), as GitHub requires. */
export async function sealSecret(value: string, publicKeyBase64: string): Promise<string> {
  await sodium.ready;
  const key = sodium.from_base64(publicKeyBase64, sodium.base64_variants.ORIGINAL);
  return sodium.to_base64(sodium.crypto_box_seal(sodium.from_string(value), key), sodium.base64_variants.ORIGINAL);
}

export async function setSecret(conn: GitHubConnection, repo: string, name: string, value: string): Promise<void> {
  const r = checkRepoName(repo);
  const key = await api<{ key_id: string; key: string }>(conn.token, `/repos/${r}/actions/secrets/public-key`);
  await api(conn.token, `/repos/${r}/actions/secrets/${encodeURIComponent(name)}`, {
    method: "PUT",
    body: JSON.stringify({ encrypted_value: await sealSecret(value, key.key), key_id: key.key_id }),
  });
}

/** Starts a workflow_dispatch run. A workflow file pushed seconds ago can take a moment to register. */
export async function dispatchWorkflow(
  conn: GitHubConnection,
  repo: string,
  workflowFile: string,
  ref: string,
  inputs: Record<string, string> = {},
  opts: { retries?: number } = {},
): Promise<void> {
  const retries = opts.retries ?? 4;
  const path = `/repos/${checkRepoName(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/dispatches`;
  for (let attempt = 0; ; attempt++) {
    try {
      await api(conn.token, path, { method: "POST", body: JSON.stringify({ ref, inputs }) });
      return;
    } catch (e) {
      if (!(e instanceof GitHubError && e.status === 404) || attempt >= retries) throw e;
      await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
    }
  }
}

export interface SyncRun {
  id: number;
  /** queued, in_progress, completed… */
  status: string;
  /** success, failure, cancelled… once completed. */
  conclusion: string | null;
  event: string;
  createdAt: string;
  updatedAt: string;
  url: string;
  sha: string;
  /** First line of the commit that started the run (the Lovable edit). */
  message: string | null;
  actor: string | null;
}

/** Latest runs of one workflow, newest first. Empty when the workflow doesn't exist yet. */
export async function listWorkflowRuns(conn: GitHubConnection, repo: string, workflowFile: string, perPage = 20): Promise<SyncRun[]> {
  try {
    const r = await api<{
      workflow_runs: {
        id: number;
        status: string;
        conclusion: string | null;
        event: string;
        created_at: string;
        updated_at: string;
        html_url: string;
        head_sha: string;
        head_commit?: { message?: string } | null;
        actor?: { login: string } | null;
      }[];
    }>(conn.token, `/repos/${checkRepoName(repo)}/actions/workflows/${encodeURIComponent(workflowFile)}/runs?per_page=${perPage}`);
    return r.workflow_runs.map((w) => ({
      id: w.id,
      status: w.status,
      conclusion: w.conclusion,
      event: w.event,
      createdAt: w.created_at,
      updatedAt: w.updated_at,
      url: w.html_url,
      sha: w.head_sha.slice(0, 7),
      message: w.head_commit?.message?.split("\n")[0] ?? null,
      actor: w.actor?.login ?? null,
    }));
  } catch (e) {
    if (e instanceof GitHubError && e.status === 404) return [];
    throw e;
  }
}

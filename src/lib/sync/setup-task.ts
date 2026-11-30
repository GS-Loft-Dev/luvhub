/**
 * Running the sync setup where a request has too little time (Netlify, about
 * 30 seconds): the API route hands it to the `setup-background` function and
 * the dashboard asks for its status until it's done.
 */
import { createHmac, timingSafeEqual } from "node:crypto";
import { config } from "../config";
import { HttpError } from "../errors";
import type { GitHubConnection } from "../integrations/github";
import { loadJob } from "../jobs";
import { getStore } from "../storage";
import { setUpSync, type SetupBody, type SetupResult } from "./setup";

export const SETUP_FUNCTION = "setup-background";
/** Longer than a background function may run. */
const STALE_MS = 16 * 60 * 1000;

export type SetupStatus =
  | { state: "running" }
  | { state: "ready"; result: SetupResult }
  | { state: "failed"; error: string; status: number };

interface Record_ {
  owner: string;
  at: string;
  status: SetupStatus;
}

interface Payload {
  jobId: string;
  owner: string;
  conn: GitHubConnection;
  body: SetupBody;
}

const key = (jobId: string) => `jobs/${jobId}/setup.json`;

function sign(p: Payload): string {
  return createHmac("sha256", config.sessionSecret()).update(`setup:${JSON.stringify(p)}`).digest("base64url");
}

async function record(jobId: string, owner: string, status: SetupStatus): Promise<void> {
  await getStore().setJSON(key(jobId), { owner, at: new Date().toISOString(), status } satisfies Record_);
}

/** Hands the setup to the background function; the GitHub token travels signed, over HTTPS, between luvhub's own functions. */
export async function startSetup(p: Payload): Promise<void> {
  await record(p.jobId, p.owner, { state: "running" });
  const res = await fetch(`${new URL(config.appUrl()).origin}/.netlify/functions/${SETUP_FUNCTION}`, {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ ...p, sig: sign(p) }),
  });
  if (res.status !== 202 && !res.ok) {
    const error = `The setup couldn't start (HTTP ${res.status}).`;
    await record(p.jobId, p.owner, { state: "failed", error, status: 502 });
    throw new HttpError(502, error);
  }
}

/** The background function's body. */
export async function runSetupTask(raw: Payload & { sig?: string }): Promise<void> {
  const { sig, ...p } = raw;
  const want = Buffer.from(sign(p));
  const got = Buffer.from(sig ?? "");
  if (!p.jobId || !p.owner || want.length !== got.length || !timingSafeEqual(want, got)) throw new Error("Refused: unsigned setup request.");
  try {
    const job = await loadJob(p.jobId, p.owner);
    if (!job) throw new HttpError(404, "Conversion not found or expired.");
    const result = await setUpSync(job, p.conn, p.body);
    await record(p.jobId, p.owner, { state: "ready", result });
  } catch (e) {
    await record(p.jobId, p.owner, { state: "failed", error: (e as Error).message, status: e instanceof HttpError ? e.status : 500 });
  }
}

export async function setupStatus(jobId: string, owner: string): Promise<SetupStatus | null> {
  const r = await getStore().getJSON<Record_>(key(jobId)).catch(() => null);
  if (!r || r.owner !== owner) return null;
  if (r.status.state === "running" && Date.now() - Date.parse(r.at) > STALE_MS) {
    return { state: "failed", error: "The setup took too long and was stopped.", status: 504 };
  }
  return r.status;
}

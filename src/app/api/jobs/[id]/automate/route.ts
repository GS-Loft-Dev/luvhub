import { NextResponse } from "next/server";
import { runsInBackground } from "@/lib/conversion";
import { HttpError, handle } from "@/lib/http";
import { githubConnection } from "@/lib/integrations/github";
import { requireJob } from "@/lib/require-job";
import { getSession } from "@/lib/session";
import { setUpSync, type SetupBody } from "@/lib/sync/setup";
import { setupStatus, startSetup } from "@/lib/sync/setup-task";

export const dynamic = "force-dynamic";
export const maxDuration = 60;

/**
 * Sets up the GitHub Action for this conversion (see src/lib/sync/setup.ts).
 * On Netlify it runs in a background function, because a request there has
 * about 30 seconds: the answer is { pending: true } and GET tells when it's done.
 */
export const POST = handle(async (req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const job = await requireJob(ctx);
  const session = await getSession();
  const conn = await githubConnection(session);
  if (!conn) throw new HttpError(401, "Connect GitHub first.");
  const body = (await req.json()) as SetupBody;
  if (runsInBackground()) {
    await startSetup({ jobId: job.id, owner: session.sid!, conn, body });
    return NextResponse.json({ pending: true });
  }
  return NextResponse.json(await setUpSync(job, conn, body));
});

/** Where a setup started in the background stands. */
export const GET = handle(async (_req: Request, ctx: { params: Promise<{ id: string }> }) => {
  const job = await requireJob(ctx);
  const status = await setupStatus(job.id, (await getSession()).sid!);
  if (!status) throw new HttpError(404, "No sync setup started for this conversion.");
  return NextResponse.json(status);
});

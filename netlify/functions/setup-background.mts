/**
 * Netlify background function (up to 15 minutes): sets up the sync in the
 * Lovable project's repository. The API route started it through
 * src/lib/sync/setup-task.ts; the dashboard polls its status.
 */
import { runSetupTask } from "../../src/lib/sync/setup-task";

process.env.STORAGE ??= "netlify";

export default async (req: Request): Promise<Response> => {
  try {
    await runSetupTask(await req.json());
  } catch (e) {
    console.error(`[luvhub] setup: ${(e as Error).message}`);
  }
  return new Response(null, { status: 202 });
};

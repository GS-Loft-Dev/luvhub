/**
 * Netlify scheduled function: every 2 minutes, checks the published Lovable
 * sites that sync "on publish" and starts the luvhub workflow in the
 * repository of each one that was published again. See src/lib/publish-watch.ts.
 */
import { checkWatches } from "../../src/lib/publish-watch";

process.env.STORAGE ??= "netlify";

export default async (): Promise<Response> => {
  const { checked, triggered } = await checkWatches();
  return Response.json({ checked, triggered });
};

export const config = { schedule: "*/2 * * * *" };

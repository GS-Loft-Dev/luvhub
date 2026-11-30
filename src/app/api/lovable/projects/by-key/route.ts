import { NextResponse } from "next/server";
import { HttpError, handle } from "@/lib/http";
import { LovableAuthError, listProjects } from "@/lib/integrations/lovable";

export const dynamic = "force-dynamic";

/**
 * The projects a Lovable API key can see, so the sync can follow a project's
 * latest edit even when the conversion was made from its published address.
 * The key is only used for this call and never stored here.
 */
export const POST = handle(async (req: Request) => {
  const { key } = (await req.json().catch(() => ({}))) as { key?: string };
  if (!key?.trim()) throw new HttpError(400, "Paste a Lovable API key.");
  try {
    const projects = await listProjects({ kind: "key", key: key.trim() });
    return NextResponse.json({ projects: projects.map((p) => ({ id: p.id, name: p.name, isPublished: p.isPublished })) });
  } catch (e) {
    if (e instanceof LovableAuthError) throw new HttpError(400, "Lovable didn't accept that API key.");
    throw new HttpError(400, (e as Error).message);
  }
});

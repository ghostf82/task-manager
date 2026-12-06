import { NextRequest } from "next/server";

import { mcForward } from "@/lib/mc-forward";
import { getRouteUser } from "@/lib/supabase/route-handler";

export const runtime = "nodejs";
export const dynamic = "force-dynamic";

const JSON_HEADERS = {
  "Content-Type": "application/json",
  "Cache-Control": "private, no-store",
} as const;

export async function POST(req: NextRequest) {
  const { user } = await getRouteUser();
  if (!user) {
    return Response.json({ error: "auth" }, { status: 401, headers: JSON_HEADERS });
  }
  const secret = process.env.HR_LAUNCH_HS256_ODOO_TASKMANAGER;
  if (!secret) {
    return Response.json({ error: "auth" }, { status: 401, headers: JSON_HEADERS });
  }
  let body: unknown = {};
  try {
    body = await req.json();
  } catch {
    body = {};
  }
  try {
    const out = await mcForward({ slug: "odoo-taskmanager", secret, localId: user.id, body });
    return new Response(out.text, { status: out.status, headers: JSON_HEADERS });
  } catch {
    return Response.json({ error: "failed" }, { status: 500, headers: JSON_HEADERS });
  }
}

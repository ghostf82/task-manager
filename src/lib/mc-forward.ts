/* Program side: after the program has verified its own session, forward the call operation
   to the platform gateway with a short-lived token signed by the program's launch secret. */
import { createHmac } from "node:crypto";

const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");

export async function mcForward({
  slug,
  secret,
  localId,
  body,
  gateway = "https://hr-reports-staging.netlify.app/api/mc-proxy",
}: {
  slug: string;
  secret: string;
  localId: string;
  body: unknown;
  gateway?: string;
}): Promise<{ status: number; text: string }> {
  const now = Math.floor(Date.now() / 1000);
  const head = b64({ alg: "HS256", typ: "JWT" });
  const pay = b64({ iss: "hr-program", aud: "hr-mc-proxy", slug, sub: String(localId), iat: now, exp: now + 60 });
  const sig = createHmac("sha256", secret).update(`${head}.${pay}`).digest("base64url");
  const r = await fetch(gateway, {
    method: "POST",
    headers: { "content-type": "application/json", "x-mc-program": slug, authorization: `Bearer ${head}.${pay}.${sig}` },
    body: JSON.stringify(body ?? {}),
  });
  const text = await r.text();
  return { status: r.status, text };
}

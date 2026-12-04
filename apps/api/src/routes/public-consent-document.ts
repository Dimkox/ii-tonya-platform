import { createHash } from "node:crypto";
import { sql, type DrizzleDb } from "@ii-tonya/db";
import type { FastifyPluginAsync } from "fastify";

export type PublicConsentDocumentReader = (
  version: number,
  sha256: string,
) => Promise<string | null>;

export const createPublicConsentDocumentReader =
  (db: Pick<DrizzleDb, "execute">): PublicConsentDocumentReader =>
  async (version, sha256) => {
    const result = await db.execute<{ body: string }>(sql`
    select body from consent_document_versions
    where document_key = 'consent.client_messaging'
      and version = ${version}::integer and text_sha256 = ${sha256}
      and status = 'approved' and effective_at <= now()
      and encode(digest(convert_to(body, 'UTF8'), 'sha256'), 'hex') = ${sha256}
  `);
    return result.rows[0]?.body ?? null;
  };

const readingStyle = `body { margin: 0; padding: 1.5rem 1rem; color: #202124; background: #fff; font: 18px/1.6 system-ui, sans-serif; }
main { max-width: 65ch; margin: 0 auto; white-space: pre-wrap; overflow-wrap: anywhere; }`;
const styleDigest = createHash("sha256").update(readingStyle).digest("base64");
const readingPolicy = `default-src 'none'; style-src 'sha256-${styleDigest}'; base-uri 'none'; frame-ancestors 'none'; form-action 'none'`;

function prefersHtml(accept: string | undefined): boolean {
  const weights = new Map<string, number>();
  for (const range of (accept ?? "").toLowerCase().split(",")) {
    const [type, ...parameters] = range.split(";").map((part) => part.trim());
    if (!type) continue;
    const parameter = parameters.find((part) => /^q\s*=/u.test(part));
    const quality =
      parameter === undefined
        ? 1
        : Number(
            parameter.match(
              /^q\s*=\s*(0(?:\.\d{0,3})?|1(?:\.0{0,3})?)$/u,
            )?.[1] ?? 0,
          );
    weights.set(type, Math.max(weights.get(type) ?? 0, quality));
  }
  const html = weights.get("text/html") ?? 0;
  const plain =
    weights.get("text/plain") ??
    weights.get("text/*") ??
    weights.get("*/*") ??
    0;
  return html > 0 && html >= plain;
}

function readingPage(body: string): string {
  // HTML normalizes literal CRLF before parsing text nodes. Preserve CR as a character reference.
  const text = body
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;")
    .replaceAll("\r", "&#13;");
  return `<!doctype html><html lang="ru"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Согласие на информационные сообщения</title><style>${readingStyle}</style></head><body><main>${text}</main></body></html>`;
}

export const publicConsentDocumentRoutes: FastifyPluginAsync<{
  read: PublicConsentDocumentReader;
}> = async (app, { read }) => {
  app.get<{ Params: { version: string; sha256: string } }>(
    "/v1/public/consent/client-messaging/v:version/:sha256",
    async ({ params, headers }, reply) => {
      reply.header("x-content-type-options", "nosniff");
      reply.header("cache-control", "no-store");
      reply.header("vary", "Accept");
      const { version, sha256 } = params;
      if (
        !/^[1-9]\d{0,9}$/u.test(version) ||
        Number(version) > 2_147_483_647 ||
        !/^[0-9a-f]{64}$/u.test(sha256)
      ) {
        return reply.callNotFound();
      }
      const body = await read(Number(version), sha256);
      if (body === null) return reply.callNotFound();
      if (prefersHtml(headers.accept)) {
        return reply
          .header("content-security-policy", readingPolicy)
          .type("text/html; charset=utf-8")
          .send(readingPage(body));
      }
      return reply.type("text/plain; charset=utf-8").send(body);
    },
  );
};

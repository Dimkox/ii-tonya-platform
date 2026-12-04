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

export const publicConsentDocumentRoutes: FastifyPluginAsync<{
  read: PublicConsentDocumentReader;
}> = async (app, { read }) => {
  app.get<{ Params: { version: string; sha256: string } }>(
    "/v1/public/consent/client-messaging/v:version/:sha256",
    async ({ params }, reply) => {
      reply.header("x-content-type-options", "nosniff");
      reply.header("cache-control", "no-store");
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
      return reply.type("text/plain; charset=utf-8").send(body);
    },
  );
};

import {
  createCipheriv,
  createDecipheriv,
  randomBytes,
  randomUUID,
} from "node:crypto";
import { sql } from "drizzle-orm";
import type { DrizzleDb } from "@ii-tonya/db";
import { resolvePayerReceiptKeys } from "@ii-tonya/integrations";
import { createTelegramClientProofVerifier } from "./telegram-client-proof.js";

export const lmCardUrl = "https://ii-tonya.ru/v1/lm/cards";
export const cardReference = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
type Binding = { partner: string; ref: string; last4: string; bank: string };
export function createLmCardVault(
  keys: ReadonlyMap<string, Uint8Array>,
  keyId: string,
) {
  if (!keys.has(keyId)) throw Error("lm_card_keys_invalid");
  const aad = (kid: string, b: Binding) =>
    Buffer.from(
      JSON.stringify(["lm-card:v1", kid, b.partner, b.ref, b.last4, b.bank]),
    );
  return {
    seal(pan: string, b: Binding) {
      const iv = randomBytes(12);
      const cipher = createCipheriv("aes-256-gcm", keys.get(keyId)!, iv);
      cipher.setAAD(aad(keyId, b));
      const data = Buffer.concat([cipher.update(pan, "ascii"), cipher.final()]);
      return [
        keyId,
        iv.toString("base64url"),
        data.toString("base64url"),
        cipher.getAuthTag().toString("base64url"),
      ].join(".");
    },
    open(envelope: string, b: Binding) {
      const [kid, iv, data, tag] = envelope.split(".");
      if (!kid || !iv || !data || !tag || !keys.has(kid))
        throw Error("lm_card_key_unavailable");
      const cipher = createDecipheriv(
        "aes-256-gcm",
        keys.get(kid)!,
        Buffer.from(iv, "base64url"),
      );
      cipher.setAAD(aad(kid, b));
      cipher.setAuthTag(Buffer.from(tag, "base64url"));
      return Buffer.concat([
        cipher.update(Buffer.from(data, "base64url")),
        cipher.final(),
      ]).toString("ascii");
    },
  };
}
export function normalizeLmCard(value: unknown) {
  if (typeof value !== "string" || value.length > 32) return null;
  const pan = value.replace(/[ -]/gu, "");
  if (!/^[1-9][0-9]{11,18}$/u.test(pan) || /^(.)\1+$/u.test(pan)) return null;
  let sum = 0;
  for (let i = pan.length - 1, double = false; i >= 0; i--, double = !double) {
    const n = Number(pan[i]) * (double ? 2 : 1);
    sum += n > 9 ? n - 9 : n;
  }
  return sum % 10 === 0 ? pan : null;
}
export function createLmCards(
  db: DrizzleDb,
  env: NodeJS.ProcessEnv,
  promoToken: string,
  staffToken: string,
  managerIds: ReadonlySet<string>,
  botKey: string,
) {
  if (!env.LM_CARD_KEYS && !env.LM_CARD_KEY_ID) return undefined;
  if (managerIds.size !== 1 || !env.LM_CARD_KEYS || !env.LM_CARD_KEY_ID)
    throw Error("lm_card_configuration_invalid");
  const vault = createLmCardVault(
    resolvePayerReceiptKeys(env.LM_CARD_KEYS),
    env.LM_CARD_KEY_ID,
  );
  const partnerProof = createTelegramClientProofVerifier({
    botToken: promoToken,
    resolveIdentity: async (id) => id,
  });
  const staffProof = createTelegramClientProofVerifier({
    botToken: staffToken,
    resolveIdentity: async (id) => (managerIds.has(id) ? id : null),
  });
  const verify = (raw: string, staff: boolean) =>
    (staff ? staffProof : partnerProof).verify({
      identityProof: "mini:" + raw,
      expectedAudience: "ii-tonya-client",
      expectedScope: "client_session:create",
      signal: new AbortController().signal,
    });
  return {
    async execute(raw: string, body: Record<string, unknown>) {
      const op = body.op;
      if (op !== "info" && op !== "submit" && op !== "reveal") return null;
      const identity = await verify(raw, op === "reveal");
      if (!identity) return null;
      const tg = identity.userId;
      return db.transaction(async (tx) => {
        if (op === "reveal") {
          if (
            typeof body.request !== "string" ||
            !cardReference.test(body.request) ||
            Object.keys(body).length !== 2
          )
            return null;
          const access = await tx.execute<{
            partner: string;
            ref: string;
            last4: string;
            bank: string;
            envelope: string;
          }>(sql`
            select p.id::text partner,a.lm_card_id::text ref,a.lm_card_last4 last4,a.lm_card_bank bank,a.lm_card_envelope envelope
            from partners_lm_temp p join partners_lm_active a on p.id=a.partner_id join lm_payout_requests r on r.partner_id=p.id
            where p.is_current and p.bot_key=${botKey} and r.request_id=${body.request}::uuid and r.status='APPROVED_BY_ADMIN'
            and r.recipient_details_snapshot->>'card_ref'=a.lm_card_id::text for update of p,r`);
          const b = access.rows[0];
          if (!b) return null;
          const pan = vault.open(b.envelope, b);
          await tx.execute(
            sql`update lm_payout_requests set card_revealed_at=clock_timestamp(),card_revealed_by=${tg}::bigint,card_reveal_count=card_reveal_count+1 where request_id=${body.request}::uuid`,
          );
          return { pan, bank: b.bank };
        }
        await tx.execute(
          sql`select pg_advisory_xact_lock(hashtextextended(${"lm-erasure:" + tg},0))`,
        );
        const partner = await tx.execute<{
          partner: string;
          status: string;
          ref: string | null;
          bank: string | null;
          last4: string | null;
        }>(sql`
          select p.id::text partner,p.status,a.lm_card_id::text ref,a.lm_card_bank bank,a.lm_card_last4 last4 from partners_lm_temp p
          join partners_lm_active a on a.partner_id=p.id where p.tg_user_id=${tg}::bigint and p.is_current and p.bot_key=${botKey} for update of p`);
        const b = partner.rows[0];
        if (!b) return null;
        if (op === "info")
          return b.status !== "CONTRACTED"
            ? null
            : { ref: b.ref, bank: b.bank, last4: b.last4 };
        if (typeof body.final !== "boolean") return null;
        const replay = await tx.execute<{ id: string }>(
          sql`select request_id::text id from lm_payout_requests where partner_id=${b.partner}::uuid and card_submission_digest=${identity.replayDigest}`,
        );
        if (replay.rows[0]) return { request: replay.rows[0].id };
        if (b.status !== "CONTRACTED") return null;
        let ref = b.ref;
        if ("pan" in body) {
          const pan = normalizeLmCard(body.pan);
          if (
            !pan ||
            typeof body.bank !== "string" ||
            !/^[\p{L}][\p{L} .«»"'()-]{0,159}$/u.test(body.bank) ||
            Object.keys(body).length !== 4
          )
            return null;
          ref = randomUUID();
          const bank = body.bank.trim(),
            last4 = pan.slice(-4);
          const envelope = vault.seal(pan, {
            partner: b.partner,
            ref,
            bank,
            last4,
          });
          await tx.execute(
            sql`update partners_lm_active set lm_card_id=${ref}::uuid,lm_card_last4=${last4},lm_card_bank=${bank},lm_card_envelope=${envelope} where partner_id=${b.partner}::uuid`,
          );
        } else if (!ref || body.ref !== ref || Object.keys(body).length !== 3)
          return null;
        const row = await tx.execute<{ id: string | null }>(
          sql`select lm_request_payout(${tg}::bigint,jsonb_build_object('card_ref',${ref}::text),${body.final})::text id`,
        );
        const id = row.rows[0]?.id;
        if (!id) throw Error("lm_card_request_unavailable"); // roll back tentative card replacement
        await tx.execute(
          sql`update lm_payout_requests set card_submission_digest=${identity.replayDigest} where request_id=${id}::uuid`,
        );
        return { request: id };
      });
    },
  };
}
export type LmCards = NonNullable<ReturnType<typeof createLmCards>>;

import {
  createCipheriv,
  createHmac,
  createHash,
  timingSafeEqual,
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
  const keys = resolvePayerReceiptKeys(env.LM_CARD_KEYS),
    keyId = env.LM_CARD_KEY_ID;
  const vault = createLmCardVault(keys, keyId);
  const ticketKey = createHmac("sha256", keys.get(keyId)!)
    .update("ii-tonya-lm-card-launch:v1")
    .digest();
  const sign = (
    actor: string,
    purpose: string,
    expiry: string,
    nonce: string,
  ) =>
    createHmac("sha256", ticketKey)
      .update(JSON.stringify([botKey, actor, purpose, expiry, nonce]))
      .digest("base64url");
  function link(actor: string, purpose: string) {
    const expiry = String(Math.floor(Date.now() / 1000) + 900),
      nonce = randomBytes(16).toString("base64url");
    const u = new URL(lmCardUrl);
    if (purpose === "final" || purpose === "payout")
      u.searchParams.set("final", purpose === "final" ? "1" : "0");
    else u.searchParams.set("request", purpose);
    u.searchParams.set(
      "t",
      [expiry, nonce, sign(actor, purpose, expiry, nonce)].join("."),
    );
    return u.href;
  }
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
    partnerLink: (actor: string, final: boolean) =>
      link(actor, final ? "final" : "payout"),
    staffLink: (actor: string, id: string) => link(actor, id),
    async handleRequest(
      raw: string,
      ticket: string,
      body: Record<string, unknown>,
    ) {
      const op = body.op;
      if (op !== "info" && op !== "submit" && op !== "reveal") return null;
      const identity = await verify(raw, op === "reveal");
      if (!identity) return null;
      const tg = identity.userId;
      const params = new URLSearchParams(raw);
      if (
        params.has("chat") ||
        params.has("receiver") ||
        (params.has("chat_type") &&
          params.get("chat_type") !== "private" &&
          params.get("chat_type") !== "sender")
      )
        return null;
      const match =
        /^(\d{10})\.([A-Za-z0-9_-]{22})\.([A-Za-z0-9_-]{43})$/u.exec(ticket);
      if (!match || Number(match[1]) <= Date.now() / 1000) return null;
      const purpose =
        op === "reveal"
          ? String(body.request)
          : body.final === true
            ? "final"
            : "payout";
      const mac = sign(tg, purpose, match[1]!, match[2]!);
      if (!timingSafeEqual(Buffer.from(mac), Buffer.from(match[3]!)))
        return null;
      const submissionDigest = createHash("sha256")
        .update(ticket)
        .digest("hex");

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
            select p.id::text partner,r.recipient_details_snapshot->>'card_ref' ref,r.recipient_details_snapshot->>'last4' last4,r.recipient_details_snapshot->>'bank' bank,r.card_envelope envelope
            from partners_lm_temp p join partners_lm_active a on p.id=a.partner_id join lm_payout_requests r on r.partner_id=p.id
            where p.is_current and p.bot_key=${botKey} and r.request_id=${body.request}::uuid and r.status='APPROVED_BY_ADMIN'
            and r.card_envelope IS NOT NULL for update of p,r`);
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
        const locked = await tx.execute<{
          partner: string;
          status: string;
        }>(sql`
          select id::text partner,status from partners_lm_temp where tg_user_id=${tg}::bigint and is_current and bot_key=${botKey} for update`);
        const current = locked.rows[0];
        if (!current) return null;
        const previous = await tx.execute<{
          ref: string;
          last4: string;
          bank: string;
          envelope: string;
        }>(sql`
          select details->>'card_ref' ref, details->>'bank' bank,details->>'last4' last4,envelope from (
            select recipient_details_snapshot details,card_envelope envelope from lm_payout_requests
            where partner_id=${current.partner}::uuid and status='PAID' order by processed_at desc,request_id desc limit 1
          ) paid where envelope is not null`);
        const b = {
          ...current,
          ref: null,
          last4: null,
          bank: null,
          envelope: null,
          ...previous.rows[0],
        };
        if (op === "info")
          return b.status !== "CONTRACTED"
            ? null
            : { ref: b.ref, bank: b.bank, last4: b.last4 };
        if (typeof body.final !== "boolean") return null;
        const replay = await tx.execute<{ id: string }>(
          sql`select request_id::text id from lm_payout_requests where partner_id=${b.partner}::uuid and card_submission_digest=${submissionDigest}`,
        );
        if (replay.rows[0]) return { request: replay.rows[0].id };
        if (b.status !== "CONTRACTED") return null;
        const stageCard = (
          id: string,
          bank: string,
          last4: string,
          envelope: string,
        ) =>
          tx.execute(
            sql`update partners_lm_active set lm_card_id=${id}::uuid,lm_card_last4=${last4},lm_card_bank=${bank},lm_card_envelope=${envelope} where partner_id=${b.partner}::uuid`,
          );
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
          await stageCard(ref, bank, last4, envelope);
        } else {
          if (
            !ref ||
            body.ref !== ref ||
            !b.envelope ||
            !b.bank ||
            !b.last4 ||
            Object.keys(body).length !== 3
          )
            return null;
          await stageCard(ref, b.bank, b.last4, b.envelope);
        }
        const row = await tx.execute<{ id: string | null }>(
          sql`select lm_request_payout(${tg}::bigint,jsonb_build_object('card_ref',${ref}::text),${body.final})::text id`,
        );
        const id = row.rows[0]?.id;
        if (!id) throw Error("lm_card_request_unavailable"); // roll back tentative card replacement
        await tx.execute(
          sql`update lm_payout_requests set card_submission_digest=${submissionDigest} where request_id=${id}::uuid`,
        );
        return { request: id };
      });
    },
  };
}
export type LmCards = NonNullable<ReturnType<typeof createLmCards>>;

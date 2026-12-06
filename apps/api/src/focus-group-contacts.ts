import { sql } from "drizzle-orm";
import {
  captureClientConsentAuthority,
  lockClientConsentSubject,
  originalClientConsentSql,
  type DrizzleDb,
} from "@ii-tonya/db";
import type { FocusGroupContactKind } from "./focus-group-contact-text.js";
import { sendFocusGroupContact } from "./focus-group-contact-delivery.js";

type Tx = Pick<DrizzleDb, "execute">;
type Scope = { botKey: string; messagingConsentPolicyVersion: string };
type Recipient = { user_id: string; telegram_id: string };
type Lead = {
  member_id: string;
  participant: string;
  kind: FocusGroupContactKind;
  niche: string | null;
};

async function lockPrivateSubject(tx: Tx, scope: Scope, chat: string) {
  const subject = await tx.execute<{
    user_id: string;
  }>(sql`select c.user_id from channel_identities c
    where c.provider='telegram' and c.bot_key=${scope.botKey} and c.external_id=${chat}
    and c.external_chat_id=c.external_id and c.status='active'`);
  const id = subject.rows[0]?.user_id;
  if (id) await lockClientConsentSubject(tx, id);
}

async function organicIdentity(tx: Tx, scope: Scope, chat: string) {
  const match = await tx.execute<Recipient>(
    sql`select user_id,telegram_id from fg_organic_offer_recipients(${scope.botKey},clock_timestamp()) where telegram_id=${chat}`,
  );
  const target = match.rows[0];
  if (!target) return undefined;
  await lockClientConsentSubject(tx, target.user_id);
  const consent = await captureClientConsentAuthority(tx, {
    subjectId: target.user_id,
    botKey: scope.botKey,
    chatId: chat,
    externalUserId: chat,
    messagingPolicyVersion: scope.messagingConsentPolicyVersion,
  });
  if (!consent) return undefined;
  // Consent/identity may have changed while waiting for the canonical subject lock.
  const current = await tx.execute<Recipient>(
    sql`select user_id,telegram_id from fg_organic_offer_recipients(${scope.botKey},clock_timestamp()) where user_id=${target.user_id}::uuid and telegram_id=${chat}`,
  );
  return current.rows[0];
}

export async function enterFocusGroupOffer(
  db: DrizzleDb,
  scope: Scope,
  chat: string,
  code: string | null,
) {
  const denied = new Error("organic_offer_not_eligible");
  try {
    return await db.transaction(async (tx) => {
      await lockPrivateSubject(tx, scope, chat);
      const eligible = await organicIdentity(tx, scope, chat);
      const row = await tx.execute<{ source: string | null }>(
        sql`select fg_enter_offer_by_code(${scope.botKey},${chat}::bigint,${code}::text) as source`,
      );
      const source = row.rows[0]?.source ?? null;
      if (source === "SELF_SERVICE" && !eligible) throw denied;
      return source;
    });
  } catch (error) {
    if (error === denied) return null;
    throw error;
  }
}

export async function hasFocusGroupInterest(
  db: Tx,
  scope: Scope,
  chat: string,
) {
  const interest =
    await db.execute(sql`select 1 from focus_group_consultations l join focus_group_members m on m.id=l.member_id
    where m.bot_key=${scope.botKey} and m.telegram_user_id=${chat}::bigint and m.source_type='SELF_SERVICE'
      and l.kind='fg_interest_self_service' and m.declined_at is null`);
  return interest.rows.length > 0;
}

export async function focusGroupPartnerName(
  db: DrizzleDb,
  scope: Scope,
  chat: string,
) {
  const match = await db.execute<{
    name: string;
  }>(sql`select coalesce(mc.public_name, p.public_payload->>'displayName') as name
    from focus_group_members m
    left join focus_group_sales_managers sales on sales.id=m.sales_manager_id and sales.bot_key=m.bot_key
    left join focus_group_manager_contracts mc on mc.manager_id=sales.id and mc.public_name_approved
    left join partners_lm_temp lm on lm.id=m.lead_manager_id and lm.bot_key=m.bot_key
    left join channel_identities c on c.provider='telegram' and c.bot_key=m.bot_key and c.status='active'
      and c.external_id=coalesce(sales.telegram_user_id,lm.tg_user_id)::text and c.external_chat_id=c.external_id
    left join users u on u.id=c.user_id and u.active
    left join experts_published p on p.user_id=u.id and p.active
    where m.bot_key=${scope.botKey} and m.telegram_user_id=${chat}::bigint order by p.created_at desc,p.expert_id limit 1`);
  return match.rows[0]?.name ?? null;
}

export async function declineFocusGroupOffer(
  db: DrizzleDb,
  scope: Scope,
  chat: string,
) {
  return db.transaction(async (tx) => {
    await lockPrivateSubject(tx, scope, chat);
    // The timer does not create membership or supersede a later partner code.
    const offered =
      await tx.execute(sql`select 1 from focus_group_organic_offers o
      join channel_identities c on c.user_id=o.user_id and c.bot_key=o.bot_key
      where o.bot_key=${scope.botKey} and c.provider='telegram' and c.status='active'
        and c.external_chat_id=c.external_id and c.external_id=${chat}`);
    if (offered.rows.length)
      await tx.execute(
        sql`select fg_enter_offer(${scope.botKey},${chat}::bigint,null)`,
      );
    const out = await tx.execute<{ waiting: boolean }>(
      sql`select fg_decline_offer(${scope.botKey},${chat}::bigint) as waiting`,
    );
    return out.rows[0]?.waiting === true;
  });
}

// Ingress already binds the private chat, user and callback message to this exact promo bot.
function contactAllowed(scope: Scope) {
  return sql`m.bot_key=${scope.botKey} and fg_offer_open(clock_timestamp()) and m.declined_at is null
    and m.enrollment_closed_at is null and not exists(select 1 from focus_group_payment_intents p where p.member_id=m.id and p.captured_at is not null)
    and not exists(select 1 from channel_identities c join users u on u.id=c.user_id left join expert_promo_funnel_state f on f.user_id=c.user_id
      where c.bot_key=m.bot_key and c.provider='telegram' and c.external_id=m.telegram_user_id::text and (not u.active or c.status<>'active' or f.opt_out_ref))`;
}

export async function requestFocusGroupContact(
  db: DrizzleDb,
  scope: Scope,
  chat: string,
  kind: FocusGroupContactKind,
) {
  return db.transaction(async (tx) => {
    await lockPrivateSubject(tx, scope, chat);
    if (kind === "fg_interest_self_service") {
      const target = await organicIdentity(tx, scope, chat);
      if (!target) return false;
      const seen =
        await tx.execute(sql`select 1 where exists(select 1 from focus_group_organic_offers where bot_key=${scope.botKey} and user_id=${target.user_id}::uuid)
        or exists(select 1 from focus_group_members where bot_key=${scope.botKey} and telegram_user_id=${chat}::bigint and source_type='SELF_SERVICE')`);
      if (!seen.rows.length) return false;
      await tx.execute(
        sql`select fg_enter_offer(${scope.botKey},${chat}::bigint,null)`,
      );
    }
    const row = await tx.execute<{
      id: string;
    }>(sql`select m.id from focus_group_members m
      where ${contactAllowed(scope)} and m.telegram_user_id=${chat}::bigint
        and ((m.source_type='SELF_SERVICE')=(${kind}::text='fg_interest_self_service'))
      for update of m`);
    const id = row.rows[0]?.id;
    if (!id) return false;
    await tx.execute(
      sql`insert into focus_group_consultations(member_id,kind) values (${id}::uuid,${kind}) on conflict(member_id) do nothing`,
    );
    return true;
  });
}

export async function drainFocusGroupContacts(
  db: DrizzleDb,
  scope: Scope,
  promoToken: string,
  staffToken: string,
  manager: string,
) {
  // Commit the attempt before sending. A delivery without a definitive response is not replayed.
  const offers = await db.execute<Recipient>(sql`with next as (
    select r.user_id,r.telegram_id from fg_organic_offer_recipients(${scope.botKey},clock_timestamp()) r
    left join focus_group_organic_offers o on o.user_id=r.user_id and o.bot_key=${scope.botKey}
    where (o.user_id is null or o.retry_at<=clock_timestamp())
      and not exists(select 1 from focus_group_consultations l join focus_group_members m on m.id=l.member_id where m.bot_key=${scope.botKey} and m.telegram_user_id::text=r.telegram_id)
    order by r.user_id limit 1
  ), claimed as (
    insert into focus_group_organic_offers(bot_key,user_id,attempted_at)
      select ${scope.botKey},user_id,clock_timestamp() from next
    on conflict(bot_key,user_id) do update set attempted_at=clock_timestamp(),retry_at=null
      where focus_group_organic_offers.retry_at<=clock_timestamp() and focus_group_organic_offers.delivered_at is null returning user_id
  ) select next.* from next join claimed using(user_id)`);
  const offer = offers.rows[0];
  if (offer)
    await db.transaction(async (tx) => {
      const target = await organicIdentity(tx, scope, offer.telegram_id);
      if (target?.user_id !== offer.user_id) return;
      const outcome = await sendFocusGroupContact(
        promoToken,
        offer.telegram_id,
        { kind: "offer" },
      );
      const key = sql`bot_key=${scope.botKey} and user_id=${offer.user_id}::uuid`;
      if (outcome.status === "delivered")
        await tx.execute(
          sql`update focus_group_organic_offers set delivered_at=clock_timestamp() where ${key}`,
        );
      if (outcome.status === "retry")
        await tx.execute(
          sql`update focus_group_organic_offers set retry_at=clock_timestamp()+make_interval(secs=>${outcome.seconds}) where ${key}`,
        );
    });
  const state = contactAllowed(scope);
  const claimed = await db.execute<
    Pick<Lead, "member_id" | "kind" | "participant">
  >(sql`with next as (
    select l.member_id,l.kind,m.telegram_user_id::text as participant from focus_group_consultations l join focus_group_members m on m.id=l.member_id
    where ${state} and l.delivered_at is null and (l.attempted_at is null or l.retry_at<=clock_timestamp())
    order by l.requested_at,l.member_id limit 1 for update of l skip locked
  ) update focus_group_consultations l set attempted_at=clock_timestamp(),retry_at=null from next where l.member_id=next.member_id returning l.member_id,l.kind,next.participant`);
  const claim = claimed.rows[0];
  if (!claim) return;
  const id = claim.member_id;
  await db.transaction(async (tx) => {
    await lockPrivateSubject(tx, scope, claim.participant);
    if (
      claim.kind === "fg_interest_self_service" &&
      !(await organicIdentity(tx, scope, claim.participant))
    )
      return;
    const result =
      await tx.execute<Lead>(sql`select l.member_id,l.kind,m.telegram_user_id::text as participant,
      (select nullif(btrim(a.target_category),'') from residents_applications a join channel_identities c on c.id=a.channel_identity_id and c.user_id=a.user_id
       where a.bot_key=m.bot_key and a.telegram_user_id=m.telegram_user_id::text and a.chat_id=a.telegram_user_id and c.status='active' order by a.updated_at desc,a.id limit 1) as niche
      from focus_group_consultations l join focus_group_members m on m.id=l.member_id where l.member_id=${id}::uuid and ${state} for update of m`);
    const lead = result.rows[0];
    if (!lead) return;
    const outcome = await sendFocusGroupContact(staffToken, manager, {
      kind: lead.kind,
      participant: lead.participant,
      niche: lead.niche,
    });
    if (outcome.status === "delivered")
      await tx.execute(
        sql`update focus_group_consultations set delivered_at=clock_timestamp() where member_id=${id}::uuid`,
      );
    if (outcome.status === "retry")
      await tx.execute(
        sql`update focus_group_consultations set retry_at=clock_timestamp()+make_interval(secs=>${outcome.seconds}) where member_id=${id}::uuid`,
      );
  });
}

export async function listFocusGroupConsultations(
  db: Tx,
  botKey: string,
  after: string | null,
  messagingPolicyVersion: string,
) {
  const page = await db.execute<{
    member_id: string;
    participant: string;
    kind: FocusGroupContactKind;
  }>(sql`
    select l.member_id,l.kind,m.telegram_user_id::text as participant
    from focus_group_consultations l join focus_group_members m on m.id=l.member_id
    where m.bot_key=${botKey} and m.declined_at is null and (${after}::uuid is null or l.member_id>${after}::uuid)
      and not exists(select 1 from focus_group_payment_intents p where p.member_id=m.id and p.captured_at is not null)
      and not exists(select 1 from channel_identities c join users u on u.id=c.user_id
        left join expert_promo_funnel_state f on f.user_id=c.user_id where c.bot_key=m.bot_key and c.provider='telegram'
        and c.external_id=m.telegram_user_id::text and (not u.active or c.status<>'active' or f.opt_out_ref))
      and (l.kind='fg_question_manager' or exists(
        select 1 from channel_identities ci join users recipient on recipient.id=ci.user_id and recipient.active
        cross join lateral (${originalClientConsentSql(sql`ci.user_id`, "client_messaging")}) authority
        where ci.provider='telegram' and ci.bot_key=m.bot_key and ci.status='active'
          and ci.external_id=m.telegram_user_id::text and ci.external_chat_id=ci.external_id
          and authority."policyVersion"=${messagingPolicyVersion}))
    order by l.member_id limit 11`);
  if (!page.rows.length)
    return "Обращений по фокус-группе на этой странице нет.";
  const visible = page.rows.slice(0, 10);
  const lines = visible.map(
    (r) =>
      (r.kind === "fg_interest_self_service"
        ? "Хочу в фокус-группу"
        : "Вопрос менеджеру") +
      " · User ID: " +
      r.participant,
  );
  if (page.rows.length > visible.length)
    lines.push("Дальше: /fg_leads " + visible[visible.length - 1]!.member_id);
  return lines.join("\n");
}

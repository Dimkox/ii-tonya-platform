import {
  declineFocusGroupOffer,
  enterFocusGroupOffer,
  focusGroupPartnerName,
  hasFocusGroupInterest,
  requestFocusGroupContact,
} from "./focus-group-contacts.js";
import { focusGroupCheckoutForBot } from "./focus-group-checkout.js";
import { receiptPrompt } from "./focus-group-receipt-prompt.js";
import {
  unavailablePromoSupport,
  type SupportHandler,
} from "./promo-support.js";
import { createLmPromo } from "./lm-promo.js";
import { focusGroupInvitation } from "./focus-group-invitation.js";
import { salesManagerRegistration } from "./focus-group-registration.js";
import { sql } from "drizzle-orm";
import type { LmInput } from "./lm-promo-dialog.js";
import { createEarlyBirdReadOnlyStatus } from "./expert-early-bird-readonly-status.js";
import { isInitializedEarlyBirdGatewayService } from "./expert-early-bird-runtime-composition.js";
import type { PayerReceiptVault } from "@ii-tonya/integrations";
import {
  createResidentVerificationService,
  createExpertSeparatedSalesService,
  createExpertApplicantService,
} from "@ii-tonya/application";
import {
  assertExpertApplicantConfig,
  type RuntimeConfig,
} from "@ii-tonya/config";
import {
  PostgresEarlyBirdPaidStatus,
  PostgresExpertPromoFunnelRepository,
  PostgresExpertPromoRepository,
  PostgresExpertSeparatedSalesRepository,
  PostgresResidentVerificationRepository,
  PostgresResidentPrivateJobsRepository,
  PostgresExpertPersonalOfferRepository,
  type DrizzleDb,
} from "@ii-tonya/db";
import { createPromoCallbackAcknowledgement } from "./expert-promo-callback.js";
import type { ExpertApplicantTelegramCapability } from "./routes/expert-applicant-telegram.js";
export function assertExpertApplicantCapability(
  config: RuntimeConfig,
  capability: ExpertApplicantTelegramCapability | undefined,
  nowMs: number = Date.now(),
): void {
  assertExpertApplicantConfig(config);
  // Only a concrete gateway-backed authority that completed authenticated startup
  // readiness permits wave routing; an arbitrary feature boolean is insufficient.
  if (
    config.launchPhase?.configuredPhase === "WAVE_1_EARLY_BIRD" &&
    (!Number.isSafeInteger(nowMs) ||
      !Number.isSafeInteger(config.launchPhase.clientStartMs) ||
      nowMs < config.launchPhase.clientStartMs) &&
    !(
      capability?.earlyBirdEnabled === true &&
      isInitializedEarlyBirdGatewayService(capability.earlyBirdAuthority)
    )
  )
    throw new Error("early_bird_capability_required");
  if (
    capability &&
    (capability.separatedSalesEnabled === true) !==
      (config.features.expertSeparatedSales === true)
  )
    throw new Error("expert_applicant_capability_required");
  if (
    capability?.verificationFormEnabled === true &&
    config.features.expertVerificationForm !== true
  )
    throw new Error("expert_applicant_capability_required");
  if (config.features.expertApplicant !== true) return;
  const scope = config.expertApplicant!;
  if (
    !capability ||
    (config.features.expertVerificationForm === true) !==
      (capability.verificationFormEnabled === true) ||
    capability.botId !== scope.botId ||
    capability.botKey !== scope.botKey ||
    capability.webhookSecret !== scope.webhookSecret ||
    typeof capability.service?.handle !== "function"
  )
    throw new Error("expert_applicant_capability_required");
}
export function createExpertApplicantComposition(
  db: DrizzleDb,
  config: RuntimeConfig,
  capabilities?: {
    support?: SupportHandler;
    focusGroupCheckout?: Parameters<typeof focusGroupCheckoutForBot>[2];
    cardFormLink?: (tg: string, final: boolean) => string;
    receipt?: { vault: PayerReceiptVault; retentionDays: number };
    checkout?: Parameters<
      typeof createExpertSeparatedSalesService
    >[0]["checkout"];
    wave?: Parameters<typeof createExpertSeparatedSalesService>[0]["wave"];
  },
): ExpertApplicantTelegramCapability | undefined {
  assertExpertApplicantConfig(config);
  if (config.features.expertApplicant !== true) return undefined;
  const scope = config.expertApplicant!;
  const focusCheckout =
    scope.focusGroupEnabled && capabilities?.focusGroupCheckout
      ? focusGroupCheckoutForBot(
          db,
          scope.botKey,
          capabilities.focusGroupCheckout,
        )
      : undefined;
  const installmentDue = async (chat: string) => {
    const due =
      await db.execute(sql`select 1 from focus_group_pending_installments d
      join focus_group_members m on m.id=d.member_id join focus_group_quota_assignments a on a.member_id=m.id
      where d.bot_key=${scope.botKey} and d.telegram_user_id=${chat}::bigint and m.declined_at is null
        and a.annulled_at is null and a.refunded_at is null and clock_timestamp() <= d.deadline + interval '72 hours'`);
    return due.rows.length > 0;
  };
  const sales = new PostgresExpertSeparatedSalesRepository(db, scope);
  const promoFunnel =
    scope.waitlistV4Enabled && scope.guideFileId
      ? new PostgresExpertPromoFunnelRepository(db, scope)
      : undefined;
  const privateDocuments = config.features.residentPrivateJobs
    ? new PostgresResidentPrivateJobsRepository(db, scope)
    : undefined;
  return {
    support: capabilities?.support ?? unavailablePromoSupport,
    ...(focusCheckout
      ? {
          installmentDue,
        }
      : {}),
    ...(scope.waitlistLmEnabled
      ? {
          leadManager: createLmPromo(
            db,
            scope.waitlistLmContractUrl,
            capabilities?.cardFormLink,
          ),
        }
      : {}),
    ...(scope.focusGroupEnabled
      ? {
          focusGroup: async (input: LmInput) => {
            if (focusCheckout && input.receiptReply) {
              const choice = input.receiptReply;
              const email = input.text.trim();
              if (
                email.length > 254 ||
                !/^[^\s@<>]{1,64}@[^\s@<>]+\.[^\s@<>]+$/u.test(email)
              )
                return {
                  kind: "message" as const,
                  text: receiptPrompt(choice),
                  promptEmail: true as const,
                  buttons: [],
                };
              const part = choice === "second" ? 2 : 1,
                plan = choice === "full" ? "full" : "split";
              const pending = await db.execute<{
                provider_payment_id: string | null;
              }>(sql`select p.provider_payment_id from focus_group_members m
                join focus_group_payment_intents p on p.member_id=m.id
                join focus_group_quota_assignments a on a.member_id=m.id
                where m.bot_key=${scope.botKey} and m.telegram_user_id=${input.telegramUserId}::bigint
                  and p.plan=${plan} and p.installment=${part} and p.captured_at is null and p.expires_at>clock_timestamp()
                  and (p.installment=2 or a.dispatched_at is not null or a.held_until>clock_timestamp())
                  and a.annulled_at is null and a.refunded_at is null and m.declined_at is null`);
              if (!pending.rows.length)
                return {
                  kind: "message" as const,
                  text: "Этот запрос уже закрыт или бронь истекла. Чтобы посмотреть актуальное предложение, отправьте /start.",
                  buttons: [],
                };
              if (pending.rows[0]?.provider_payment_id)
                return {
                  kind: "message" as const,
                  text: "Адрес для чека по этому платежу уже передан в ЮKassa. Чтобы снова открыть ссылку на оплату, нажмите кнопку ниже.",
                  buttons: [
                    [
                      {
                        text: "Перейти к оплате",
                        callback_data: "fg:pay:" + choice,
                      },
                    ],
                  ],
                };
              return focusCheckout(input)(plan, part, email);
            }
            if (
              focusCheckout &&
              (input.text.trim() === "/start" ||
                input.callbackData === "fg:categories")
            ) {
              if (await installmentDue(input.telegramUserId))
                return {
                  kind: "message" as const,
                  text: "Первый взнос получен. Осталось внести 25 000 ₽ в течение трёх недель после первого платежа.",
                  buttons: [
                    [
                      {
                        text: "Доплатить 25 000 ₽",
                        callback_data: "fg:pay:second",
                      },
                    ],
                  ],
                };
            }
            if (input.callbackData === "fg:profile:start") {
              const result = await db.execute<{ allowed: boolean }>(
                sql`select exists(select 1 from channel_identities c where
                  c.bot_key = ${scope.botKey} and c.provider = 'telegram' and c.status = 'active'
                  and c.external_id = ${input.telegramUserId} and c.external_chat_id = c.external_id
                  and fg_has_interview_access(c.user_id, c.bot_key)) as allowed`,
              );
              return result.rows[0]?.allowed
                ? { kind: "continue" as const, text: "/work_handoff" }
                : {
                    kind: "message" as const,
                    text: "Запуск анкеты пока недоступен. Обратитесь к Татьяне.",
                    buttons: [],
                  };
            }
            return (
              (await salesManagerRegistration(
                input.text,
                input.callbackData,
                async () => {
                  const rows = await db.execute<{ code: string | null }>(
                    sql`select fg_register_sales_manager_short(${scope.botKey}, ${input.telegramUserId}::bigint) as code`,
                  );
                  return rows.rows[0]!.code;
                },
                async () => {
                  const result = await db.execute<{
                    orders: number;
                    rubles: string;
                  }>(
                    sql`select count(c.member_id)::integer as orders,
                      (coalesce(sum(c.commission_minor),0) / 100)::bigint::text as rubles
                    from focus_group_sales_managers m
                    left join focus_group_outstanding_commissions c on c.sales_manager_id = m.id
                    where m.bot_key = ${scope.botKey} and m.telegram_user_id = ${input.telegramUserId}::bigint
                    group by m.id`,
                  );
                  return result.rows[0];
                },
              )) ??
              focusGroupInvitation(
                input.text,
                input.callbackData,
                (code) =>
                  enterFocusGroupOffer(db, scope, input.telegramUserId, code),
                focusCheckout?.(input),
                () => declineFocusGroupOffer(db, scope, input.telegramUserId),
                (kind) =>
                  requestFocusGroupContact(
                    db,
                    scope,
                    input.telegramUserId,
                    kind,
                  ),
                () => focusGroupPartnerName(db, scope, input.telegramUserId),
                () => hasFocusGroupInterest(db, scope, input.telegramUserId),
                async (label) => {
                  const result = await db.execute<{
                    saved: boolean;
                  }>(sql`select fg_assign_quota(m.bot_key,m.telegram_user_id,${label},m.telegram_user_id) as saved
                    from focus_group_members m where m.bot_key=${scope.botKey} and m.telegram_user_id=${input.telegramUserId}::bigint and m.declined_at is null
                    and m.enrollment_closed_at is null and fg_offer_open(clock_timestamp())
                    and not exists(select 1 from focus_group_payment_intents p where p.member_id=m.id and p.captured_at is not null)
                    and not exists(select 1 from focus_group_quota_legacy l where l.member_id=m.id)`);
                  return result.rows[0]?.saved === true;
                },
              )
            );
          },
        }
      : {}),
    separatedSalesEnabled: config.features.expertSeparatedSales === true,
    earlyBirdEnabled:
      config.features.expertSeparatedSales === true &&
      capabilities?.wave !== undefined,
    ...(isInitializedEarlyBirdGatewayService(capabilities?.wave)
      ? { earlyBirdAuthority: capabilities!.wave }
      : {}),
    verificationFormEnabled: config.features.expertVerificationForm === true,
    botId: scope.botId,
    botKey: scope.botKey,
    webhookSecret: scope.webhookSecret,
    ...(scope.botToken
      ? {
          acknowledgeCallback: createPromoCallbackAcknowledgement({
            botToken: scope.botToken,
          }),
        }
      : {}),
    service: createExpertApplicantService({
      enabled: true,
      faq: true,
      ...(promoFunnel
        ? {
            requestOfferedGuide: (input) =>
              promoFunnel.requestOfferedGuide(input),
          }
        : {}),
      ...(scope.waitlistV4Enabled
        ? {
            waitlistV4: {
              channelUrl:
                scope.telegramChannelUrl ??
                "https://t.me/ii_tonya_experts_promo",
              ...(scope.waitlistPrivacyUrl
                ? { privacyUrl: scope.waitlistPrivacyUrl }
                : {}),
            },
          }
        : {}),
      ...(config.features.expertSeparatedSales === true
        ? {
            separatedSales: createExpertSeparatedSalesService({
              repository: sales,
              paidStatus: createEarlyBirdReadOnlyStatus(
                new PostgresEarlyBirdPaidStatus(db, scope),
              ),
              ...(capabilities?.wave
                ? {
                    wave: capabilities.wave,
                    waveForm: createResidentVerificationService({
                      ...(privateDocuments ? { privateDocuments } : {}),
                      enabled: true,
                      salesFirst: true,
                      wavePaymentFlow: true,
                      repository: new PostgresResidentVerificationRepository(
                        db,
                        { ...scope, earlyBirdForm: true },
                      ),
                    }),
                  }
                : {}),
              ...(capabilities?.receipt
                ? {
                    captureReceipt: (input) =>
                      sales.captureReceipt(
                        input,
                        capabilities.receipt!.vault,
                        capabilities.receipt!.retentionDays,
                      ),
                  }
                : {}),
              ...(capabilities?.checkout
                ? { checkout: capabilities.checkout }
                : {}),
              form: createResidentVerificationService({
                ...(privateDocuments ? { privateDocuments } : {}),
                enabled: true,
                salesFirst: true,
                repository: new PostgresResidentVerificationRepository(
                  db,
                  scope,
                ),
              }),
            }),
          }
        : {}),
      ...(config.features.expertVerificationForm === true
        ? {
            verificationForm: createResidentVerificationService({
              ...(privateDocuments ? { privateDocuments } : {}),
              enabled: true,
              repository: new PostgresResidentVerificationRepository(db, {
                botId: scope.botId,
                botKey: scope.botKey,
                messagingConsentPolicyVersion:
                  scope.messagingConsentPolicyVersion,
              }),
            }),
          }
        : {}),
      personalOffers: new PostgresExpertPersonalOfferRepository(db, {
        workBotId: config.expertCard?.workBotId ?? "unconfigured",
        workBotKey: config.expertCard?.workBotKey ?? "unconfigured",
        promoBotId: scope.botId,
        promoBotKey: scope.botKey,
        promoConsentPolicyVersion: scope.messagingConsentPolicyVersion,
        messagingConsentPolicyVersion: scope.messagingConsentPolicyVersion,
      }),
      repository: new PostgresExpertPromoRepository(db, {
        separatedSalesEnabled: config.features.expertSeparatedSales === true,
        messagingConsentPolicyVersion: scope.messagingConsentPolicyVersion,
        verificationFormEnabled:
          config.features.expertVerificationForm === true,
      }),
    }),
  };
}

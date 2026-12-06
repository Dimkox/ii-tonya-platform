import {
  declineFocusGroupOffer,
  enterFocusGroupOffer,
  focusGroupPartnerName,
  hasFocusGroupInterest,
  requestFocusGroupContact,
} from "./focus-group-contacts.js";
import { focusGroupCheckoutForBot } from "./focus-group-checkout.js";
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

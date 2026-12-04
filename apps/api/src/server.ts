import { focusGroupPaymentWebhook } from "./focus-group-checkout.js";
import { createLmComposition } from "./lm-staff-composition.js";
import {
  resolveIntegrationBoundaries,
  type IntegrationBoundaryCapabilities,
} from "./integration-boundaries.js";
import { createTelegramCallbackService } from "./telegram-callback-service.js";
import { PostgresTelegramCallbackReplayRepository } from "@ii-tonya/db";
import { LiveSelartiAdapter } from "./live-selarti-adapter.js";
import {
  createEarlyBirdStandardRuntimeComposition,
  type EarlyBirdStandardRuntimeConfiguration,
} from "./expert-early-bird-standard-runtime-composition.js";
import {
  combineEarlyBirdNowAuthorities,
  combineEarlyBirdNowReceiptAuthorities,
} from "./expert-early-bird-now-router.js";
import {
  createEarlyBirdOwnerRuntimeComposition,
  type EarlyBirdOwnerRuntimeConfiguration,
} from "./expert-early-bird-runtime-composition.js";
import { loadEarlyBirdGatewayBootstrap } from "./early-bird-gateway-bootstrap.js";
import type { PaymentsPilotService } from "./payments-pilot.js";
import type { createPostgresEarlyBirdAuthority } from "./expert-early-bird-authority.js";
import { PostgresReceiptRevocationOutbox } from "@ii-tonya/db";
import { createPostgresClientConversationService } from "./client-conversation-composition.js";
import { ExperimentalGatewayIpc } from "@ii-tonya/integrations";
import { createDirectShopServerOptions } from "./focus-group-payment-options.js";
import { createReceiptContactFence } from "./receipt-disclosure-contact-fence.js";
import type { TestExpertTrialMetricEvent } from "@ii-tonya/application";
import {
  PostgresYooKassaPaymentPurposeRepository,
  assertWaveWorkspaceCapabilities,
} from "@ii-tonya/db";
import { createExpertManagerTelegramComposition } from "./expert-manager-telegram-composition.js";
import { createClientBotAccountComposition } from "./client-bot-account-composition.js";
import { assertClientAccountQueriesConfig } from "@ii-tonya/config";
import {
  createExpertResidencyLifecycleComposition,
  assertExpertResidencyLifecycleCheckout,
  type ExpertResidencyLifecycleCompositionOptions,
} from "./expert-residency-lifecycle-composition.js";
import { assertExpertResidencyLifecycleConfig } from "@ii-tonya/config";
import {
  createExpertCardComposition,
  assertExpertCardCheckout,
  type ExpertCardCompositionOptions,
} from "./expert-card-composition.js";
import { assertExpertCardConfig } from "@ii-tonya/config";
import type { YooKassaWebhookDependencies } from "./routes/yookassa-webhook.js";
import {
  createExpertVerificationComposition,
  assertExpertVerificationPayments,
  type ExpertVerificationPaymentCapabilities,
} from "./expert-verification-composition.js";
import { createExpertApplicantComposition } from "./expert-applicant-composition.js";
import { assertExpertApplicantConfig } from "@ii-tonya/config";
import { createTelegramDeletionCapability } from "./telegram-deletion-composition.js";
import { randomBytes } from "node:crypto";
import { createExpertSessionService } from "@ii-tonya/application";
import { PostgresExpertSessionRepository } from "@ii-tonya/db";
import type { PublicExpertPaymentRuntime } from "@ii-tonya/db";
import { createTelegramExpertProofVerifier } from "./telegram-expert-proof.js";
import {
  createExpertSessionToken,
  expertSessionTokenHash,
} from "./expert-session-token.js";
import { createExpertBearerPrincipalResolver } from "./expert-principal-resolver.js";
import { createExpertCampaignComposition } from "./expert-campaign-composition.js";
import { createPayerReceiptComposition } from "./payer-receipt-composition.js";
import { pathToFileURL } from "node:url";
import {
  createPrivacyService,
  createErasureRequestService,
  createAdminService,
  createClientCatalogService,
  createClientBookingService,
  createBookingService,
  createClientSessionService,
  createWaitlistService,
  createExpertReferralAdminService,
  createOperatorCaseService,
  ExpertCodeCrypto,
  type ExpertCodeKeyring,
  type ExpertAiIngressService,
  type PrivacyService,
  type IdentityProofVerifier,
  type ClientCommercialPolicyPort,
  type ProtectedWaitlistRepository,
  HybridMessageGateway,
  ClientNavigationGateway,
  createSelartiResponseService,
  createSelartiAllMessagesBridge,
  TestExpertTelegramService,
} from "@ii-tonya/application";
import {
  loadEnv,
  assertClientNavigationConfig,
  clientTelegramBotId,
} from "@ii-tonya/config";
import {
  checkDbReadiness,
  closeDb,
  createDb,
  defaultMigrationsFolder,
  migrateDb,
  PostgresAdminApprovalRepository,
  PostgresOwnerTestPricingWorkflow,
  PostgresAdminRepository,
  PostgresPrivacyRepository,
  PostgresErasureRequestRepository,
  PostgresConsentEvidenceRepository,
  currentConsentGrantedSql,
  sql,
  PostgresExpertReferralAdminRepository,
  PostgresExpertReferralControlRepository,
  PostgresExpertAiRequestReceiptStore,
  PostgresOperatorCaseRepository,
  PostgresClientCatalogRepository,
  PostgresClientAccountPackagesRepository,
  PostgresCatalogRepository,
  PostgresBookingRepository,
  PostgresWaitlistRepository,
  PostgresBookingNotificationCallbackRepository,
  PostgresClientSessionRepository,
  PostgresWebhookInboxRepository,
  PostgresHybridMessageRepository,
  PostgresClientIngressReplayRepository,
  PostgresSelartiProposalRepository,
  PostgresSelartiResponseIngressRepository,
  PostgresTestExpertTelegramRepository,
  PostgresExpertTrialPricingPolicy,
  PostgresPartnerTrialPricingPolicy,
  type DrizzleDb,
} from "@ii-tonya/db";
import {
  createExpertTelegramIngress,
  createBookingCallbackVault,
  issueCallback,
  EnvironmentExpertCodeSecretResolver,
  type ExpertTelegramIngressFactoryDependencies,
} from "@ii-tonya/integrations";
import {
  createLogger,
  classifyFailure,
  installFatalProcessLogging,
  recordClientSessionMetric,
  recordSelartiBudgetMetric,
  shutdownTelemetry,
} from "@ii-tonya/observability";
import { buildApp, type AppDependencies } from "./app.js";
import { createPublicConsentDocumentReader } from "./routes/public-consent-document.js";
import { createBookingCallbackService } from "./booking-callback-service.js";
import { createBookingCallbackAck } from "./booking-callback-ack.js";
import { createTelegramClientProofVerifier } from "./telegram-client-proof.js";
import { createWindowedRateLimiter } from "./rate-limit.js";
import type { FastifyInstance } from "fastify";
import type { ExpertPrincipalResolver } from "./expert-principal-resolver.js";
import { assertClientCapabilityPreflight } from "./client-capability-preflight.js";
import { createExpertTelegramRuntimeComposition } from "./expert-telegram-runtime-composition.js";
import { createClientPrincipalResolver } from "./client-principal-resolver.js";
import { createClientBookingPrincipalResolver } from "./client-booking-principal-resolver.js";
import { createClientProofVerifierGate } from "./client-proof-verifier-gate.js";
import {
  clientSessionTokenHash,
  createClientSessionToken,
} from "./client-session-token.js";

export interface ServerLifecycle {
  preflight(config: ReturnType<typeof loadEnv>): void;
  dependencies(
    config: ReturnType<typeof loadEnv>,
    db: DrizzleDb,
  ): Promise<AppDependencies>;
  migrate(db: DrizzleDb): Promise<void>;
  close(db: DrizzleDb): Promise<void>;
}
const disabledService = <T extends object>(name: string): T =>
  new Proxy(
    {},
    {
      get: () => async () => {
        throw new Error(`${name} is disabled`);
      },
    },
  ) as T;

export const createDefaultLifecycle = (
  options: {
    expertResidencyLifecycle?: ExpertResidencyLifecycleCompositionOptions;
    expertCard?: ExpertCardCompositionOptions;
    expertManagerTelegram?: Omit<
      Parameters<typeof createExpertManagerTelegramComposition>[1],
      "verification"
    >;
    expertVerificationPayments?: ExpertVerificationPaymentCapabilities;
    yookassaWebhook?: Omit<YooKassaWebhookDependencies, "onboarding">;
    /** SCRUM-518 direct-shop pilot, composed by createPaymentsPilotServerOptions. */
    paymentsPilot?: PaymentsPilotService;
    receiptDisclosureGateway?: ExperimentalGatewayIpc;
    receiptDisclosureKeyVersion?: string;
    focusGroupCheckout?: NonNullable<
      Parameters<typeof createExpertApplicantComposition>[2]
    >["focusGroupCheckout"];
    earlyBirdRuntime?: EarlyBirdOwnerRuntimeConfiguration;
    /** Live Selarti / Telegram callback capabilities, used only when their env flag is on. */
    integrationBoundaries?: IntegrationBoundaryCapabilities;
    publicExpertRuntime?: PublicExpertPaymentRuntime;
    earlyBirdStandardRuntime?: EarlyBirdStandardRuntimeConfiguration;
    earlyBirdDeferred?: Parameters<typeof createPostgresEarlyBirdAuthority>[6];
    /** Explicitly constructed trusted capabilities; absent by default, never enabled from env. */
    earlyBirdWebhookRouting?: Required<
      Pick<YooKassaWebhookDependencies, "resolvePurpose" | "composite">
    > &
      Pick<YooKassaWebhookDependencies, "deferredRefund" | "deferredPayment">;
    expertCodeSecretResolver?: {
      resolve(input: {
        reference: string;
        currentVersion: string;
        requiredVersions: readonly string[];
      }): ExpertCodeKeyring;
    };
    expertAiComposition?: {
      readonly ingress: ExpertAiIngressService;
      readonly principals: ExpertPrincipalResolver;
      readonly telegramPrincipals?: {
        resolvePrincipal(
          telegramUserId: string,
        ): ReturnType<ExpertPrincipalResolver["resolve"]>;
      };
    };
    expertTelegramComposition?: Omit<
      ExpertTelegramIngressFactoryDependencies,
      | "enabled"
      | "financialViewsEnabled"
      | "referralMutationsEnabled"
      | "checkoutReadiness"
      | "referral"
      | "residency"
    > &
      Required<
        Pick<ExpertTelegramIngressFactoryDependencies, "referral" | "residency">
      >;
    clientSessionComposition?: {
      readonly verifier: IdentityProofVerifier;
    };
    clientCommercialPolicyRepository?: ClientCommercialPolicyPort;
    waitlistRepositoryFactory?: (
      db: DrizzleDb,
      confirmationBufferMs: number,
    ) => ProtectedWaitlistRepository;
    testExpertMetricSink?: {
      record(event: TestExpertTrialMetricEvent): void;
    };
  } = {},
): ServerLifecycle => ({
  preflight(config) {
    if (
      config.yookassaGateway?.publicExpertEnabled === true &&
      !options.publicExpertRuntime
    )
      throw Error("public_expert_gateway_runtime_required");
    if (options.earlyBirdWebhookRouting && !options.yookassaWebhook)
      throw new Error("early_bird_webhook_requires_yookassa");
    if (config.yookassaGateway && !options.earlyBirdRuntime)
      throw new Error("early_bird_gateway_bootstrap_required");
    if (
      options.earlyBirdRuntime &&
      (!config.yookassaGateway ||
        options.receiptDisclosureGateway !== options.earlyBirdRuntime.gateway ||
        options.receiptDisclosureKeyVersion !==
          options.earlyBirdRuntime.gatewaySubjectKeyVersion ||
        !options.yookassaWebhook ||
        !options.earlyBirdWebhookRouting ||
        !options.earlyBirdDeferred ||
        !options.earlyBirdStandardRuntime ||
        options.earlyBirdStandardRuntime.gateway !==
          options.earlyBirdRuntime.gateway)
    )
      throw new Error("early_bird_gateway_runtime_incomplete");
    const receiptCheckout =
      config.expertVerification?.checkoutEnabled === true ||
      config.expertCard?.mainCheckoutEnabled === true ||
      config.expertResidencyLifecycle?.renewalCheckoutEnabled === true;
    if (
      (receiptCheckout || options.receiptDisclosureGateway) &&
      !(options.receiptDisclosureGateway instanceof ExperimentalGatewayIpc)
    )
      throw new Error("receipt disclosure cancellation gateway required");
    if (
      options.receiptDisclosureGateway &&
      (typeof options.receiptDisclosureKeyVersion !== "string" ||
        !/^[A-Za-z0-9_-]{1,64}$/u.test(options.receiptDisclosureKeyVersion))
    )
      throw new Error("receipt_disclosure_key_version_invalid");
    assertClientAccountQueriesConfig(config);
    assertExpertResidencyLifecycleConfig(config);
    assertExpertResidencyLifecycleCheckout(
      config,
      options.expertResidencyLifecycle,
    );
    if (
      config.expertResidencyLifecycle?.renewalCheckoutEnabled &&
      (!config.features.yookassa || !options.yookassaWebhook)
    )
      throw new Error("expert_residency_lifecycle_merchant_callback_required");
    assertExpertCardConfig(config);
    assertExpertCardCheckout(config, options.expertCard);
    if (
      config.features.expertCard === true &&
      config.expertCard?.mainCheckoutEnabled &&
      (!config.features.yookassa || !options.yookassaWebhook)
    )
      throw new Error("expert_card_merchant_callback_required");
    assertExpertVerificationPayments(
      config,
      options.expertVerificationPayments,
    );
    if (
      config.expertVerification?.paymentVerificationEnabled &&
      (!config.features.yookassa || !options.yookassaWebhook)
    )
      throw new Error("expert_verification_merchant_callback_required");
    assertExpertApplicantConfig(config);
    if (
      (config.features.expertResidencyBilling ||
        config.features.expertReferral) &&
      (!config.features.expertSession || !config.expertSession)
    )
      throw new Error("expert_session_capability_unavailable");
    assertClientNavigationConfig(config);
    if (
      config.features.clientTelegramIngress === true &&
      clientTelegramBotId(config.clientTelegramBotToken) === undefined
    )
      throw new Error("client_ingress_bot_identity_required");
    if (
      config.features.clientFreeAccessV2 === true &&
      options.clientCommercialPolicyRepository === undefined
    ) {
      throw new Error("client_commercial_policy_repository_unavailable");
    }
    if (
      config.features.testExpertPromo === true &&
      config.features.testExpertDeterministicFlow === true &&
      options.testExpertMetricSink === undefined
    )
      throw new Error("test_expert_metric_sink_unavailable");
    assertClientCapabilityPreflight(config.features, {
      identityProofVerifier:
        options.clientSessionComposition?.verifier !== undefined ||
        (config.clientTelegramBotToken !== undefined &&
          /^[1-9][0-9]{4,15}:[A-Za-z0-9_-]{30,64}$/u.test(
            config.clientTelegramBotToken,
          )),
      bookingRuntime: true,
    });
    if (
      config.features.clientFreeAccessV2 === true &&
      options.clientCommercialPolicyRepository === undefined
    ) {
      throw new Error("client_commercial_policy_repository_unavailable");
    }
  },
  async migrate(db) {
    await migrateDb(db, defaultMigrationsFolder);
  },
  async dependencies(config, db) {
    if (
      config.yookassaGateway?.publicExpertEnabled === true &&
      !options.publicExpertRuntime
    )
      throw Error("public_expert_gateway_runtime_required");
    await options.publicExpertRuntime?.assertReady();
    if (options.receiptDisclosureGateway)
      await new PostgresReceiptRevocationOutbox(db).assertReady("privacy");
    if (options.earlyBirdWebhookRouting && !options.yookassaWebhook)
      throw new Error("early_bird_webhook_requires_yookassa");
    if (config.yookassaGateway && !options.earlyBirdRuntime)
      throw new Error("early_bird_gateway_bootstrap_required");
    if (
      options.earlyBirdRuntime &&
      (!config.yookassaGateway ||
        options.receiptDisclosureGateway !== options.earlyBirdRuntime.gateway ||
        options.receiptDisclosureKeyVersion !==
          options.earlyBirdRuntime.gatewaySubjectKeyVersion ||
        !options.yookassaWebhook ||
        !options.earlyBirdWebhookRouting ||
        !options.earlyBirdDeferred ||
        !options.earlyBirdStandardRuntime ||
        options.earlyBirdStandardRuntime.gateway !==
          options.earlyBirdRuntime.gateway)
    )
      throw new Error("early_bird_gateway_runtime_incomplete");
    const receiptCheckout =
      config.expertVerification?.checkoutEnabled === true ||
      config.expertCard?.mainCheckoutEnabled === true ||
      config.expertResidencyLifecycle?.renewalCheckoutEnabled === true;
    if (
      (receiptCheckout || options.receiptDisclosureGateway) &&
      !(options.receiptDisclosureGateway instanceof ExperimentalGatewayIpc)
    )
      throw new Error("receipt disclosure cancellation gateway required");
    if (
      options.receiptDisclosureGateway &&
      (typeof options.receiptDisclosureKeyVersion !== "string" ||
        !/^[A-Za-z0-9_-]{1,64}$/u.test(options.receiptDisclosureKeyVersion))
    )
      throw new Error("receipt_disclosure_key_version_invalid");
    if (
      (config.features.expertResidencyBilling ||
        config.features.expertReferral) &&
      (!config.features.expertSession || !config.expertSession)
    )
      throw new Error("expert_session_capability_unavailable");
    assertClientNavigationConfig(config);
    const notificationOrigin =
      config.bookingNotifications?.admissionEnabled === true
        ? {
            botKey: config.clientTelegramBotKey,
            messagingPolicyVersion: config.clientMessagingConsentPolicyVersion,
          }
        : undefined;
    if (
      notificationOrigin &&
      (!notificationOrigin.botKey || !notificationOrigin.messagingPolicyVersion)
    )
      throw new Error("booking_notification_capture_configuration_required");
    const inbox = new PostgresWebhookInboxRepository(db);
    let bookingCallbacks: AppDependencies["bookingCallbacks"];
    if (config.features.bookingCallbacks === true) {
      const material = config.bookingCallbacks;
      if (
        !material ||
        !config.clientTelegramBotKey ||
        !config.clientTelegramBotToken ||
        !config.telegramWebhookSecret
      ) {
        throw new Error("booking_callback_configuration_required");
      }
      const hmacKey = Uint8Array.from(material.hmacKey);
      const vault = createBookingCallbackVault(material);
      const repository = new PostgresBookingNotificationCallbackRepository(
        db,
        config.clientTelegramBotKey,
        {
          ...vault,
          async issue(claims) {
            let tokenHash = "";
            const token = await issueCallback(claims, hmacKey, {
              async put(hash) {
                tokenHash = hash;
              },
              async peek() {
                return null;
              },
              async consumeIfValid() {
                return null;
              },
            });
            return { token, tokenHash };
          },
        },
      );
      bookingCallbacks = createBookingCallbackService({
        botKey: config.clientTelegramBotKey,
        secret: hmacKey,
        repository,
        inbox,
        bookings: createBookingService({
          repository: new PostgresBookingRepository(db, {
            waveCoverage: config.features.waveWorkspace === true,
          }),
          clock: { now: () => new Date() },
        }),
        acknowledge: createBookingCallbackAck(config.clientTelegramBotToken),
      });
    }
    const clientBotId = clientTelegramBotId(config.clientTelegramBotToken);
    if (
      config.features.clientTelegramIngress === true &&
      clientBotId === undefined
    )
      throw new Error("client_ingress_bot_identity_required");
    const clientIngressReplay = new PostgresClientIngressReplayRepository(db);
    const clientNavigationGateway =
      config.features.clientTelegramNavigation === true
        ? new ClientNavigationGateway({
            botId: clientBotId!,
            origin: config.clientNavigation!.origin,
            replay: clientIngressReplay,
          })
        : undefined;
    if (
      config.features.testExpertPromo === true &&
      config.features.testExpertDeterministicFlow === true &&
      options.testExpertMetricSink === undefined
    )
      throw new Error("test_expert_metric_sink_unavailable");
    if (config.features.clientTelegramIngress && !config.clientTelegramBotKey)
      throw new Error("client_telegram_bot_key_required");
    assertClientCapabilityPreflight(config.features, {
      identityProofVerifier:
        options.clientSessionComposition?.verifier !== undefined ||
        (config.clientTelegramBotToken !== undefined &&
          /^[1-9][0-9]{4,15}:[A-Za-z0-9_-]{30,64}$/u.test(
            config.clientTelegramBotToken,
          )),
      bookingRuntime: true,
    });
    let expertCodeKeyring: ExpertCodeKeyring | undefined;
    if (config.features?.expertReferral) {
      const keyConfig = config.expertReferralKey;
      if (keyConfig === undefined)
        throw new Error("expert_referral_key_unavailable");
      const requiredVersions =
        await new PostgresExpertReferralControlRepository(
          db,
        ).activeCodeKeyVersions();
      const resolver =
        options.expertCodeSecretResolver ??
        new EnvironmentExpertCodeSecretResolver(process.env);
      expertCodeKeyring = resolver.resolve({
        reference: keyConfig.reference,
        currentVersion: keyConfig.currentVersion,
        requiredVersions,
      });
    }
    const adminApprovals = new PostgresAdminApprovalRepository(db);
    const codeCrypto =
      expertCodeKeyring === undefined
        ? {
            issue() {
              throw new Error("expert_referral_key_unavailable");
            },
            digestCandidates() {
              throw new Error("expert_referral_key_unavailable");
            },
          }
        : new ExpertCodeCrypto(expertCodeKeyring);
    const telegramEnabled =
      config.features.expertTelegramQueries === true ||
      config.features.expertTelegramFinancialViews === true ||
      config.features.expertTelegramReferral === true ||
      config.features.expertTelegramCheckout === true;
    const expertTelegramComposition =
      options.expertTelegramComposition ??
      createExpertTelegramRuntimeComposition({ config, db, env: process.env });
    const expertTelegramQueries =
      expertTelegramComposition === undefined
        ? undefined
        : createExpertTelegramIngress({
            ...expertTelegramComposition,
            enabled: telegramEnabled,
            financialViewsEnabled:
              config.features.expertTelegramFinancialViews === true,
            referralMutationsEnabled:
              config.features.expertTelegramReferral === true,
            checkoutReadiness: config.features.expertTelegramCheckout === true,
          });
    if (
      config.features.expertSession === true &&
      (!config.expertSession ||
        typeof db.execute !== "function" ||
        typeof db.transaction !== "function")
    )
      throw new Error("expert_session_capability_unavailable");
    const expertSessionRepository =
      config.features.expertSession === true
        ? new PostgresExpertSessionRepository(db, config.expertSession!.botKey)
        : undefined;
    const expertSessions = expertSessionRepository
      ? {
          ...createExpertSessionService({
            sessions: expertSessionRepository,
            generateToken: createExpertSessionToken,
            digestToken: expertSessionTokenHash,
            verifier: createTelegramExpertProofVerifier({
              botToken: config.expertSession!.botToken,
              resolveIdentity: (id) =>
                expertSessionRepository.resolveTelegramIdentity(id),
              widgetEnabled: config.expertSession!.widgetEnabled,
            }),
          }),
          revoke: (hash: string) => expertSessionRepository.revoke(hash),
        }
      : undefined;
    const expertApi =
      (config.features.expertResidencyBilling ||
        config.features.expertReferral) &&
      expertSessionRepository
        ? createExpertCampaignComposition({
            payerReceipt: createPayerReceiptComposition(db, config),
            db,
            botKey: config.expertSession!.botKey,
            principals: createExpertBearerPrincipalResolver({
              sessions: expertSessionRepository,
            }),
            codeCrypto,
            referralEnabled: config.features.expertReferral,
            billingEnabled: config.features.expertResidencyBilling,
          })
        : undefined;
    const clientSessionRepository =
      config.features.clientSession === true
        ? new PostgresClientSessionRepository(db)
        : undefined;
    const clientSessionService =
      clientSessionRepository === undefined
        ? undefined
        : createClientSessionService({
            verifier: createClientProofVerifierGate(
              options.clientSessionComposition?.verifier ??
                createTelegramClientProofVerifier({
                  botToken: config.clientTelegramBotToken!,
                  resolveIdentity: (externalId) =>
                    clientSessionRepository.resolveTelegramIdentity(externalId),
                  widgetEnabled: config.clientWeb?.widgetEnabled === true,
                }),
            ),
            sessions: clientSessionRepository,
            bookingGrantsEnabled:
              config.features.clientSessionBookingGrants === true,
            generateToken: createClientSessionToken,
            digestToken: clientSessionTokenHash,
          });
    const clientPrincipal =
      clientSessionRepository === undefined
        ? undefined
        : createClientPrincipalResolver(clientSessionRepository, {
            record: recordClientSessionMetric,
          });
    const clientBookingPrincipal =
      clientSessionRepository === undefined
        ? undefined
        : createClientBookingPrincipalResolver(clientSessionRepository);
    const clientCatalogService =
      config.features.clientCatalog === true &&
      clientSessionService !== undefined &&
      clientPrincipal !== undefined
        ? createClientCatalogService({
            repository: new PostgresClientCatalogRepository(db),
            bookingAware: config.features.clientBooking === true,
          })
        : undefined;
    const clientBookingService =
      config.features.clientBooking === true
        ? createClientBookingService({
            repository: new PostgresBookingRepository(db, {
              waveCoverage: config.features.waveWorkspace === true,
              ...(notificationOrigin
                ? {
                    notificationOrigin: {
                      botKey: notificationOrigin.botKey!,
                      messagingPolicyVersion:
                        notificationOrigin.messagingPolicyVersion!,
                    },
                  }
                : {}),
            }),
            confirmationBufferMs:
              config.clientBookingConfirmationBufferMs ?? 3_600_000,
          })
        : undefined;
    const clientWaitlistService =
      config.features.clientWaitlist === true
        ? createWaitlistService({
            repository: (
              options.waitlistRepositoryFactory ??
              ((waitlistDb, confirmationBufferMs) =>
                new PostgresWaitlistRepository(
                  waitlistDb,
                  confirmationBufferMs,
                  { waveCoverage: config.features.waveWorkspace === true },
                ))
            )(db, config.clientBookingConfirmationBufferMs ?? 3_600_000),
          })
        : undefined;
    const clientGateway =
      config.features.clientTelegramIngress && config.clientTelegramBotKey
        ? new HybridMessageGateway({
            enabled: true,
            botKey: config.clientTelegramBotKey,
            ...(clientBotId === undefined
              ? {}
              : { botId: clientBotId, ingressReplay: clientIngressReplay }),
            routingEnabled: config.features.clientHybridRouting === true,
            costAdmissionEnabled: config.features.selartiCostAdmission === true,
            budgetMetric: (outcome) => recordSelartiBudgetMetric({ outcome }),
            messagingConsentPolicyVersion:
              config.clientMessagingConsentPolicyVersion!,
            hasMessagingConsent: async (telegramUserId) => {
              if (config.features.clientPrivacy !== true) return false;
              const row = (
                await db.execute<{ granted: boolean }>(sql`
                  select exists (
                    select 1
                    from channel_identities ci
                    where ci.provider = 'telegram'
                      and ci.bot_key = ${config.clientTelegramBotKey}
                      and ci.external_id = ${telegramUserId}
                      and ci.status = 'active'
                      and ${currentConsentGrantedSql({
                        userExpression: sql`ci.user_id`,
                        purpose: "client_messaging",
                        policyVersion: sql`${config.clientMessagingConsentPolicyVersion!}`,
                      })}
                  ) as granted
                `)
              ).rows[0];
              return row?.granted === true;
            },
            ...(config.selartiAiConsentPolicyVersion === undefined
              ? {}
              : {
                  selartiConsentPolicyVersion:
                    config.selartiAiConsentPolicyVersion,
                }),
            persist: async (input) =>
              new PostgresHybridMessageRepository(db, {}, clientBotId).persist(
                input,
              ),
          })
        : undefined;
    const selartiIngress =
      config.features.selartiResponseIngress === true &&
      config.clientTelegramBotKey !== undefined
        ? new PostgresSelartiResponseIngressRepository(
            db,
            config.clientTelegramBotKey,
          )
        : undefined;
    const selartiResponses =
      selartiIngress !== undefined && config.clientTelegramBotKey !== undefined
        ? createSelartiAllMessagesBridge({
            taskId: config.selartiResponseTaskId ?? "unconfigured",
            correlation: selartiIngress,
            receipts: selartiIngress,
            responses: createSelartiResponseService({
              enabled: true,
              tenantKey: config.clientTelegramBotKey,
              allowedUrlHosts: ["ii-tonya.ru"],
              clock: () => new Date(),
              proposals: new PostgresSelartiProposalRepository(db),
            }),
          })
        : undefined;
    const clientAccountQueries = createClientBotAccountComposition(db, config);
    const expertVerification = createExpertVerificationComposition(
      db,
      config,
      options.expertVerificationPayments,
    );
    if (
      options.expertManagerTelegram?.enabled &&
      (!expertVerification || config.features.expertVerification !== true)
    )
      throw new Error("manager_telegram_verification_required");
    const expertManagerTelegram =
      options.expertManagerTelegram && expertVerification
        ? createExpertManagerTelegramComposition(db, {
            ...options.expertManagerTelegram,
            verification: expertVerification,
          })
        : undefined;
    const expertResidencyLifecycle = createExpertResidencyLifecycleComposition(
      db,
      config,
      options.expertResidencyLifecycle,
    );
    if (config.features.waveWorkspace === true)
      await assertWaveWorkspaceCapabilities(db);
    const expertCard = createExpertCardComposition(
      db,
      config,
      options.expertCard,
    );
    await expertCard?.initializeTags?.();
    let expertAiIngress = options.expertAiComposition?.ingress;
    if (config.features.expertAiIngress === true && expertCard) {
      if (
        !expertCard.personalOfferReads ||
        !expertAiIngress?.withPersonalOffers
      )
        throw new Error("expert_ai_personal_offer_capability_required");
      expertAiIngress = expertAiIngress.withPersonalOffers(
        expertCard.personalOfferReads,
      );
    }
    const applicantReceipt = config.features.expertSeparatedSales
      ? createPayerReceiptComposition(db, config)
      : undefined;
    const earlyBirdRuntime = options.earlyBirdRuntime
      ? createEarlyBirdOwnerRuntimeComposition(db, options.earlyBirdRuntime)
      : undefined;
    const earlyBirdStandardRuntime = options.earlyBirdStandardRuntime
      ? createEarlyBirdStandardRuntimeComposition(
          db,
          options.earlyBirdStandardRuntime,
        )
      : undefined;
    const earlyBirdWave =
      earlyBirdRuntime && config.expertApplicant && config.launchPhase
        ? await earlyBirdRuntime.initializeWaveAuthority(
            config.expertApplicant,
            config.launchPhase,
            options.earlyBirdDeferred,
            earlyBirdStandardRuntime
              ? {
                  prepare: combineEarlyBirdNowAuthorities(
                    earlyBirdRuntime.prepare,
                    earlyBirdStandardRuntime.prepare,
                  ),
                  receipt: combineEarlyBirdNowReceiptAuthorities(
                    earlyBirdRuntime.receipt,
                    earlyBirdStandardRuntime.receipt,
                  ),
                }
              : undefined,
          )
        : undefined;
    const lm = createLmComposition(db, config, process.env);
    const originalExpertApplicantTelegram = createExpertApplicantComposition(
      db,
      config,
      {
        ...(options.focusGroupCheckout
          ? { focusGroupCheckout: options.focusGroupCheckout }
          : {}),
        ...(lm?.cards ? { cardFormLink: lm.cards.partnerLink } : {}),
        ...(lm?.promoSupport ? { support: lm.promoSupport } : {}),
        ...(earlyBirdWave ? { wave: earlyBirdWave } : {}),
        ...(applicantReceipt && config.payerReceipt
          ? {
              receipt: {
                vault: applicantReceipt.vault,
                retentionDays: config.payerReceipt.retentionDays,
              },
            }
          : {}),
        ...(expertVerification?.heldCheckout
          ? { checkout: expertVerification.heldCheckout }
          : {}),
      },
    );
    const expertApplicantTelegram =
      originalExpertApplicantTelegram && expertCard
        ? {
            ...originalExpertApplicantTelegram,
            service: {
              async handle(
                input: Parameters<
                  typeof originalExpertApplicantTelegram.service.handle
                >[0],
              ) {
                const result =
                  await expertCard.service.handlePromoHandoff(input);
                return result.status === "unhandled"
                  ? originalExpertApplicantTelegram.service.handle(input)
                  : result;
              },
            },
          }
        : originalExpertApplicantTelegram;
    const testExpertRepository = new PostgresTestExpertTelegramRepository(db, {
      messagingConsentPolicyVersion:
        config.clientMessagingConsentPolicyVersion ?? "unconfigured",
      ...(config.selartiAiConsentPolicyVersion === undefined
        ? {}
        : {
            selartiConsentPolicyVersion: config.selartiAiConsentPolicyVersion,
          }),
    });
    const testExpertResidualEnabled =
      config.features.testExpertSelarti === true &&
      config.features.clientHybridRouting === true &&
      config.features.selartiCostAdmission === true &&
      config.features.selartiResponseIngress === true &&
      config.features.b2TelegramDispatch === true &&
      config.features.b2SensitiveRetention === true &&
      config.features.testExpertReconciliation === true &&
      config.features.workerOutboxDelivery === true;
    const testExpertPromo =
      config.features.testExpertPromo === true &&
      config.features.testExpertDeterministicFlow === true
        ? Object.assign(
            new TestExpertTelegramService({
              telegram: testExpertRepository,
              expertPolicy: new PostgresExpertTrialPricingPolicy(db),
              partnerPolicy: new PostgresPartnerTrialPricingPolicy(db),
              residualEnabled: testExpertResidualEnabled,
              metrics: options.testExpertMetricSink!,
            }),
            {
              residualEnabled: testExpertResidualEnabled,
            },
          )
        : undefined;

    const focusGroupPayment =
      options.yookassaWebhook &&
      config.expertApplicant?.focusGroupEnabled &&
      options.focusGroupCheckout
        ? focusGroupPaymentWebhook(db, options.focusGroupCheckout)
        : undefined;

    return {
      config,
      ...(lm?.staff ? { lmStaff: lm.staff } : {}),
      ...(lm?.cards ? { lmCards: lm.cards } : {}),
      ...(lm ? { lmNotificationDrain: lm.drain } : {}),
      ...(expertManagerTelegram ? { expertManagerTelegram } : {}),
      ...(clientAccountQueries ? { clientAccountQueries } : {}),
      ...(expertResidencyLifecycle ? { expertResidencyLifecycle } : {}),
      ...(expertCard ? { expertCard } : {}),
      ...(expertApplicantTelegram ? { expertApplicantTelegram } : {}),
      ...(expertVerification ? { expertVerification } : {}),
      ...(options.yookassaWebhook
        ? {
            yookassaWebhook: {
              ...options.yookassaWebhook,
              ...(focusGroupPayment ? { focusGroupPayment } : {}),
              ...(options.publicExpertRuntime
                ? { publicPayment: options.publicExpertRuntime }
                : {}),
              ...(options.earlyBirdWebhookRouting ?? {
                resolvePurpose: (
                  providerObjectId: string,
                  event: Parameters<
                    NonNullable<YooKassaWebhookDependencies["resolvePurpose"]>
                  >[1],
                ) =>
                  new PostgresYooKassaPaymentPurposeRepository(
                    db,
                  ).resolvePurpose(providerObjectId, event),
              }),
              ...(expertVerification?.onboardingWebhook
                ? { onboarding: expertVerification.onboardingWebhook }
                : {}),
            },
          }
        : {}),
      ...(options.paymentsPilot
        ? { paymentsPilot: options.paymentsPilot }
        : {}),
      ...(expertApi ? { expertApi } : {}),
      ...(bookingCallbacks === undefined ? {} : { bookingCallbacks }),
      ...(expertCodeKeyring === undefined ? {} : { expertCodeKeyring }),
      conversationService: createPostgresClientConversationService(db, {
        waveCoverage: config.features.waveWorkspace === true,
        ...(options.clientCommercialPolicyRepository
          ? { clientCommercialPolicy: options.clientCommercialPolicyRepository }
          : {}),
        clientFreeAccessV2Enabled: config.features.clientFreeAccessV2 === true,
        ...(config.clientTelegramBotKey &&
        config.clientMessagingConsentPolicyVersion
          ? {
              telegramDelivery: {
                botKey: config.clientTelegramBotKey,
                messagingPolicyVersion:
                  config.clientMessagingConsentPolicyVersion,
              },
            }
          : {}),
      }),
      publicConsentDocument: createPublicConsentDocumentReader(db),
      publicCatalog: {
        listPublicServices: (input) =>
          db.transaction(async (tx) => {
            await tx.execute(sql`SET LOCAL lock_timeout = '1s'`);
            await tx.execute(sql`SET LOCAL statement_timeout = '2s'`);
            return new PostgresCatalogRepository(tx, {
              waveCoverage: config.features.waveWorkspace === true,
            }).listPublicServices(input);
          }),
      },
      privacyService:
        config.features.clientPrivacy === true
          ? createPrivacyService({
              repository: new PostgresPrivacyRepository(db, {
                privacyMutationCapability: { enabled: true },
                ...(options.receiptDisclosureGateway
                  ? {
                      beforePrivacyReceiptDisclosure: createReceiptContactFence(
                        options.receiptDisclosureGateway,
                        options.receiptDisclosureKeyVersion!,
                      ),
                    }
                  : {}),
              }),
              // Репозиторий дописывает аудит внутри своей сериализуемой транзакции;
              // этот порт остался в сигнатуре ради совместимости композиции.
              audit: { append: () => undefined },
              // Псевдоним нужен только уничтожению, а эта сборка его не выставляет.
              pseudonymize: () => {
                throw new Error("privacy erasure is not exposed");
              },
              capability: { enabled: true },
            })
          : disabledService<PrivacyService>("privacy ingress"),
      // Reads stay composed when request creation is closed. Physical execution
      // remains gated separately on real capture, custody and backup evidence.
      ...(config.features.clientPrivacy === true &&
      config.features.clientErasureRequests === true
        ? {
            telegramDeletion: createTelegramDeletionCapability({
              enabled: true,
              botKey: config.clientTelegramBotKey,
              botId: clientBotId,
              receiptKey: config.telegramWebhookSecret,
              repository: new PostgresErasureRequestRepository(db),
              service: createErasureRequestService({
                repository: new PostgresErasureRequestRepository(db),
                requestEnabled: true,
              }),
            }),
          }
        : {}),
      erasureRequests: createErasureRequestService({
        repository: new PostgresErasureRequestRepository(db),
        requestEnabled:
          config.features.clientPrivacy === true &&
          config.features.clientErasureRequests === true,
      }),
      consentEvidence:
        config.features.clientPrivacy === true
          ? new PostgresConsentEvidenceRepository(db, {
              consentMutationCapability: { enabled: true },
              requiredPolicyVersions: {
                ...(config.clientMessagingConsentPolicyVersion === undefined
                  ? {}
                  : {
                      client_messaging:
                        config.clientMessagingConsentPolicyVersion,
                    }),
                ...(config.selartiAiConsentPolicyVersion === undefined
                  ? {}
                  : {
                      selarti_ai_processing:
                        config.selartiAiConsentPolicyVersion,
                    }),
              },
            })
          : undefined,
      adminService: createAdminService({
        workflows: new PostgresAdminRepository(db),
        queries: new PostgresAdminRepository(db),
      }),
      operatorCases: createOperatorCaseService({
        cases: new PostgresOperatorCaseRepository(db),
      }),
      adminApprovals,
      ...(config.features.ownerTestPricingAdmin === true
        ? {
            ownerTestPricingWorkflow: new PostgresOwnerTestPricingWorkflow(
              db,
              adminApprovals,
            ),
          }
        : {}),
      expertReferralAdminService: createExpertReferralAdminService({
        workflows: new PostgresExpertReferralAdminRepository(db, codeCrypto),
      }),
      ...resolveIntegrationBoundaries(config, options.integrationBoundaries, {
        selarti: () => {
          if (config.selartiLive === undefined)
            throw new Error("selarti_capability_required");
          return new LiveSelartiAdapter(config.selartiLive);
        },
        telegramCallbacks: () =>
          createTelegramCallbackService(
            new PostgresTelegramCallbackReplayRepository(db),
          ),
      }),
      readiness: {
        async check() {
          const state = await checkDbReadiness(db);
          return {
            ...state,
            adapters: Object.entries(config.integrations).every(
              ([name, value]) =>
                value === false ||
                name === "selarti" ||
                name === "telegram" ||
                (name === "payments" &&
                  config.features.yookassa === true &&
                  config.expertApplicant?.focusGroupCheckoutEnabled === true &&
                  focusGroupPayment !== undefined),
            ),
          };
        },
      },
      logger: createLogger(),
      inbox,
      rateLimiter: createWindowedRateLimiter(),
      clientIngressEnabled: config.features.clientTelegramIngress,
      clientIngressReplay,
      ...(clientBotId === undefined ? {} : { clientBotId }),
      ...(clientNavigationGateway === undefined
        ? {}
        : { clientNavigationGateway }),
      clientHybridRoutingEnabled: config.features.clientHybridRouting,
      ...(config.clientTelegramBotKey === undefined
        ? {}
        : { clientBotKey: config.clientTelegramBotKey }),
      ...(clientGateway === undefined ? {} : { clientGateway }),
      ...(testExpertPromo === undefined ? {} : { testExpertPromo }),
      telegramWebhookSecret:
        config.telegramWebhookSecret ?? randomBytes(32).toString("base64url"),
      ...(config.selartiResponseSharedSecret === undefined
        ? {}
        : { selartiResponseSharedSecret: config.selartiResponseSharedSecret }),
      ...(selartiResponses === undefined ? {} : { selartiResponses }),
      ...(clientCatalogService === undefined
        ? {}
        : {
            clientCatalogService,
          }),
      ...(expertSessions && expertSessionRepository
        ? {
            expertSession: {
              sessions: expertSessions,
              lookup: expertSessionRepository,
              principals: createExpertBearerPrincipalResolver({
                sessions: expertSessionRepository,
              }),
              ...config.expertSession,
            },
          }
        : {}),
      ...(clientSessionService === undefined ||
      clientSessionRepository === undefined ||
      clientPrincipal === undefined
        ? {}
        : {
            clientSessionService,
            clientAccountPackages: new PostgresClientAccountPackagesRepository(
              db,
            ),
            clientSessionRepository,
            clientPrincipal,
          }),
      ...(clientBookingService === undefined ||
      clientBookingPrincipal === undefined
        ? {}
        : { clientBookingService, clientBookingPrincipal }),
      ...(clientWaitlistService === undefined ? {} : { clientWaitlistService }),
      ...(expertTelegramQueries === undefined ? {} : { expertTelegramQueries }),
      ...(options.expertAiComposition === undefined
        ? {}
        : {
            expertAiIngress: expertAiIngress!,
            expertAiPrincipal: options.expertAiComposition.principals,
            expertAiRequests: new PostgresExpertAiRequestReceiptStore(db),
            ...(options.expertAiComposition.telegramPrincipals === undefined
              ? {}
              : {
                  expertAiTelegramPrincipal:
                    options.expertAiComposition.telegramPrincipals,
                }),
          }),
    };
  },
  async close(db) {
    await shutdownTelemetry();
    await closeDb(db);
  },
});

export async function composeServer(
  lifecycle: ServerLifecycle,
  db: DrizzleDb,
): Promise<FastifyInstance> {
  const config = loadEnv(process.env);
  if (typeof lifecycle.preflight !== "function") {
    throw new Error("server_preflight_capability_unavailable");
  }
  lifecycle.preflight(config);
  await lifecycle.migrate(db);
  return buildApp(await lifecycle.dependencies(config, db));
}

export async function closeServer(
  app: FastifyInstance,
  lifecycle: ServerLifecycle,
  db: DrizzleDb,
): Promise<void> {
  try {
    await app.close();
  } finally {
    await lifecycle.close(db);
  }
}

export async function listenServer(
  app: FastifyInstance,
  lifecycle: ServerLifecycle,
  db: DrizzleDb,
  address: { host: string; port: number },
  listen: () => Promise<unknown> = () => app.listen(address),
): Promise<void> {
  try {
    await listen();
  } catch (error) {
    await closeServer(app, lifecycle, db);
    throw error;
  }
}

export async function main(injectedLifecycle?: ServerLifecycle): Promise<void> {
  const config = loadEnv(process.env);
  const bootstrap = injectedLifecycle
    ? undefined
    : loadEarlyBirdGatewayBootstrap(config);
  let db: DrizzleDb;
  try {
    db = createDb(config.databaseUrl);
  } catch (error) {
    await bootstrap?.close();
    throw error;
  }
  let lifecycle: ServerLifecycle;
  try {
    const baseLifecycle =
      injectedLifecycle ??
      createDefaultLifecycle(
        bootstrap?.serverOptions(db) ??
          createDirectShopServerOptions(config, db),
      );
    lifecycle = bootstrap
      ? {
          ...baseLifecycle,
          async close(db) {
            try {
              await bootstrap.stopReconciliation();
            } finally {
              try {
                await baseLifecycle.close(db);
              } finally {
                await bootstrap.close();
              }
            }
          },
        }
      : baseLifecycle;
  } catch (error) {
    try {
      await closeDb(db);
    } finally {
      await bootstrap?.close();
    }
    throw error;
  }
  let app: FastifyInstance;
  try {
    app = await composeServer(lifecycle, db);
  } catch (error) {
    await lifecycle.close(db);
    throw error;
  }
  const host = process.env.HOST ?? "127.0.0.1";
  const port = Number(process.env.PORT ?? "3000");
  await listenServer(app, lifecycle, db, { host, port });
  bootstrap?.startReconciliation();
  // Неперехваченное исключение иначе уходит в stderr мимо санитизатора.
  const removeFatalLogging = installFatalProcessLogging({
    logger: createLogger(),
  });
  let closing: Promise<void> | undefined;
  const shutdown = () => {
    removeFatalLogging();
    return (closing ??= (async () => {
      try {
        await bootstrap?.stopReconciliation();
      } finally {
        await closeServer(app, lifecycle, db);
      }
    })());
  };
  process.once("SIGTERM", shutdown);
  process.once("SIGINT", shutdown);
}
const invokedPath = process.argv[1];
if (
  invokedPath !== undefined &&
  import.meta.url === pathToFileURL(invokedPath).href
) {
  void main().catch((error: unknown) => {
    createLogger().fatal({
      event: "startup_failure",
      module: "api",
      failureClass: classifyFailure(error),
    });
    process.exitCode = 1;
  });
}

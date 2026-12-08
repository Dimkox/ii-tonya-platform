import {
  consentDocumentPublishable,
  type ResidentDocument,
} from "@ii-tonya/domain";
import type { ResidentFormInput } from "./resident-verification-service.js";
import {
  renderPersonalOffer,
  type PersonalOfferView,
} from "./expert-personal-offer-service.js";
import {
  matchExpertPromoFaq,
  type ExpertPromoFaqEntry,
} from "./expert-promo-faq.js";
import { createHash } from "node:crypto";
import {
  renderWaitlistInvite,
  waitlistDisplayRefCode,
  waitlistV4Text,
  type WaitlistV4Config,
  type WaitlistInviteVariant,
} from "./waitlist-funnel-v4.js";

export type ExpertApplicantScope = {
  botId: string;
  botKey: string;
  telegramUserId: string;
  chatId: string;
};
type Command = ExpertApplicantScope & {
  requestKey: string;
  requestDigest: string;
};
export interface ExpertApplicantRepository {
  isActiveResident?(scope: ExpertApplicantScope): Promise<boolean>;
  hasPendingEnrollmentConsent?(scope: ExpertApplicantScope): Promise<boolean>;
  optOutReferral?(scope: ExpertApplicantScope): Promise<boolean>;
  saveFunnelProfile?(
    scope: ExpertApplicantScope,
    profile: { firstName?: string; gender?: "female" | "male" },
  ): Promise<boolean>;
  recordManagerQuestion?(
    scope: ExpertApplicantScope,
    question: string,
  ): Promise<boolean>;
  isVerificationPending?(scope: ExpertApplicantScope): Promise<boolean>;
  saveProfile?(
    input: Command & {
      cityCode: string;
      millionCity: boolean;
      serviceFormat: "online_only" | "offline" | "hybrid";
      ticketMinor: string;
      participantKind: "expert" | "space";
    },
  ): Promise<{ revision: number; replay: boolean }>;
  beginEnrollment(input: Command & { refCode?: string }): Promise<
    | {
        kind:
          | "ready"
          | "waiting_content"
          | "consent_pending"
          | "consent_denied"
          | "consent_text_unavailable";
      }
    | {
        kind: "consent_required";
        token: string;
        policyVersion: string;
        document: {
          id: string;
          documentKey: string;
          version: number;
          textSha256: string;
          title: string;
          body: string;
        };
      }
  >;
  completeEnrollment(
    input: Command & { token: string; decision: "granted" | "denied" },
  ): Promise<{
    kind: "granted" | "denied" | "expired";
    replay: boolean;
  }>;
  resolve(scope: ExpertApplicantScope): Promise<{ userId: string } | null>;
  register(input: Command & { refCode?: string; directStart?: true }): Promise<{
    userId: string;
    refCode: string;
    referralCount: number;
    bonusPoints: 0 | 100;
    bonusStatus: "none" | "frozen" | "superseded";
    guideStatus:
      "none" | "waiting_content" | "pending" | "delivered" | "cancelled";
    replay: boolean;
    attribution?: "created" | "kept" | "ignored_late_start";
  }>;
  listTariffs(input: Command): Promise<{
    tariffs: { id: string; displayName: string }[];
    replay: boolean;
  }>;
  createQuote(
    input: Command & { tariffVersionId: string; termMonths: 1 | 3 },
  ): Promise<{
    id: string;
    priceMinor: string;
    termMonths: 1 | 3;
    expiresAt: string;
    replay?: boolean;
  }>;
  createApplication(input: Command & { quoteId: string }): Promise<{
    applicationId: string;
    userId: string;
    quoteId: string;
    status: "pending";
    replay: boolean;
  }>;
}
export type ExpertApplicantReply =
  | {
      status: "handled";
      text: string;
      entities?: {
        type: "text_link";
        offset: number;
        length: number;
        url: string;
      }[];
      replyMarkup?:
        | {
            inline_keyboard: {
              text: string;
              callback_data?: string;
              url?: string;
              copy_text?: { text: string };
            }[][];
          }
        | { remove_keyboard: true };
    }
  | {
      status:
        "disabled" | "unavailable" | "rejected" | "unhandled" | "duplicate";
      text?: never;
    };
const CONSENT_BUTTON_EXPIRED =
  "Эта кнопка больше не действует. Новое согласие не записано. Отправьте /start, чтобы проверить статус регистрации.";
const REFERRAL_CODE_REJECTED =
  "Не удалось применить промокод. Чтобы продолжить, отправьте /start.";
const referralRejections = new Set([
  "promo_attribution_locked",
  "promo_invalid_request",
  "promo_code_unavailable",
  "promo_self_referral",
]);
const CONSENT_TEXT_UNAVAILABLE =
  "Текст согласия сейчас нельзя показать: сохранённая версия не проходит проверку целостности или кодировки. Согласие не записано. После публикации исправной версии отправьте /start.";
const pendingVerification = (): ExpertApplicantReply => ({
  status: "handled",
  text: "Ваша анкета ожидает проверки. Тарифы пока недоступны; сохранённые ответы остаются на месте.",
  replyMarkup: { remove_keyboard: true },
});
const recoverableConsentFailure = (error: unknown): boolean => {
  const message = error instanceof Error ? error.message : "";
  const cause =
    error instanceof Error && error.cause instanceof Error
      ? error.cause.message
      : "";
  const text = `${message}\n${cause}`;
  return [
    "promo_consent_unavailable",
    "consent_presentation_invalid",
    "promo_identity_unavailable",
    "promo_invalid_request",
  ].some((code) => text.includes(code));
};
const activeResidentText = (url: string | undefined) =>
  url && /^https:\/\/t\.me\/[A-Za-z0-9_]{5,64}$/u.test(url)
    ? `Вы уже активный резидент ии-Тони. Работайте в боте эксперта: ${url}`
    : "Вы уже активный резидент ии-Тони. Работайте в боте эксперта.";
const uuid =
  "[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}";
const tariff = new RegExp(`^/tariff (${uuid}) (1|3)$`, "u");
const apply = new RegExp(`^/apply (${uuid})$`, "u");

export function createExpertApplicantService(deps: {
  enabled: boolean;
  separatedSales?: {
    handle(input: ResidentFormInput): Promise<ExpertApplicantReply | null>;
  };
  verificationForm?: {
    handle(input: ResidentFormInput): Promise<ExpertApplicantReply | null>;
  };
  repository: ExpertApplicantRepository;
  /** BOT-02.2 redirect target for an active resident; https URL of the expert bot. */
  activeResidentBotUrl?: string;
  /** WAIT-T05: free text → FAQ answer, else manager handoff. */
  faq?: readonly ExpertPromoFaqEntry[] | true;
  waitlistV4?: WaitlistV4Config;
  requestOfferedGuide?(
    scope: ExpertApplicantScope,
  ): Promise<"queued" | "delivered" | "unavailable">;
  personalOffers?: {
    readPromoIdentity(
      scope: ExpertApplicantScope,
    ): Promise<PersonalOfferView | null>;
  };
}) {
  const consentNotice = (text: string): ExpertApplicantReply => ({
    status: "handled",
    text,
    ...(deps.waitlistV4
      ? { replyMarkup: { remove_keyboard: true as const } }
      : {}),
  });
  return {
    async handle(
      input: ExpertApplicantScope & {
        updateId: number;
        text: string;
        callbackData?: string;
        firstName?: string;
        media?: ResidentDocument;
      },
    ): Promise<ExpertApplicantReply> {
      if (!deps.enabled) return { status: "disabled" };
      if (
        !/^[1-9]\d{0,15}$/u.test(input.botId) ||
        !Number.isSafeInteger(Number(input.botId)) ||
        !Number.isSafeInteger(input.updateId) ||
        input.updateId < 0 ||
        !/^[1-9]\d{0,19}$/u.test(input.telegramUserId) ||
        input.chatId !== input.telegramUserId ||
        !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/u.test(input.botKey) ||
        typeof input.text !== "string" ||
        input.text.length > (deps.verificationForm ? 3000 : 256) ||
        (input.firstName !== undefined &&
          (typeof input.firstName !== "string" ||
            input.firstName.length < 1 ||
            input.firstName.length > 64 ||
            /[\p{Cc}\p{Cf}]/u.test(input.firstName)))
      )
        return { status: "rejected" };
      const { botId, botKey, telegramUserId, chatId, updateId } = input;
      const directStart =
        deps.waitlistV4 &&
        ((input.text === "/start" && input.callbackData === undefined) ||
          (input.text === "" && input.callbackData === "wl:first"));
      const scope = { botId, botKey, telegramUserId, chatId };
      const digest = createHash("sha256").update(input.text).digest("hex");
      const command = () => ({
        ...scope,
        requestKey: `${botId}:${updateId}`,
        requestDigest: digest,
      });
      try {
        // Pre-launch v4 is an explicit configuration: legacy sales composition is
        // unchanged until the release owner switches this funnel on.
        if (deps.waitlistV4) {
          if (input.text === "" && input.callbackData === "wl:guide") {
            const state =
              (await deps.requestOfferedGuide?.(scope)) ?? "unavailable";
            const response = {
              queued: "Запрос на гайд принят.",
              delivered: "Гайд уже отправлен в этот чат.",
              unavailable: "Сейчас гайд недоступен.",
            };
            return { status: "handled", text: response[state] };
          }
          if (
            !input.callbackData &&
            /^нет$/iu.test(input.text.trim()) &&
            (await deps.repository.hasPendingEnrollmentConsent?.(scope))
          )
            return consentNotice(
              "Без согласия мы не будем присылать вам информационные сообщения. Чтобы вернуться к выбору, отправьте /start.",
            );
          // Telegram callbacks arrive with an empty message text. The button
          // payload is callback_data; without this copy the consent press is ignored.
          if (
            input.text.length === 0 &&
            typeof input.callbackData === "string" &&
            input.callbackData.startsWith("wl:")
          )
            input = { ...input, text: input.callbackData };
          const channelUrl = deps.waitlistV4.channelUrl;
          const consentCallback =
            /^wl:(consent|decline):([A-Za-z0-9_-]{16,128})$/u.exec(input.text);
          if (consentCallback)
            input = {
              ...input,
              text: `/consent ${consentCallback[2]} ${consentCallback[1] === "consent" ? "granted" : "denied"}`,
            };
          else if (input.text === "wl:first")
            input = { ...input, text: "/start" };
          else if (input.text === "wl:code")
            return {
              status: "handled",
              text: "Отправьте промокод коллеги одним сообщением.",
            };
          else if (input.text === "wl:wait" || input.text === "wl:optout") {
            if (!deps.repository.optOutReferral)
              return { status: "unavailable" };
            if (!(await deps.repository.optOutReferral(scope)))
              return consentNotice(
                "Сначала зарегистрируйтесь: отправьте /start.",
              );
            return {
              status: "handled",
              text:
                input.text === "wl:optout"
                  ? "Принято. Тогда просто ждите нашего общего анонса о старте демо-доступа. Хорошего дня! ☕️"
                  : waitlistV4Text.wait,
            };
          }
          const choice = /^wl:template:(1|2)$/u.exec(input.text);
          const wantsMaterials =
            Boolean(choice) ||
            input.text === "wl:materials" ||
            input.text.trim().toLocaleUpperCase("ru-RU") === "ПРОМОКОД";
          if (wantsMaterials) {
            const registration = await deps.repository.register(command());
            if (!choice) {
              return {
                status: "handled",
                text: waitlistV4Text.templateChoice,
                replyMarkup: {
                  inline_keyboard: [
                    [
                      {
                        text: "Вариант 1 — Информативный",
                        callback_data: "wl:template:1",
                      },
                    ],
                    [
                      {
                        text: "Вариант 2 — Личный/Теплый",
                        callback_data: "wl:template:2",
                      },
                    ],
                  ],
                },
              };
            }
            const displayCode = waitlistDisplayRefCode(
              registration.userId,
              registration.refCode,
            );
            return {
              status: "handled",
              text: `Вот ваш персональный промокод: ${displayCode}\n\n${renderWaitlistInvite(Number(choice[1]) as WaitlistInviteVariant, displayCode, channelUrl)}\n\n${waitlistV4Text.materialsFooter}`,
            };
          }
        }
        const shortReferral =
          /^(?:\/start )?(REF_[A-Za-zА-Яа-яЁё][0-9]{5})$/u.exec(
            input.text.trim(),
          );
        const promoCommand =
          Boolean(shortReferral) ||
          /^(?:\/(?:start|consent)(?: |$)|\/optout_ref$|\/gender (?:female|male)$|promo_[0-9a-f]{32}$|REF_[0-9a-fA-F]{12}$)/u.test(
            input.text.trim(),
          );
        if (deps.separatedSales && !promoCommand) {
          const sales = await deps.separatedSales.handle(input);
          if (sales) return sales;
        }
        if (
          deps.verificationForm &&
          !(deps.separatedSales && input.text.startsWith("/profile")) &&
          !promoCommand
        ) {
          const form = await deps.verificationForm.handle(input);
          if (form) return form;
        }
        if (
          input.text === "Мой актуальный тариф" ||
          input.text === "/my_tariff"
        ) {
          const offer = await deps.personalOffers?.readPromoIdentity(scope);
          if (!offer && (await deps.repository.isVerificationPending?.(scope)))
            return pendingVerification();
          if (offer === undefined) return { status: "unavailable" };
          return {
            status: "handled",
            text: offer
              ? renderPersonalOffer(offer)
              : "Сейчас для вас нет персонального предложения по тарифу.",
          };
        }
        const profile =
          /^\/profile ([a-zA-Z0-9_-]{1,100}) (0|1) (online_only|offline|hybrid) ([0-9]{1,18}) (expert|space)$/u.exec(
            input.text,
          );
        if (profile) {
          if (!deps.repository.saveProfile) return { status: "unavailable" };
          const result = await deps.repository.saveProfile({
            ...command(),
            cityCode: profile[1]!,
            millionCity: profile[2] === "1",
            serviceFormat: profile[3] as "online_only" | "offline" | "hybrid",
            ticketMinor: profile[4]!,
            participantKind: profile[5] as "expert" | "space",
          });
          return result.replay
            ? { status: "duplicate" }
            : {
                status: "handled",
                text: `Квалификация ревизии ${result.revision} сохранена для проверки менеджером.`,
              };
        }
        if (input.text.startsWith("/profile")) return { status: "rejected" };
        const gender = /^\/gender (female|male)$/u.exec(input.text.trim());
        if (gender && deps.repository.saveFunnelProfile)
          return {
            status: "handled",
            text: (await deps.repository.saveFunnelProfile(scope, {
              gender: gender[1] as "female" | "male",
            }))
              ? "Спасибо, данные профиля сохранены."
              : "Сначала зарегистрируйтесь: отправьте /start.",
          };
        if (
          input.text.trim() === "/optout_ref" &&
          deps.repository.optOutReferral
        )
          return {
            status: "handled",
            text: (await deps.repository.optOutReferral(scope))
              ? "Готово: напоминания о реферальной программе отключены."
              : "Сначала зарегистрируйтесь: отправьте /start.",
          };
        // WAIT-002: after consent a typed inviter code converges with /start promo_….
        const typedCode =
          /^(promo_[0-9a-f]{32}|REF_[A-Za-z0-9_-]{4,48})$/u.exec(
            input.text.trim(),
          );
        const start =
          shortReferral ??
          /^\/start(?: ((?:promo|REF)_[A-Za-z0-9_-]{8,48}))?$/u.exec(
            input.text,
          ) ??
          (typedCode ? [input.text, typedCode[1]] : null);
        if (start) {
          if (await deps.repository.isActiveResident?.(scope))
            return {
              status: "handled",
              text: activeResidentText(deps.activeResidentBotUrl),
            };
          const enrollmentCommand = {
            ...command(),
            ...(start[1]
              ? { refCode: shortReferral ? start[1].toUpperCase() : start[1] }
              : {}),
          };
          const rejectedInputCode = (error: unknown): null => {
            if (
              deps.waitlistV4 &&
              start[1] &&
              error instanceof Error &&
              referralRejections.has(error.message)
            )
              return null;
            throw error;
          };
          const enrollment = await deps.repository
            .beginEnrollment(enrollmentCommand)
            .catch(rejectedInputCode);
          if (!enrollment) return consentNotice(REFERRAL_CODE_REJECTED);
          if (enrollment.kind === "waiting_content")
            return consentNotice(
              deps.waitlistV4
                ? "Текст согласия пока недоступен. Попробуйте отправить /start позже."
                : "TODO: Wait for Prompt Spec",
            );
          if (enrollment.kind === "consent_denied")
            return consentNotice(waitlistV4Text.declined);
          if (enrollment.kind === "consent_pending")
            return { status: "duplicate" };
          if (enrollment.kind === "consent_text_unavailable")
            return consentNotice(CONSENT_TEXT_UNAVAILABLE);
          if (enrollment.kind === "consent_required") {
            if (
              !consentDocumentPublishable(
                enrollment.document.title,
                enrollment.document.body,
              )
            )
              return consentNotice(CONSENT_TEXT_UNAVAILABLE);
            const text = `${enrollment.document.title}\n${enrollment.document.body}\nСогласиться: /consent ${enrollment.token} granted\nОтказаться: /consent ${enrollment.token} denied`;
            if (deps.waitlistV4) {
              const { documentKey, version, textSha256, title, body } =
                enrollment.document;
              if (
                documentKey !== "consent.client_messaging" ||
                !Number.isSafeInteger(version) ||
                version < 1 ||
                createHash("sha256").update(body, "utf8").digest("hex") !==
                  textSha256
              )
                return consentNotice(CONSENT_TEXT_UNAVAILABLE);
              const intro = waitlistV4Text.welcome + "\n\n";
              const privacy = "Политика конфиденциальности";
              return {
                status: "handled",
                text: intro + privacy + "\n" + title,
                entities: [
                  {
                    type: "text_link",
                    offset: intro.length,
                    length: privacy.length,
                    url:
                      deps.waitlistV4.privacyUrl ??
                      "https://ii-tonya.ru/privacy",
                  },
                  {
                    type: "text_link",
                    offset: intro.length + privacy.length + 1,
                    length: title.length,
                    url: `https://ii-tonya.ru/v1/public/consent/client-messaging/v${version}/${textSha256}`,
                  },
                ],
                replyMarkup: {
                  inline_keyboard: [
                    [
                      {
                        text: "Согласен(на), поехали",
                        callback_data: `wl:consent:${enrollment.token}`,
                      },
                    ],
                    [
                      {
                        text: "Не согласен",
                        callback_data: `wl:decline:${enrollment.token}`,
                      },
                    ],
                  ],
                },
              };
            }
            // Preserve the complete approved notice. Never truncate legal text.
            if (text.length > 4096)
              return { status: "handled", text: "TODO: Wait for Prompt Spec" };
            return { status: "handled", text };
          }
          const result = await deps.repository
            .register({
              ...enrollmentCommand,
              ...(directStart ? { directStart: true } : {}),
            })
            .catch(rejectedInputCode);
          if (!result) return consentNotice(REFERRAL_CODE_REJECTED);
          if (input.firstName)
            await deps.repository.saveFunnelProfile?.(scope, {
              firstName: input.firstName,
            });
          const guide =
            result.guideStatus === "waiting_content"
              ? "TODO: Wait for PDF"
              : result.guideStatus === "delivered"
                ? "Доставка гайда подтверждена."
                : "";
          const bonus =
            result.bonusStatus === "frozen"
              ? "Предварительные 100 бонусов заморожены и входят в квалифицированное вознаграждение; доступного баланса пока нет."
              : "";
          const registrationText =
            `Ваш промокод: ${result.refCode}. Уникальных регистраций: ${result.referralCount}. ${guide} ${bonus}`.trim();
          if (deps.waitlistV4) {
            let greeting: string = waitlistV4Text.pioneer;
            if (result.replay && !result.attribution)
              greeting = "Вы в списке ожидания.";
            else if (
              start[1] &&
              (result.attribution === "kept" ||
                result.attribution === "ignored_late_start")
            )
              greeting = waitlistV4Text.repeatCode;
            else if (result.attribution === "created" || start[1])
              greeting = waitlistV4Text.accepted;
            return {
              status: "handled",
              text: `${greeting}\n\n${waitlistV4Text.referralOffer}`,
              replyMarkup: {
                inline_keyboard: [
                  [
                    {
                      text: "Да, дай мне промокод и текст",
                      callback_data: "wl:materials",
                    },
                  ],
                  [
                    {
                      text: "Пока нет, хочу подождать старта",
                      callback_data: "wl:wait",
                    },
                  ],
                ],
              },
            };
          }
          if (deps.separatedSales) {
            const sales = await deps.separatedSales.handle(input);
            if (sales) return sales;
          }
          if (deps.verificationForm) {
            const form = await deps.verificationForm.handle(input);
            if (form)
              return form.status === "handled"
                ? { ...form, text: `${registrationText}\n\n${form.text}` }
                : form;
          }
          if (await deps.repository.isVerificationPending?.(scope)) {
            const pending = pendingVerification();
            return pending.status === "handled"
              ? { ...pending, text: `${registrationText}\n\n${pending.text}` }
              : pending;
          }
          if (result.replay) return { status: "duplicate" };
          return {
            status: "handled",
            text: `Ваш промокод: ${result.refCode}. Уникальных регистраций: ${result.referralCount}. Тарифы: /tariffs. ${guide} ${bonus}`.trim(),
          };
        }
        const consent =
          /^\/consent ([A-Za-z0-9_-]{16,128}) (granted|denied)$/u.exec(
            input.text,
          );
        if (consent) {
          try {
            const result = await deps.repository.completeEnrollment({
              ...command(),
              token: consent[1]!,
              decision: consent[2] as "granted" | "denied",
            });
            if (result.kind === "expired")
              return consentNotice(CONSENT_BUTTON_EXPIRED);
            // Same update retried after a lost webhook still shows the next step.
            // The repository replay does not insert a second grant.
            if (result.replay && !deps.waitlistV4)
              return { status: "duplicate" };
            if (result.kind === "denied")
              return consentNotice(
                deps.waitlistV4
                  ? waitlistV4Text.declined
                  : "Отказ сохранён. Регистрация и начисления не выполнены.",
              );
            if (!deps.waitlistV4)
              return {
                status: "handled",
                text: "Согласие сохранено. Есть реферальный код коллеги? Отправьте его сообщением (promo_…). Нет кода — отправьте /start, и вы станете первопроходцем.",
              };
            return {
              status: "handled",
              text: waitlistV4Text.askPromo,
              replyMarkup: {
                inline_keyboard: [
                  [{ text: "Да, есть промокод", callback_data: "wl:code" }],
                  [{ text: "Нет, я первый/первая", callback_data: "wl:first" }],
                ],
              },
            };
          } catch (error) {
            if (
              error instanceof Error &&
              error.message === "consent_document_encoding_invalid"
            )
              return consentNotice(CONSENT_TEXT_UNAVAILABLE);
            if (recoverableConsentFailure(error))
              return consentNotice(CONSENT_BUTTON_EXPIRED);
            throw error;
          }
        }
        if (input.text === "/tariffs") {
          const result = await deps.repository.listTariffs(command());
          if (result.replay) return { status: "duplicate" };
          return {
            status: "handled",
            text: result.tariffs.length
              ? result.tariffs
                  .slice(0, 10)
                  .map(
                    (t) =>
                      `${t.displayName.slice(0, 100)}\n1 мес.: /tariff ${t.id} 1\n3 мес.: /tariff ${t.id} 3`,
                  )
                  .join("\n\n")
              : "Доступных предложений пока нет.",
          };
        }
        const selection = tariff.exec(input.text);
        if (selection) {
          const quote = await deps.repository.createQuote({
            ...command(),
            tariffVersionId: selection[1]!,
            termMonths: Number(selection[2]) as 1 | 3,
          });
          if (quote.replay) return { status: "duplicate" };
          return {
            status: "handled",
            text: `Предложение ${quote.id}: ${quote.priceMinor} коп., срок ${quote.termMonths} мес. Действует до ${quote.expiresAt}. Для заявки: /apply ${quote.id}`,
          };
        }
        const application = apply.exec(input.text);
        if (application) {
          const result = await deps.repository.createApplication({
            ...command(),
            quoteId: application[1]!,
          });
          if (result.replay) return { status: "duplicate" };
          return {
            status: "handled",
            text: `Заявка ${result.applicationId} ожидает проверки менеджером. Мы сообщим решение в этот чат; следующие шаги будут доступны после подтверждения.`,
          };
        }
        if (deps.faq && !input.text.startsWith("/") && input.text.trim()) {
          const answer = matchExpertPromoFaq(
            input.text,
            deps.faq === true ? undefined : deps.faq,
          );
          if (answer) return { status: "handled", text: answer };
          if (
            await deps.repository.recordManagerQuestion?.(
              scope,
              input.text.trim().slice(0, 3000),
            )
          )
            return {
              status: "handled",
              text: "Спасибо за вопрос! Передал его менеджеру, ответ придёт в этот чат.",
            };
        }
        return {
          status: /^\/(?:start|tariff|tariffs|apply|consent)(?: |$)/u.test(
            input.text,
          )
            ? "rejected"
            : "unhandled",
        };
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "resident_verification_required"
        )
          return pendingVerification();
        if (
          error instanceof Error &&
          error.message === "consent_document_encoding_invalid"
        )
          return consentNotice(CONSENT_TEXT_UNAVAILABLE);
        return { status: "unavailable" };
      }
    },
  };
}
export type ExpertApplicantService = ReturnType<
  typeof createExpertApplicantService
>;

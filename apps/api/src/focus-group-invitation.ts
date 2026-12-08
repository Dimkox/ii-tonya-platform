import {
  managerQuestionButton,
  organicInterestButton,
  organicOfferText,
  partnerOfferText,
  type FocusGroupContactKind,
} from "./focus-group-contact-text.js";
import type { LmResult } from "./lm-promo-dialog.js";

export type FocusGroupCheckout = (
  plan: "full" | "split",
  installment: 1 | 2,
  receiptEmail?: string,
) => Promise<Extract<LmResult, { kind: "message" }>>;

const paymentButtons = [
  [
    {
      text: "Условия участия",
      url: "https://ii-tonya.ru/oferta#focus-group-appendix",
    },
  ],
  [
    {
      text: "Хочу оплатить сразу (48 000 ₽)",
      callback_data: "fg:pay:full",
    },
  ],
  [
    {
      text: "Оплатить в рассрочку (2 x 25 000 ₽)",
      callback_data: "fg:pay:split",
    },
  ],
];

export async function focusGroupInvitation(
  text: string,
  callback: string | undefined,
  enter: (code: string | null) => Promise<string | null>,
  checkout?: FocusGroupCheckout,
  decline?: () => Promise<boolean>,
  requestContact?: (kind: FocusGroupContactKind) => Promise<boolean>,
  publicPartnerName?: () => Promise<string | null>,
  hasSubmittedInterest?: () => Promise<boolean>,
): Promise<Extract<LmResult, { kind: "message" }> | null> {
  if (
    requestContact &&
    (callback === "fg:interest:self" || callback === "fg:interest:manager")
  ) {
    const kind =
      callback === "fg:interest:self"
        ? "fg_interest_self_service"
        : "fg_question_manager";
    const saved = await requestContact(kind);
    return {
      kind: "message",
      text: saved
        ? "Ваш запрос принят. Менеджер свяжется с вами в Telegram и ответит на вопросы о фокус-группе."
        : "Запрос сейчас недоступен. Проверьте приглашение и срок набора.",
      buttons:
        saved && kind === "fg_interest_self_service" && checkout
          ? paymentButtons
          : [],
    };
  }
  if (decline && callback === "fg:decline") {
    const waiting = await decline();
    return {
      kind: "message",
      text: waiting
        ? "Принято. Вы останетесь в списке ожидания. Скоро мы откроем общий демо-доступ, и мы свяжемся с вами."
        : "Отказ от предложения недоступен. Если вы уже оплатили участие, свяжитесь с менеджером.",
      buttons: [],
    };
  }
  if (checkout && callback === "fg:pay:full") return checkout("full", 1);
  if (checkout && callback === "fg:pay:split") return checkout("split", 1);
  if (checkout && callback === "fg:pay:second") return checkout("split", 2);
  if (callback) return null;
  const command = text.trim();
  if (checkout && /^\/fg_receipt(?:\s|$)/u.test(command)) {
    const [, choice, email] = command.split(/ +/u);
    if (
      !["full", "split", "second"].includes(choice ?? "") ||
      !email ||
      email.length > 254 ||
      !/^[^\s@<>]{1,64}@[^\s@<>]+\.[^\s@<>]+$/u.test(email) ||
      command !== `/fg_receipt ${choice} ${email}`
    ) {
      return {
        kind: "message",
        text: "Проверьте адрес и отправьте команду ещё раз по образцу из сообщения об оплате.",
        buttons: [],
      };
    }
    return checkout(
      choice === "full" ? "full" : "split",
      choice === "second" ? 2 : 1,
      email,
    );
  }
  const match =
    /^(?:\/start\s+)?(MG_FG_[0-9]{4}|MP_FG_[A-Z0-9]{1,48}|LM_[1-9][0-9]{0,19}_[A-Z0-9]{4,32})$/iu.exec(
      command,
    );
  const organicReferral =
    /^(?:\/start )?REF_(?:[0-9a-f]{12}|[A-ZА-ЯЁ][0-9]{5})$/iu.test(command);
  const otherStartCode =
    /^\/start (?!REF_|promo_|card_|coupon_|expert_|LM_|MP_|MG_)[A-Za-z0-9_-]{1,64}$/iu.test(
      command,
    );
  if (!match && command !== "/start" && !organicReferral && !otherStartCode)
    return null;
  const source = await enter(match?.[1]?.toUpperCase() ?? null);
  if (
    !source ||
    ((organicReferral || otherStartCode) && source !== "SELF_SERVICE")
  )
    return null;
  const organic = source === "SELF_SERVICE";
  const submitted =
    organic && hasSubmittedInterest ? await hasSubmittedInterest() : false;
  const name =
    !organic && publicPartnerName ? (await publicPartnerName())?.trim() : null;
  const greeting =
    name && /^[\p{L}][\p{L}\p{M} .’'-]{0,63}$/u.test(name)
      ? partnerOfferText.replace(
          "наш партнёр.",
          () => "наш партнёр " + name + ".",
        )
      : partnerOfferText;
  return {
    kind: "message",
    text: organic ? organicOfferText : greeting,
    buttons: [
      ...(checkout && (!organic || submitted) ? paymentButtons : []),
      ...(requestContact && (!organic || !submitted)
        ? [[organic ? organicInterestButton : managerQuestionButton]]
        : []),
      ...(decline
        ? [[{ text: "Не интересно", callback_data: "fg:decline" }]]
        : []),
    ],
  };
}

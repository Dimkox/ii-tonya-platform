import type { LmResult } from "./lm-promo-dialog.js";

export type FocusGroupCheckout = (
  plan: "full" | "split",
  installment: 1 | 2,
  receiptEmail?: string,
) => Promise<Extract<LmResult, { kind: "message" }>>;

export async function focusGroupInvitation(
  text: string,
  callback: string | undefined,
  enter: (code: string | null) => Promise<string | null>,
  checkout?: FocusGroupCheckout,
  decline?: () => Promise<boolean>,
): Promise<Extract<LmResult, { kind: "message" }> | null> {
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
    /^(?:\/start\s+)?(MP_FG_[A-Z0-9]{1,48}|LM_[1-9][0-9]{0,19}_[A-Z0-9]{4,32})$/iu.exec(
      command,
    );
  if (!match && command !== "/start") return null;
  const source = await enter(match?.[1]?.toUpperCase() ?? null);
  if (!source) return null;
  const welcome =
    source === "SELF_SERVICE"
      ? "Приглашаем вас в фокус-группу «ии-Тоня»."
      : "Добро пожаловать в закрытую фокус-группу «ии-Тоня» по приглашению партнёра!";
  return {
    kind: "message",
    text:
      welcome +
      "\n\nГод участия стоит 48 000 ₽ при оплате сразу или 50 000 ₽ двумя взносами по 25 000 ₽. Участники получают доступ к чату основателей, приоритетную ручную проверку профиля и хранение бонусов на 18 месяцев. Первый взнос можно внести до конца 25 декабря по Москве.",
    buttons: [
      ...(checkout
        ? [
            [
              {
                text: "Условия участия",
                url: "https://ii-tonya.ru/oferta#focus-group-appendix",
              },
            ],
            [
              {
                text: "Оплатить сразу · 48 000 ₽",
                callback_data: "fg:pay:full",
              },
            ],
            [
              {
                text: "В рассрочку · 2 × 25 000 ₽",
                callback_data: "fg:pay:split",
              },
            ],
          ]
        : []),
      ...(decline
        ? [[{ text: "Не интересно", callback_data: "fg:decline" }]]
        : []),
    ],
  };
}

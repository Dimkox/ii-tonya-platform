import type { LmResult } from "./lm-promo-dialog.js";

export type FocusGroupCheckout = (
  plan: "full" | "split",
  installment: 1 | 2,
) => Promise<Extract<LmResult, { kind: "message" }>>;

export async function focusGroupInvitation(
  text: string,
  callback: string | undefined,
  enter: (code: string | null) => Promise<string | null>,
  checkout?: FocusGroupCheckout,
): Promise<Extract<LmResult, { kind: "message" }> | null> {
  if (checkout && callback === "fg:pay:full") return checkout("full", 1);
  if (checkout && callback === "fg:pay:split") return checkout("split", 1);
  if (checkout && callback === "fg:pay:second") return checkout("split", 2);
  if (callback) return null;
  const command = text.trim();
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
    buttons: checkout
      ? [
          [{ text: "Оплатить сразу · 48 000 ₽", callback_data: "fg:pay:full" }],
          [
            {
              text: "В рассрочку · 2 × 25 000 ₽",
              callback_data: "fg:pay:split",
            },
          ],
        ]
      : [],
  };
}

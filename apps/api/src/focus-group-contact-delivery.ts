import {
  organicInterestButton,
  organicOfferText,
  type FocusGroupContactKind,
} from "./focus-group-contact-text.js";

type Content =
  | { kind: "offer" }
  | { kind: FocusGroupContactKind; participant: string; niche: string | null };
type Outcome =
  { status: "delivered" | "unknown" } | { status: "retry"; seconds: number };

export async function sendFocusGroupContact(
  token: string,
  recipient: string,
  content: Content,
  send: typeof fetch = globalThis.fetch,
): Promise<Outcome> {
  const privateId = /^[1-9][0-9]{0,15}$/u;
  if (
    !privateId.test(recipient) ||
    (content.kind !== "offer" && !privateId.test(content.participant))
  ) {
    throw new Error("fg_consultation_recipient_invalid");
  }
  const organic = content.kind === "fg_interest_self_service";
  const text =
    content.kind === "offer"
      ? organicOfferText
      : [
          organic
            ? "👤 Новый лид FG (Self-service)"
            : "👤 Вопрос менеджеру о фокус-группе",
          "User ID: " + content.participant,
          "Ниша: " +
            (content.niche
              ?.replace(/[\r\n\t]/gu, " ")
              .trim()
              .slice(0, 120) || "не указана"),
          "Источник: " +
            (organic ? "Organic (PDF waitlist)" : "приглашение партнёра"),
          organic
            ? "Эксперт самостоятельно выбирает категорию и оплачивает участие в промоботе."
            : "Эксперт попросил связаться с ним и ответить на вопросы.",
        ].join("\n");
  const buttons =
    content.kind === "offer"
      ? [
          [organicInterestButton],
          [{ text: "Не интересно", callback_data: "fg:decline" }],
        ]
      : [
          [
            {
              text: "Написать участнику",
              url: "tg://user?id=" + content.participant,
            },
          ],
        ];
  async function request(withButtons: boolean) {
    const response = await send(
      "https://api.telegram.org/bot" + token + "/sendMessage",
      {
        method: "POST",
        redirect: "error",
        signal: AbortSignal.timeout(15000),
        headers: { "content-type": "application/json" },
        body: JSON.stringify({
          chat_id: recipient,
          protect_content: true,
          text,
          ...(withButtons
            ? { reply_markup: { inline_keyboard: buttons } }
            : {}),
        }),
      },
    );
    const data = (await response.json()) as {
      ok?: boolean;
      error_code?: number;
      description?: string;
      parameters?: { retry_after?: number };
      result?: { message_id?: number; chat?: { id?: number; type?: string } };
    };
    return { response, data };
  }
  try {
    let { response, data } = await request(true);
    // Telegram explicitly rejected the entire keyboard. Re-send this private
    // staff card without the link, keeping both the request and its recipient.
    if (
      content.kind !== "offer" &&
      response.status === 400 &&
      data.ok === false &&
      data.error_code === 400 &&
      typeof data.description === "string" &&
      /BUTTON_USER_PRIVACY_RESTRICTED|USER_PRIVACY_RESTRICTED|BUTTON_URL_INVALID|inline keyboard button URL .{1,160} is invalid/iu.test(
        data.description,
      )
    ) {
      ({ response, data } = await request(false));
    }
    const backoff = data.parameters?.retry_after;
    if (
      response.status === 429 &&
      data.ok === false &&
      data.error_code === 429 &&
      backoff !== undefined &&
      Number.isSafeInteger(backoff) &&
      backoff > 0 &&
      backoff <= 86400
    ) {
      return { status: "retry", seconds: backoff };
    }
    const receipt = data.result;
    if (
      response.ok &&
      data.ok === true &&
      Number.isSafeInteger(receipt?.message_id) &&
      Number(receipt?.message_id) > 0 &&
      receipt?.chat?.type === "private" &&
      String(receipt.chat.id) === recipient
    ) {
      return { status: "delivered" };
    }
  } catch {
    // Telegram may have delivered the message even if its response was lost.
  }
  return { status: "unknown" };
}

import type {
  createPromoSupportStore,
  PromoSupportDelivery,
} from "./promo-support-store.js";

type TelegramMessage = {
  chat?: { id?: number; type?: string };
  from?: { id?: number; is_bot?: boolean };
  text?: string;
  reply_to_message?: TelegramMessage;
  forward_origin?: unknown;
  forward_date?: unknown;
  is_automatic_forward?: unknown;
  via_bot?: unknown;
  sender_chat?: unknown;
};

export type SupportDelivery = PromoSupportDelivery;
type Store = ReturnType<typeof createPromoSupportStore>;
type PrivateReply = {
  method: "sendMessage";
  chat_id: string;
  text: string;
  protect_content: true;
  link_preview_options: { is_disabled: true };
  reply_markup?: { force_reply: true; selective: true };
};
export type SupportHandler = (
  message: TelegramMessage,
  botId: string,
  chatId: string,
  updateId: number,
) => Promise<PrivateReply | { accepted: true; duplicate: true } | null>;
const userPrompt =
  "Какой у вас вопрос? Ответьте на это сообщение одним текстом до 3000 символов. Его прочитает менеджер проекта. Не присылайте пароли, данные карты или документы.";
const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/u;
const marker = "Обращение № ";
function plain(chat_id: string, text: string): PrivateReply {
  return {
    method: "sendMessage",
    chat_id,
    text,
    protect_content: true,
    link_preview_options: { is_disabled: true },
  };
}
function prompt(chatId: string, text: string): PrivateReply {
  return {
    ...plain(chatId, text),
    reply_markup: { force_reply: true, selective: true },
  };
}
function direct(message: TelegramMessage) {
  return (
    message.forward_origin === undefined &&
    message.forward_date === undefined &&
    message.is_automatic_forward !== true &&
    message.via_bot === undefined &&
    message.sender_chat === undefined
  );
}
function originalPrompt(
  p: TelegramMessage | undefined,
  botId: string,
  chatId: string,
) {
  return (
    !!p &&
    direct(p) &&
    p.from?.is_bot === true &&
    String(p.from.id) === botId &&
    p.chat?.type === "private" &&
    String(p.chat.id) === chatId
  );
}
function validBody(value: string) {
  return (
    value.length > 0 &&
    value.length <= 3000 &&
    !/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/u.test(value)
  );
}
function commandParts(text: string, username: string) {
  const match = /^(\/\w+)(?:@(\w+))?(?:\s+([\s\S]*))?$/u.exec(text);
  if (!match || (match[2] && match[2].toLowerCase() !== username)) return null;
  return { name: match[1], arg: match[3]?.trim() ?? "" };
}
export function isPromoSupportMessage(message: TelegramMessage) {
  const name = commandParts(
    message.text ?? "",
    "ii_tonya_expert_promo_bot",
  )?.name;
  return (
    name === "/help" ||
    name === "/support" ||
    (!message.text?.startsWith("/") &&
      message.reply_to_message?.text === userPrompt)
  );
}
export async function sendSupportMessage(
  token: string,
  body: Record<string, unknown>,
): Promise<SupportDelivery> {
  try {
    const response = await fetch(
      "https://api.telegram.org/bot" + token + "/sendMessage",
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(body),
        redirect: "error",
        signal: AbortSignal.timeout(10000),
      },
    );
    const data = (await response.json()) as {
      ok?: boolean;
      error_code?: number;
      parameters?: { retry_after?: number };
      result?: { message_id?: number; chat?: { id?: number; type?: string } };
    };
    if (
      response.ok &&
      data.ok === true &&
      Number.isSafeInteger(data.result?.message_id) &&
      Number(data.result?.message_id) > 0 &&
      data.result?.chat?.type === "private" &&
      String(data.result.chat.id) === body.chat_id
    )
      return "sent";
    if (data.ok === false && data.error_code === response.status) {
      if (response.status === 429) {
        const delay = data.parameters?.retry_after ?? 60;
        if (Number.isSafeInteger(delay) && delay > 0 && delay <= 86400)
          return { retryAfterSeconds: delay };
        return "definitely_not_sent";
      }
      if (response.status === 400 || response.status === 403)
        return "definitely_not_sent";
    }
  } catch {
    /* A closed connection may follow a successful Telegram delivery. */
  }
  return "unknown";
}

const help =
  "/start — начать или продолжить работу с ботом.\n/support — написать менеджеру о регистрации, гайде, приглашениях или оплате. Ответ придёт в этот личный чат.";
export const unavailablePromoSupport: SupportHandler = async (
  message,
  _bot,
  chatId,
) => {
  if (!isPromoSupportMessage(message)) return null;
  const cmd = commandParts(message.text ?? "", "ii_tonya_expert_promo_bot");
  return plain(
    chatId,
    cmd?.name === "/help"
      ? help
      : "Поддержка временно недоступна. Попробуйте /support позже.",
  );
};
export function createPromoSupport(
  store: Store,
  dest: { promoToken: string; staffToken: string; managerId: string },
  send = sendSupportMessage,
) {
  const promo: SupportHandler = async (message, botId, chatId, updateId) => {
    if (!isPromoSupportMessage(message)) return null;
    const cmd = commandParts(message.text ?? "", "ii_tonya_expert_promo_bot");
    if (cmd?.name === "/help") return plain(chatId, help);
    if (message.from?.is_bot !== false)
      return plain(chatId, "Откройте /support в личном чате с ботом.");
    if (
      !direct(message) ||
      (cmd?.name !== "/support" &&
        !originalPrompt(message.reply_to_message, botId, chatId))
    )
      return plain(
        chatId,
        "Чтобы задать свой вопрос, выберите /support в личном чате.",
      );
    const body =
      cmd?.name === "/support" ? cmd.arg : (message.text?.trim() ?? "");
    if (!validBody(body)) return prompt(chatId, userPrompt);
    const ticket = await store.open({
      telegramUserId: chatId,
      updateId,
      question: body,
    });
    if (!ticket)
      return plain(
        chatId,
        "Для ответа в этом чате сначала нажмите /start и подтвердите согласие, затем повторите /support.",
      );
    if (!ticket.created) return { accepted: true, duplicate: true };
    return plain(
      chatId,
      "Ваш вопрос сохранён. Менеджер ответит в этом личном чате.",
    );
  };
  const staff: SupportHandler = async (message, botId, chatId) => {
    if (chatId !== dest.managerId || !direct(message)) return null;
    const cmd = commandParts(message.text ?? "", "ii_tonya_staff_bot");
    if (cmd?.name === "/support_queue") {
      if (cmd.arg && !uuid.test(cmd.arg))
        return plain(
          chatId,
          "Для просмотра открытых вопросов используйте /support_queue.",
        );
      const page = await store.listOpen(cmd.arg || null);
      const lines = page.tickets.map(
        (t) =>
          t.question.replace(/\s+/gu, " ").slice(0, 100) +
          "\n/support_read " +
          t.id,
      );
      if (page.next)
        lines.push("Следующая страница: /support_queue " + page.next);
      return plain(chatId, lines.join("\n\n") || "Открытых вопросов пока нет.");
    }
    if (cmd?.name === "/support_read") {
      const ticket = uuid.test(cmd.arg) ? await store.readOpen(cmd.arg) : null;
      if (!ticket)
        return plain(
          chatId,
          "Обращение недоступно. Открытые вопросы — /support_queue.",
        );
      return prompt(
        chatId,
        "Вопрос участника:\n" +
          ticket.question +
          "\n\nОтветьте на это сообщение, чтобы передать ответ участнику.\n" +
          marker +
          ticket.id,
      );
    }
    if (cmd) return null;
    const p = message.reply_to_message;
    const tail = p?.text?.split("\n").at(-1);
    if (!tail?.startsWith(marker) || !originalPrompt(p, botId, chatId))
      return null;
    const id = tail.slice(marker.length);
    if (!uuid.test(id)) return null;
    const body = message.text?.trim() ?? "";
    if (!validBody(body))
      return plain(
        chatId,
        "Ответ должен содержать от 1 до 3000 символов. Ответьте ещё раз на исходный вопрос.",
      );
    const status = await store.reply(id, (target) =>
      send(dest.promoToken, {
        chat_id: target,
        text: "Ответ менеджера:\n" + body,
        protect_content: true,
        link_preview_options: { is_disabled: true },
      }),
    );
    if (typeof status === "object")
      return plain(
        chatId,
        `Telegram ограничил отправку. Повторите ответ через ${status.retryAfterSeconds} сек.`,
      );
    const copy = {
      sent: "Ответ доставлен участнику.",
      unavailable:
        "Обращение недоступно для ответа. Открытые вопросы — /support_queue.",
      definitely_not_sent:
        "Telegram отклонил сообщение. Можно повторить ответ на исходный вопрос.",
      unknown:
        "Telegram не подтвердил доставку. Повторная отправка заблокирована во избежание дубля.",
    };
    return plain(chatId, copy[status]);
  };
  return {
    promo,
    staff,
    notifyNext: () =>
      store.notifyNext((id) =>
        send(dest.staffToken, {
          chat_id: dest.managerId,
          text:
            "Новое обращение в поддержку. Чтобы прочитать вопрос и ответить, отправьте:\n/support_read " +
            id,
          protect_content: true,
          link_preview_options: { is_disabled: true },
        }),
      ),
  };
}

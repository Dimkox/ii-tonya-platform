import type { SupportHandler } from "../promo-support.js";
import { timingSafeEqual } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { createWindowedRateLimiter } from "../rate-limit.js";

export type ContractDecision = "approve" | "reject" | "request_docs";
export interface LmStaffCapability {
  staffBotId: string;
  support?: SupportHandler;
  cardFormLink?: (actor: string, id: string) => string;
  chatId: string;
  managerIds: ReadonlySet<string>;
  webhookSecret: string;
  decide(
    id: string,
    action: ContractDecision,
    reason: string,
    actor: string,
  ): Promise<boolean>;
  decidePayout(
    id: string,
    action: "approve" | "reject" | "bank_declined",
    reason: string,
    actor: string,
  ): Promise<boolean>;
  decideFocusGroupPayout?: (
    batch: string,
    action: "paid" | "defer",
    actor: string,
    reason: string | null,
  ) => Promise<boolean>;
  listFocusGroupConsultations?: (after: string | null) => Promise<string>;
  listAnnulledFocusSeats?: (after: string) => Promise<string[]>;
  setFocusQuota?: (
    category: string,
    capacity: number,
    actor: string,
  ) => Promise<boolean>;
  assignFocusQuota?: (
    category: string,
    target: string,
    actor: string,
  ) => Promise<boolean>;
  requestOnboarding?: (target: string, actor: string) => Promise<boolean>;
  payoutStatus(id: string): Promise<string | undefined>;
  markPaid(id: string, actor: string): Promise<boolean>;
}
type User = { id?: number; is_bot?: boolean };
type Message = {
  from?: User;
  chat?: { id?: number; type?: string };
  text?: string;
  reply_to_message?: Message;
  reply_markup?: { inline_keyboard?: Array<Array<{ callback_data?: string }>> };
};
type Update = {
  update_id?: number;
  message?: Message;
  callback_query?: {
    from?: User;
    message?: Message;
    data?: string;
    id?: string;
  };
};
const uuid = "[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}";
const actionPattern = new RegExp(
  "^lm:(approve|reject|request_docs|pay_approve|pay_reject|pay_failed|paid|confirm_paid):(" +
    uuid +
    ")$",
  "u",
);
const promptPattern = new RegExp(
  "^(?:Подтвердите отсутствие перевода и укажите причину отказа банка|Укажите причину отказа|Укажите, какие документы нужны) ответом на это сообщение\\.\\n\\[ЛМ (reject|request_docs|pay_reject|pay_failed) (" +
    uuid +
    ") (\\d+)\\]$",
  "u",
);

export const lmNotificationWorker: FastifyPluginAsync<{
  drain(): Promise<void>;
}> = async (app, opts) => {
  let active: Promise<void> | undefined;
  let timer: ReturnType<typeof setInterval> | undefined;
  const drain = () => {
    if (active) return;
    active = opts
      .drain()
      .catch(() => {
        app.log.warn("LM notification delivery pending");
      })
      .finally(() => {
        active = undefined;
      });
  };
  app.addHook("onReady", async () => {
    timer = setInterval(drain, 3000);
    timer.unref();
    drain();
  });
  app.addHook("onClose", async () => {
    clearInterval(timer);
    await active;
  });
};

export const lmStaffRoutes: FastifyPluginAsync<{
  capability?: LmStaffCapability;
}> = async (app, opts) => {
  const c = opts.capability;
  if (!c) return;
  const limiter = createWindowedRateLimiter();
  app.post<{ Body: Update }>(
    "/v1/webhooks/telegram/lm-staff",
    {
      bodyLimit: 65536,
      errorHandler: (_err, _req, reply) =>
        reply.code(503).send({ error: "lm_staff_unavailable" }),
    },
    async (req, reply) => {
      const header = req.headers["x-telegram-bot-api-secret-token"];
      if (
        typeof header !== "string" ||
        Buffer.byteLength(header) !== Buffer.byteLength(c.webhookSecret) ||
        !timingSafeEqual(Buffer.from(header), Buffer.from(c.webhookSecret))
      ) {
        return reply.code(401).send({ error: "unauthorized" });
      }
      const b = req.body;
      if (!b || !Number.isSafeInteger(b.update_id) || Number(b.update_id) < 0)
        return reply.code(400).send({ error: "invalid_update" });
      const cb = b.callback_query;
      const message = cb?.message ?? b.message;
      const actor = cb?.from ?? b.message?.from;
      const actorId = String(actor?.id);
      if (
        !cb &&
        c.support &&
        c.managerIds.size === 1 &&
        c.managerIds.has(actorId) &&
        actor?.is_bot === false &&
        message?.chat?.type === "private" &&
        String(message.chat.id) === actorId &&
        typeof message.text === "string" &&
        (message.text.startsWith("/support_") || message.reply_to_message)
      ) {
        if (!limiter.consume(actorId, 30, 60000))
          return reply.code(429).send({ error: "rate_limited" });
        const supportReply = await c.support(
          message,
          c.staffBotId,
          actorId,
          Number(b.update_id),
        );
        if (supportReply) return supportReply;
      }
      if (
        !cb &&
        c.listFocusGroupConsultations &&
        c.managerIds.size === 1 &&
        c.managerIds.has(actorId) &&
        !actor?.is_bot &&
        message?.chat?.type === "private" &&
        String(message.chat.id) === actorId &&
        typeof message.text === "string"
      ) {
        const page = message.text.match(
          new RegExp("^/fg_leads(?: (" + uuid + "))?$", "u"),
        );
        if (page) {
          if (!limiter.consume(actorId, 30, 60000))
            return reply.code(429).send({ error: "rate_limited" });
          return {
            method: "sendMessage",
            chat_id: actorId,
            protect_content: true,
            text: await c.listFocusGroupConsultations(page[1] ?? null),
          };
        }
      }
      if (
        !cb &&
        c.cardFormLink &&
        message?.chat?.type === "private" &&
        String(message.chat.id) === actorId &&
        c.managerIds.has(actorId) &&
        !actor?.is_bot &&
        typeof message.text === "string"
      ) {
        const id = message.text.match(
          new RegExp("^/card (" + uuid + ")$", "u"),
        )?.[1];
        if (id && limiter.consume(actorId, 30, 60000))
          return {
            method: "sendMessage",
            chat_id: actorId,
            protect_content: true,
            text: "Откройте реквизиты одобренной заявки.",
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "Открыть реквизиты",
                    web_app: { url: c.cardFormLink(actorId, id) },
                  },
                ],
              ],
            },
          };
        return { ok: true };
      }
      if (
        !message ||
        actor?.is_bot ||
        !c.managerIds.has(actorId) ||
        String(message.chat?.id) !== c.chatId ||
        !["group", "supergroup"].includes(message.chat?.type ?? "")
      )
        return { ok: true };
      if (!limiter.consume(actorId, 120, 60000))
        return reply.code(429).send({ error: "rate_limited" });
      const say = (text: string) => ({
        method: "sendMessage",
        chat_id: c.chatId,
        text,
        protect_content: true,
      });
      if (!cb && typeof message.text === "string") {
        const page = message.text.match(
          /^\/fg_overdue(?:@ii_tonya_staff_bot)?(?: ([1-9]\d{0,15}))?$/u,
        );
        if (page && c.listAnnulledFocusSeats) {
          const ids = await c.listAnnulledFocusSeats(page[1] ?? "0");
          return say(
            ids.length
              ? "Места аннулированы. Сверьте первый взнос и оформите решение о возврате или переносе в учёте. Telegram ID: " +
                  ids.join(", ") +
                  (ids.length === 20
                    ? "\nПродолжение: /fg_overdue " + ids.at(-1)
                    : "")
              : "Аннулированных мест на этой странице нет.",
          );
        }
        const quota = message.text.match(
          /^\/fg_quota(?:@ii_tonya_staff_bot)? (1[0-9]|20) ([\p{L}\p{N}][\p{L}\p{N} -]{0,63})$/u,
        );
        if (quota && c.setFocusQuota)
          return say(
            (await c.setFocusQuota(quota[2]!.trim(), Number(quota[1]), actorId))
              ? "Квота категории сохранена."
              : "Квота меньше числа занятых мест.",
          );
        const category = message.text.match(
          /^\/fg_category(?:@ii_tonya_staff_bot)? ([1-9]\d{0,15}) ([\p{L}\p{N}][\p{L}\p{N} -]{0,63})$/u,
        );
        if (
          category &&
          c.assignFocusQuota &&
          Number.isSafeInteger(Number(category[1]))
        )
          return say(
            (await c.assignFocusQuota(
              category[2]!.trim(),
              category[1]!,
              actorId,
            ))
              ? "Категория участника сохранена."
              : "Проверьте участника, категорию и действующую бронь.",
          );
        if (
          /^\/fg_(?:category|quota)(?:@ii_tonya_staff_bot)?(?: |$)/u.test(
            message.text,
          ) &&
          c.setFocusQuota
        )
          return say(
            "Настроить места: /fg_quota 20 Название категории\nНазначить участнику: /fg_category Telegram_ID Название категории",
          );
      }
      if (!cb && c.decideFocusGroupPayout && typeof message.text === "string") {
        const decision = message.text.match(
          new RegExp(
            "^/fg_(paid|defer)(?:@ii_tonya_staff_bot)? (" +
              uuid +
              ")(?: (.{1,500}))?$",
            "u",
          ),
        );
        if (decision) {
          const action = decision[1] === "paid" ? "paid" : "defer";
          const reason = decision[3]?.trim() || null;
          if ((action === "defer") !== (reason !== null))
            return say("Для отсрочки укажите причину после номера выплаты.");
          const saved = await c.decideFocusGroupPayout(
            decision[2]!,
            action,
            actorId,
            reason,
          );
          return say(
            saved
              ? "Решение по выплате менеджеру сохранено."
              : "Выплата уже обработана или недоступна.",
          );
        }
      }
      if (!cb && c.requestOnboarding && typeof message.text === "string") {
        const target = message.text.match(
          /^\/start_onboarding(?:@ii_tonya_staff_bot)? ([1-9]\d{0,15})$/u,
        )?.[1];
        if (target && Number.isSafeInteger(Number(target))) {
          const queued = await c.requestOnboarding(target, actorId);
          return say(
            queued
              ? "Заявка на запуск анкеты сохранена."
              : "Участник с подтверждённым первым платежом не найден.",
          );
        }
      }
      const done = (ok: boolean) =>
        say(
          ok
            ? "Решение сохранено."
            : "Заявка уже обработана или действие пока недоступно.",
        );
      if (cb) {
        if (
          !cb.id ||
          String(message.from?.id) !== c.staffBotId ||
          message.from?.is_bot !== true
        )
          return { ok: true };
        if (
          typeof cb.data !== "string" ||
          !Array.isArray(message.reply_markup?.inline_keyboard) ||
          !message.reply_markup.inline_keyboard.some(
            (row) =>
              Array.isArray(row) &&
              row.some((button) => button?.callback_data === cb.data),
          )
        )
          return { ok: true };
        const fg = cb.data.match(
          new RegExp("^fg:(paid|defer):(" + uuid + ")$", "u"),
        );
        if (fg && c.decideFocusGroupPayout) {
          if (fg[1] === "defer")
            return say(
              `Чтобы отложить выплату, отправьте /fg_defer ${fg[2]} и укажите причину.`,
            );
          return done(
            await c.decideFocusGroupPayout(fg[2]!, "paid", actorId, null),
          );
        }
        const match = cb.data.match(actionPattern);
        if (!match) return { ok: true };
        const [, action, id] = match;
        if (!id) return { ok: true };
        if (action === "pay_approve")
          return done(await c.decidePayout(id, "approve", "", actorId));
        if (
          action === "reject" ||
          action === "pay_reject" ||
          action === "pay_failed" ||
          action === "request_docs"
        ) {
          const question =
            action === "pay_failed"
              ? "Подтвердите отсутствие перевода и укажите причину отказа банка"
              : action !== "request_docs"
                ? "Укажите причину отказа"
                : "Укажите, какие документы нужны";
          return {
            ...say(
              question +
                " ответом на это сообщение.\n[ЛМ " +
                action +
                " " +
                id +
                " " +
                actorId +
                "]",
            ),
            reply_markup: { force_reply: true },
          };
        }
        if (action === "paid") {
          const status = await c.payoutStatus(id);
          if (status === "REQUESTED")
            return {
              ...say("Проверьте заявку перед переводом."),
              reply_markup: {
                inline_keyboard: [
                  [
                    {
                      text: "Одобрить выплату",
                      callback_data: "lm:pay_approve:" + id,
                    },
                    { text: "Отклонить", callback_data: "lm:pay_reject:" + id },
                  ],
                ],
              },
            };
          if (status !== "APPROVED_BY_ADMIN") return done(false);
          return {
            ...say(
              "Подтвердите, что деньги по заявке " + id + " уже переведены.",
            ),
            reply_markup: {
              inline_keyboard: [
                [
                  {
                    text: "Подтверждаю перевод",
                    callback_data: "lm:confirm_paid:" + id,
                  },
                ],
              ],
            },
          };
        }
        if (action === "confirm_paid")
          return done(await c.markPaid(id, actorId));
        return done(await c.decide(id, "approve", "", actorId));
      }
      const parent = message.reply_to_message;
      if (
        String(parent?.from?.id) !== c.staffBotId ||
        parent?.from?.is_bot !== true ||
        typeof parent.text !== "string" ||
        typeof message.text !== "string"
      )
        return { ok: true };
      const match = parent.text.match(promptPattern);
      if (!match || match[3] !== actorId || !match[2]) return { ok: true };
      const reason = message.text.trim();
      if (!reason || reason.length > 500)
        return say("Ответьте на исходный запрос текстом от 1 до 500 символов.");
      if (match[1] === "pay_failed")
        return done(
          await c.decidePayout(match[2], "bank_declined", reason, actorId),
        );
      if (match[1] === "pay_reject")
        return done(await c.decidePayout(match[2], "reject", reason, actorId));
      return done(
        await c.decide(
          match[2],
          match[1] === "reject" ? "reject" : "request_docs",
          reason,
          actorId,
        ),
      );
    },
  );
};

import { randomBytes, randomUUID } from "node:crypto";
import Fastify from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { expertApplicantTelegramRoutes } from "./routes/expert-applicant-telegram.js";
import { lmStaffRoutes } from "./routes/lm-staff.js";
import {
  createPromoSupport,
  sendSupportMessage,
  type SupportDelivery,
} from "./promo-support.js";

const secret = randomBytes(24).toString("hex");
const id = randomUUID();
const actor = 82731;
const manager = 38276;
const promoId = 77765;
const staffId = 77766;
const question = "Как поменять время консультации?";
const answer = "Время можно выбрать в личном сообщении.";
const apps: ReturnType<typeof Fastify>[] = [];
afterEach(async () => {
  vi.unstubAllGlobals();
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function fixture() {
  const app = Fastify({ logger: false });
  apps.push(app);
  const open = vi.fn(async () => ({ id, created: true }));
  const readOpen = vi.fn(async () => ({ id, question }));
  const listOpen = vi.fn(async () => ({
    tickets: [{ id, question }],
    next: null,
  }));
  const reply = vi.fn(
    async (
      _id: string,
      deliver: (chatId: string) => Promise<SupportDelivery>,
    ) => deliver(String(actor)),
  );
  const notifyNext = vi.fn(
    async (deliver: (ticketId: string) => Promise<SupportDelivery>) =>
      deliver(id),
  );
  const send = vi.fn(async (): Promise<SupportDelivery> => "sent");
  const support = createPromoSupport(
    { open, readOpen, listOpen, reply, notifyNext },
    { promoToken: "promo", staffToken: "staff", managerId: String(manager) },
    send,
  );
  const generic = vi.fn(async () => ({ status: "unhandled" as const }));
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: String(promoId),
      botKey: "promo",
      webhookSecret: secret,
      service: { handle: generic },
      support: support.promo,
    },
  });
  const action = vi.fn(async () => false);
  await app.register(lmStaffRoutes, {
    capability: {
      staffBotId: String(staffId),
      chatId: "-489",
      webhookSecret: secret,
      managerIds: new Set([String(manager)]),
      decide: action,
      decidePayout: action,
      markPaid: action,
      payoutStatus: async () => undefined,
      support: support.staff,
    },
  });
  const post = (role: "promo" | "staff", message: object, key = secret) =>
    app.inject({
      method: "POST",
      url:
        role === "promo"
          ? "/v1/webhooks/telegram/expert-promo/promo"
          : "/v1/webhooks/telegram/lm-staff",
      headers: { "x-telegram-bot-api-secret-token": key },
      payload: { update_id: 26, message },
    });
  const msg = (who: number, text: string) => ({
    message_id: 12,
    chat: { id: who, type: "private" },
    from: { id: who, is_bot: false },
    text,
  });
  return {
    post,
    msg,
    open,
    readOpen,
    listOpen,
    reply,
    send,
    generic,
    action,
    drain: support.notifyNext,
  };
}

it("takes a private question through the advertised commands and answers via the original promo bot", async () => {
  const { post, msg, open, readOpen, reply, send, generic, drain } =
    await fixture();
  const help = (await post("promo", msg(actor, "/help"))).json();
  expect(help).toMatchObject({ method: "sendMessage", protect_content: true });
  expect(help.text).toContain("/support");
  expect(generic).not.toHaveBeenCalled();
  const prompt = (await post("promo", msg(actor, "/support"))).json();
  expect(prompt.reply_markup.force_reply).toBe(true);
  const result = await post("promo", {
    ...msg(actor, question),
    reply_to_message: {
      ...msg(actor, prompt.text),
      from: { id: promoId, is_bot: true },
    },
  });
  expect(result.json().text).toContain("сохран");
  expect(open).toHaveBeenCalledWith({
    telegramUserId: String(actor),
    updateId: 26,
    question,
  });
  expect(send).not.toHaveBeenCalled();
  await drain();
  expect(send).toHaveBeenCalledWith(
    "staff",
    expect.objectContaining({
      chat_id: String(manager),
      protect_content: true,
      text: expect.stringContaining(id),
    }),
  );
  expect(JSON.stringify(send.mock.calls)).not.toContain(question);
  const detail = (
    await post("staff", msg(manager, "/support_read " + id))
  ).json();
  expect(readOpen).toHaveBeenCalledWith(id);
  expect(detail.text).toContain(question);
  expect(detail.reply_markup.force_reply).toBe(true);
  const done = await post("staff", {
    ...msg(manager, answer),
    reply_to_message: {
      ...msg(manager, detail.text),
      from: { id: staffId, is_bot: true },
    },
  });
  expect(reply).toHaveBeenCalledWith(id, expect.any(Function));
  expect(done.json().text).toContain("доставлен");
  expect(send).toHaveBeenLastCalledWith(
    "promo",
    expect.objectContaining({
      chat_id: String(actor),
      text: expect.stringContaining(answer),
      protect_content: true,
    }),
  );
});

it("requires the real private sender, webhook, and original bot prompts for either side", async () => {
  const { post, msg, open, readOpen, reply } = await fixture();
  expect(
    (await post("promo", msg(actor, "/support " + question), "incorrect"))
      .statusCode,
  ).toBe(401);
  expect(
    (
      await post("promo", {
        ...msg(actor, "/support " + question),
        chat: { id: 999, type: "private" },
      })
    ).statusCode,
  ).toBe(400);
  const questionPrompt = (await post("promo", msg(actor, "/support"))).json()
    .text;
  await post("promo", {
    ...msg(actor, question),
    reply_to_message: {
      text: questionPrompt,
      chat: { id: actor, type: "private" },
      from: { id: promoId + 1, is_bot: true },
    },
  });
  await post("promo", {
    ...msg(actor, "/support " + question),
    forward_origin: { type: "user" },
  });
  await post("promo", {
    ...msg(actor, "/support " + question),
    from: { id: actor },
  });
  expect(open).not.toHaveBeenCalled();
  await post("staff", msg(actor, "/support_read " + id));
  await post("staff", {
    ...msg(manager, "/support_read " + id),
    chat: { id: -489, type: "supergroup" },
  });
  expect(readOpen).not.toHaveBeenCalled();
  const p = (await post("staff", msg(manager, "/support_read " + id))).json()
    .text;
  await post("staff", {
    ...msg(manager, answer),
    reply_to_message: {
      ...msg(manager, p),
      from: { id: staffId, is_bot: true },
      forward_origin: { type: "user" },
    },
  });
  await post("staff", {
    ...msg(manager, answer),
    reply_to_message: {
      ...msg(manager, p),
      from: { id: staffId + 1, is_bot: true },
    },
  });
  expect(reply).not.toHaveBeenCalled();
});

it("lets existing slash commands run when the user has left the support prompt open", async () => {
  const { post, msg, open, generic } = await fixture();
  const prompt = (await post("promo", msg(actor, "/support"))).json();
  await post("promo", {
    ...msg(actor, "/my_tariff"),
    reply_to_message: {
      ...msg(actor, prompt.text),
      from: { id: promoId, is_bot: true },
    },
  });
  expect(open).not.toHaveBeenCalled();
  expect(generic).toHaveBeenCalledWith(
    expect.objectContaining({ text: "/my_tariff" }),
  );
});

it("keeps a saved ticket recoverable when a private staff notification fails, without re-notifying on replay", async () => {
  const { post, msg, open, send, listOpen, drain } = await fixture();
  send.mockResolvedValue("unknown");
  const first = (
    await post("promo", msg(actor, "/support " + question))
  ).json();
  expect(first.text).toContain("сохран");
  open.mockResolvedValueOnce({ id, created: false });
  expect(
    (await post("promo", msg(actor, "/support " + question))).json(),
  ).toMatchObject({ duplicate: true });
  expect(send).not.toHaveBeenCalled();
  expect(await drain()).toBe("unknown");
  expect(send).toHaveBeenCalledTimes(1);
  const queue = (await post("staff", msg(manager, "/support_queue"))).json();
  expect(queue.text).toContain(id);
  expect(listOpen).toHaveBeenCalled();
});

it("only confirms a Telegram receipt from the original private chat and distinguishes an explicit 429", async () => {
  const send = vi.fn<typeof fetch>();
  vi.stubGlobal("fetch", send);
  const payload = {
    chat_id: String(actor),
    text: answer,
    protect_content: true,
  };
  const result = (chatId: number) => ({
    ok: true,
    result: { message_id: 123, chat: { type: "private", id: chatId } },
  });
  send
    .mockResolvedValueOnce(
      Response.json(
        { ok: false, error_code: 429, parameters: { retry_after: 300 } },
        { status: 429 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ ok: false, error_code: 403 }, { status: 403 }),
    )
    .mockResolvedValueOnce(Response.json(result(actor)))
    .mockResolvedValueOnce(Response.json(result(manager)))
    .mockRejectedValueOnce(new Error("lost response"));
  expect(await sendSupportMessage("synthetic", payload)).toEqual({
    retryAfterSeconds: 300,
  });
  expect(await sendSupportMessage("synthetic", payload)).toBe(
    "definitely_not_sent",
  );
  expect(await sendSupportMessage("synthetic", payload)).toBe("sent");
  expect(await sendSupportMessage("synthetic", payload)).toBe("unknown");
  expect(await sendSupportMessage("synthetic", payload)).toBe("unknown");
});

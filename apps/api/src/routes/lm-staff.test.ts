import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { describe, expect, it, vi } from "vitest";
import { lmStaffRoutes } from "./lm-staff.js";

const secret = randomBytes(24).toString("hex");
const requestId = "4be78837-10ab-43f4-93ca-3f8652423698";
const chat = { type: "supergroup", id: -1001 };

async function setup() {
  const app = Fastify();
  const decide = vi.fn(async () => true);
  const markPaid = vi.fn(async () => true);
  const capability = {
    listFocusGroupConsultations: vi
      .fn<(after: string | null) => Promise<string>>()
      .mockResolvedValue("User ID: 123"),
    setFocusQuota: vi.fn(async () => true),
    assignFocusQuota: vi.fn(async () => true),
    requestOnboarding: vi
      .fn<(target: string, actor: string) => Promise<boolean>>()
      .mockResolvedValue(true),
    staffBotId: "12345",
    cardFormLink: (_actor: string, id: string) =>
      "https://ii-tonya.ru/v1/lm/cards?request=" + id,
    chatId: "-1001",
    managerIds: new Set(["456"]),
    webhookSecret: secret,
    decide,
    markPaid,
    decidePayout: vi.fn(async () => true),
    payoutStatus: vi.fn(async () => "APPROVED_BY_ADMIN"),
    drain: async () => {},
  };
  await app.register(lmStaffRoutes, { capability });
  const inject = (body: object, key = secret) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/lm-staff",
      headers: { "x-telegram-bot-api-secret-token": key },
      payload: { update_id: 3, ...body },
    });
  const callback = (action: string, user = 456, group = -1001) => ({
    callback_query: {
      id: "q",
      from: { id: user, is_bot: false },
      data: "lm:" + action + ":" + requestId,
      message: {
        from: { id: 12345, is_bot: true },
        chat: { ...chat, id: group },
        reply_markup: {
          inline_keyboard: [
            [{ callback_data: "lm:" + action + ":" + requestId }],
          ],
        },
      },
    },
  });
  return {
    app,
    decide,
    markPaid,
    inject,
    callback,
    requestOnboarding: capability.requestOnboarding,
    setFocusQuota: capability.setFocusQuota,
    assignFocusQuota: capability.assignFocusQuota,
    decidePayout: capability.decidePayout,
    payoutStatus: capability.payoutStatus,
  };
}
describe("LM staff decisions", () => {
  it("opens the manager card form only from the manager's private bot conversation", async () => {
    const s = await setup();
    try {
      const text = "/card " + requestId;
      const send = (id: number, type: string, chatId: number) =>
        s.inject({
          message: {
            chat: { type, id: chatId },
            from: { id, is_bot: false },
            text,
          },
        });
      expect((await send(999, "private", 999)).json()).toEqual({ ok: true });
      expect((await send(456, "private", 999)).json()).toEqual({ ok: true });
      expect((await send(456, "supergroup", -1001)).json()).toEqual({
        ok: true,
      });
      const result = (await send(456, "private", 456)).json();
      expect(result.chat_id).toBe("456");
      expect(result.reply_markup.inline_keyboard[0][0].web_app.url).toBe(
        "https://ii-tonya.ru/v1/lm/cards?request=" + requestId,
      );
    } finally {
      await s.app.close();
    }
  });
  it("authenticates webhook, assigned staff and group before deciding", async () => {
    const s = await setup();
    try {
      expect((await s.inject(s.callback("approve"), "wrong")).statusCode).toBe(
        401,
      );
      const forged = s.callback("approve");
      forged.callback_query.message.reply_markup.inline_keyboard = [
        [{ callback_data: "lm:paid:" + requestId }],
      ];
      await s.inject(forged);
      await s.inject(s.callback("approve", 123));
      await s.inject(s.callback("approve", 456, -99));
      expect(s.decide).not.toHaveBeenCalled();
      await s.inject(s.callback("approve"));
      expect(s.decide).toHaveBeenCalledWith(requestId, "approve", "", "456");
    } finally {
      await s.app.close();
    }
  });
  it("only accepts rejection reasons as replies to this bot's prompt for that manager", async () => {
    const s = await setup();
    try {
      const result = await s.inject(s.callback("reject"));
      const prompt = result.json().text;
      expect(prompt).toContain(requestId);
      const message = {
        text: "Нужна подпись",
        from: { id: 456 },
        chat,
        reply_to_message: { from: { id: 12345, is_bot: true }, text: prompt },
      };
      await s.inject({
        message: {
          ...message,
          reply_to_message: {
            ...message.reply_to_message,
            from: { id: 55555, is_bot: true },
          },
        },
      });
      expect(s.decide).not.toHaveBeenCalled();
      await s.inject({ message });
      expect(s.decide).toHaveBeenCalledWith(
        requestId,
        "reject",
        "Нужна подпись",
        "456",
      );
    } finally {
      await s.app.close();
    }
  });
  it("ignores malformed Telegram fields without issuing decisions", async () => {
    const s = await setup();
    try {
      const cb = s.callback("approve").callback_query;
      const prompt = (await s.inject(s.callback("reject"))).json().text;
      const message = {
        chat,
        from: { id: 456 },
        text: "Нужна подпись",
        reply_to_message: { from: { id: 12345, is_bot: true }, text: prompt },
      };
      for (const update of [
        {
          callback_query: {
            ...cb,
            data: 4,
            message: {
              ...cb.message,
              reply_markup: { inline_keyboard: [[{ callback_data: 4 }]] },
            },
          },
        },
        {
          callback_query: {
            ...cb,
            message: { ...cb.message, reply_markup: { inline_keyboard: {} } },
          },
        },
        {
          message: {
            ...message,
            reply_to_message: { ...message.reply_to_message, text: {} },
          },
        },
        { message: { ...message, text: 5 } },
      ]) {
        const response = await s.inject(update);
        expect(response.statusCode).toBe(200);
        expect(response.json()).toEqual({ ok: true });
      }
      expect(s.decide).not.toHaveBeenCalled();
      expect(s.markPaid).not.toHaveBeenCalled();
    } finally {
      await s.app.close();
    }
  });
  it("requires review on historic transfer buttons and binds rejection to its reviewer", async () => {
    const s = await setup();
    try {
      s.payoutStatus.mockResolvedValue("REQUESTED");
      const legacy = (await s.inject(s.callback("paid"))).json();
      expect(legacy.reply_markup.inline_keyboard[0][0].callback_data).toBe(
        "lm:pay_approve:" + requestId,
      );
      await s.inject(s.callback("pay_approve"));
      expect(s.decidePayout).toHaveBeenCalledWith(
        requestId,
        "approve",
        "",
        "456",
      );
      const prompt = (await s.inject(s.callback("pay_reject"))).json();
      const reason = {
        chat,
        from: { id: 456 },
        text: "Уточните реквизиты",
        reply_to_message: {
          from: { id: 12345, is_bot: true },
          text: prompt.text,
        },
      };
      await s.inject({ message: { ...reason, from: { id: 789 } } });
      expect(s.decidePayout).toHaveBeenCalledTimes(1);
      await s.inject({ message: reason });
      expect(s.decidePayout).toHaveBeenCalledWith(
        requestId,
        "reject",
        reason.text,
        "456",
      );
      const failedTransfer = (await s.inject(s.callback("pay_failed"))).json();
      await s.inject({
        message: {
          ...reason,
          reply_to_message: {
            ...reason.reply_to_message,
            text: failedTransfer.text,
          },
        },
      });
      expect(s.decidePayout).toHaveBeenCalledWith(
        requestId,
        "bank_declined",
        reason.text,
        "456",
      );
      expect(s.markPaid).not.toHaveBeenCalled();
    } finally {
      await s.app.close();
    }
  });
  it("marks the exact payout after staff confirmation", async () => {
    const s = await setup();
    try {
      const result = await s.inject(s.callback("paid"));
      expect(
        result.json().reply_markup.inline_keyboard[0][0].callback_data,
      ).toBe("lm:confirm_paid:" + requestId);
      expect(s.markPaid).not.toHaveBeenCalled();
      await s.inject(s.callback("confirm_paid"));
      expect(s.markPaid).toHaveBeenCalledWith(requestId, "456");
    } finally {
      await s.app.close();
    }
  });
});

it("queues focus group onboarding only for the assigned human in the staff group", async () => {
  const s = await setup();
  try {
    const message = {
      text: "/start_onboarding@ii_tonya_staff_bot 789",
      from: { id: 456, is_bot: false },
      chat,
    };
    await s.inject({ message }, "wrong");
    await s.inject({ message: { ...message, from: { id: 457 } } });
    await s.inject({
      message: { ...message, from: { id: 456, is_bot: true } },
    });
    await s.inject({ message: { ...message, chat: { ...chat, id: -2000 } } });
    await s.inject({
      message: { ...message, text: "/start_onboarding 789 extra" },
    });
    expect(s.requestOnboarding).not.toHaveBeenCalled();
    const response = await s.inject({ message });
    expect(s.requestOnboarding).toHaveBeenCalledExactlyOnceWith("789", "456");
    expect(response.json().text).toContain("Заявка на запуск анкеты сохранена");
    s.requestOnboarding.mockResolvedValueOnce(false);
    const unpaid = await s.inject({
      message: { ...message, text: "/start_onboarding 789" },
    });
    expect(unpaid.json().text).toContain(
      "Участник с подтверждённым первым платежом не найден",
    );
  } finally {
    await s.app.close();
  }
});

it("exposes consultation recovery only to the manager in their private staff chat", async () => {
  const s = await setup();
  const send = (id: number, type: string, chatId: number) =>
    s.inject({
      message: {
        chat: { type, id: chatId },
        from: { id, is_bot: false },
        text: "/fg_leads",
      },
    });
  try {
    expect((await send(999, "private", 999)).json()).toEqual({ ok: true });
    expect((await send(456, "supergroup", -1001)).json()).toEqual({ ok: true });
    expect((await send(456, "private", 999)).json()).toEqual({ ok: true });
    expect((await send(456, "private", 456)).json()).toMatchObject({
      method: "sendMessage",
      chat_id: "456",
      text: "User ID: 123",
      protect_content: true,
    });
  } finally {
    await s.app.close();
  }
});

it("limits FG category and capacity changes to configured managers in the working group", async () => {
  const { app, inject, setFocusQuota, assignFocusQuota } = await setup();
  try {
    const send = (text: string, user = 456, group = -1001) =>
      inject({
        message: {
          chat: { ...chat, id: group },
          from: { id: user, is_bot: false },
          text,
        },
      });
    await send("/fg_quota 15 Психологи", 999);
    await send("/fg_quota 15 Психологи", 456, -2001);
    await send("/fg_quota 21 Психологи");
    expect(setFocusQuota).not.toHaveBeenCalled();
    await send("/fg_quota@ii_tonya_staff_bot 20 Психологи");
    expect(setFocusQuota).toHaveBeenCalledWith("Психологи", 20, "456");
    await send("/fg_category 900 Психологи");
    expect(assignFocusQuota).toHaveBeenCalledWith("Психологи", "900", "456");
  } finally {
    await app.close();
  }
});

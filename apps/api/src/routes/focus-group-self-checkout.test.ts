import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { expertApplicantTelegramRoutes } from "./expert-applicant-telegram.js";
import { receiptPrompt } from "../focus-group-receipt-prompt.js";
import type { LmInput, LmResult } from "../lm-promo-dialog.js";

it("binds email replies and category callbacks to the private promo bot before LM routing", async () => {
  const app = Fastify();
  const secret = "x".repeat(24);
  let due = true;
  const installmentDue = vi.fn(async () => due);
  const focusGroup = vi.fn(
    async (input: LmInput): Promise<LmResult | null> => ({
      kind: "message" as const,
      text: input.receiptReply ?? input.callbackData ?? "menu",
      buttons: [],
    }),
  );
  const lm = vi.fn();
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo",
      webhookSecret: secret,
      focusGroup,
      leadManager: lm,
      installmentDue,
      service: { handle: vi.fn() },
    },
  });
  const buyer = { id: 456, is_bot: false },
    bot = { id: 123, is_bot: true },
    chat = { id: 456, type: "private" };
  const send = (update: object) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo",
      headers: { "x-telegram-bot-api-secret-token": secret },
      payload: { update_id: 99, ...update },
    });
  try {
    for (const data of [
      "fg:categories",
      "fg:category:events",
      "fg:buy:full:events",
      "fg:pay:split",
    ]) {
      const reply = await send({
        callback_query: {
          id: "q",
          data,
          from: buyer,
          message: { message_id: 5, date: 100, from: bot, chat },
        },
      });
      expect(reply.statusCode).toBe(200);
      expect(reply.json().text).toBe(data);
      expect(reply.json().reply_markup.inline_keyboard.flat()).toContainEqual({
        text: "Доплатить 25 000 ₽",
        callback_data: "fg:pay:second",
      });
    }
    due = false;
    const parent = { text: receiptPrompt("second"), chat, from: bot };
    const replyTo = (parent: object) =>
      send({
        message: {
          chat,
          from: buyer,
          text: "expert@example.org",
          reply_to_message: parent,
        },
      });
    const receipt = await replyTo(parent);
    expect(receipt.json().text).toBe("second");
    expect(receipt.json().reply_markup.inline_keyboard).toBeUndefined();
    expect((await replyTo({ ...parent, from: buyer })).json().text).toBe(
      "menu",
    );
    expect(
      (await replyTo({ ...parent, chat: { id: 777, type: "private" } })).json()
        .text,
    ).toBe("menu");
    installmentDue.mockRejectedValueOnce(
      new Error("db temporarily unavailable"),
    );
    const degraded = await replyTo(parent);
    expect(degraded.statusCode).toBe(200);
    expect(degraded.json().text).toBe("second");
    expect(lm).not.toHaveBeenCalled();
    due = true;
    focusGroup.mockResolvedValueOnce(null);
    lm.mockResolvedValueOnce({
      kind: "document",
      document: "file-id",
      caption: "Договор",
      buttons: [],
    });
    const document = await send({
      message: { chat, from: buyer, text: "Договор" },
    });
    expect(document.json().method).toBe("sendDocument");
    expect(document.json().reply_markup.inline_keyboard.flat()).toContainEqual({
      text: "Доплатить 25 000 ₽",
      callback_data: "fg:pay:second",
    });
  } finally {
    await app.close();
  }
});

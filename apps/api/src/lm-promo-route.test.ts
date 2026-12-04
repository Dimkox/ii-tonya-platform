import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { expertApplicantTelegramRoutes } from "./routes/expert-applicant-telegram.js";
import type { LmInput, LmResult } from "./lm-promo-dialog.js";
import { salesManagerRegistration } from "./focus-group-registration.js";

import {
  managerQuestionButton,
  organicInterestButton,
} from "./focus-group-contact-text.js";

const token = randomBytes(24).toString("hex");
async function fixture(
  lm: (input: LmInput) => Promise<LmResult | null>,
  focusGroup?: (input: LmInput) => Promise<LmResult | null>,
) {
  const app = Fastify({ logger: false });
  const handle = vi.fn(async () => ({
    status: "handled" as const,
    text: "ordinary-flow",
  }));
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo",
      webhookSecret: token,
      leadManager: lm,
      ...(focusGroup ? { focusGroup } : {}),
      service: { handle },
    },
  });
  const post = (body: Record<string, unknown>, secret = token) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo",
      headers: { "x-telegram-bot-api-secret-token": secret },
      payload: { update_id: 1, ...body },
    });
  return { app, post, handle };
}
const base = { from: { id: 77 }, chat: { id: 77, type: "private" } };
it("routes manager consent only in the enabled private promo bot", async () => {
  const consent = vi.fn(async () => "MP_FG_TEST");
  const lm = vi.fn(async () => null);
  const enabled = await fixture(lm, (input) =>
    salesManagerRegistration(input.text, input.callbackData, consent),
  );
  const disabled = await fixture(lm);
  const callback = {
    id: "token",
    from: base.from,
    message: { chat: base.chat, from: { id: 123, is_bot: true } },
    data: "fg:mp:accept",
  };
  try {
    for (const text of ["МП_ФГ", "/start MP_REG"]) {
      const reply = await enabled.post({ message: { ...base, text } });
      expect(
        reply.json().reply_markup.inline_keyboard[0][0].callback_data,
      ).toBe(callback.data);
    }
    expect((await disabled.post({ callback_query: callback })).statusCode).toBe(
      400,
    );
    expect(
      (
        await enabled.post({
          callback_query: { ...callback, data: "fg:mp:decline" },
        })
      ).json().text,
    ).toContain("отменена");
    expect(consent).not.toHaveBeenCalled();
    expect(
      (await enabled.post({ callback_query: callback })).json().text,
    ).toContain("MP_FG_TEST");
    expect(consent).toHaveBeenCalledOnce();
    expect(lm).not.toHaveBeenCalled();
  } finally {
    await enabled.app.close();
    await disabled.app.close();
  }
});
it("accepts only the two consultation buttons on the enabled private webhook", async () => {
  const interest = vi.fn(async (input: LmInput): Promise<LmResult> => ({
    kind: "message",
    text: input.callbackData ?? "",
    buttons: [],
  }));
  const leadManager = vi.fn(async () => null);
  const enabled = await fixture(leadManager, interest);
  const disabled = await fixture(leadManager);
  try {
    const endpoint = await enabled.app.listen({ host: "127.0.0.1", port: 0 });
    for (const button of [organicInterestButton, managerQuestionButton]) {
      const callback = {
        id: "consult",
        from: base.from,
        message: { chat: base.chat, from: { id: 123, is_bot: true } },
        data: button.callback_data,
      };
      const response = await fetch(
        endpoint + "/v1/webhooks/telegram/expert-promo/promo",
        {
          method: "POST",
          headers: {
            "content-type": "application/json",
            "x-telegram-bot-api-secret-token": token,
          },
          body: JSON.stringify({ update_id: 1, callback_query: callback }),
        },
      );
      expect(response.status).toBe(200);
      expect((await response.json()).text).toBe(button.callback_data);
      expect(
        (await disabled.post({ callback_query: callback })).statusCode,
      ).toBe(400);
      expect(
        (
          await enabled.post({
            callback_query: {
              ...callback,
              data: button.callback_data + ":extra",
            },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await enabled.post({
            callback_query: { ...callback, from: { id: 78 } },
          })
        ).statusCode,
      ).toBe(400);
    }
    expect(interest).toHaveBeenCalledTimes(2);
    expect(leadManager).not.toHaveBeenCalled();
  } finally {
    await Promise.all([enabled.app.close(), disabled.app.close()]);
  }
});
it("sends a printable LM file through the authenticated promo webhook", async () => {
  const text = vi.fn(async (): Promise<LmResult> => ({
    kind: "document",
    document: "https://ii-tonya.ru/templates/contract.pdf",
    caption: "Шаблон договора",
    buttons: [],
  }));
  const { app, post, handle } = await fixture(text);
  try {
    expect(
      (await post({ message: { ...base, text: "test" } }, "invalid"))
        .statusCode,
    ).toBe(401);
    expect(text).not.toHaveBeenCalled();
    const res = await post({ message: { ...base, text: "test" } });
    expect(res.json()).toMatchObject({
      method: "sendDocument",
      document: "https://ii-tonya.ru/templates/contract.pdf",
      protect_content: false,
      chat_id: "77",
    });
    expect(handle).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
it("keeps the contracted LM scan lane available when the resident form is off", async () => {
  const lm = vi.fn(async (): Promise<LmResult> => ({
    kind: "message",
    text: "scan",
    buttons: [],
  }));
  const { app, post, handle } = await fixture(lm);
  try {
    const res = await post({
      message: {
        ...base,
        document: {
          file_id: "file",
          mime_type: "application/pdf",
          file_size: 2000,
        },
      },
    });
    expect(res.json()).toMatchObject({ method: "sendMessage", text: "scan" });
    expect(lm).toHaveBeenCalledWith(
      expect.objectContaining({
        media: {
          kind: "document",
          fileId: "file",
          mimeType: "application/pdf",
          size: 2000,
        },
      }),
    );
    expect(handle).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});
it("continues an LM invite through the existing resident registration service", async () => {
  const { app, post, handle } = await fixture(async () => ({
    kind: "continue",
    text: "/start",
  }));
  try {
    const res = await post({
      message: { ...base, text: "/start LM_123_X7Z2" },
    });
    expect(res.json()).toMatchObject({
      method: "sendMessage",
      text: "ordinary-flow",
    });
    expect(handle).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "/start",
        telegramUserId: "77",
        updateId: 1,
      }),
    );
  } finally {
    await app.close();
  }
});

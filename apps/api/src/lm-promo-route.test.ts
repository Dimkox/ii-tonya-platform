import { randomBytes } from "node:crypto";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { expertApplicantTelegramRoutes } from "./routes/expert-applicant-telegram.js";
import type { LmInput, LmResult } from "./lm-promo-dialog.js";

const token = randomBytes(24).toString("hex");
async function fixture(lm: (input: LmInput) => Promise<LmResult | null>) {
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

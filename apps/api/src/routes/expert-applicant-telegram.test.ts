import type { ExpertApplicantReply } from "@ii-tonya/application";
import Fastify from "fastify";
import { expect, it, vi } from "vitest";
import { expertApplicantTelegramRoutes } from "./expert-applicant-telegram.js";
// Non-production fixture. The literal stays intact; it is not a credential.
const SYNTHETIC_FIXTURE_VALUE_1 = "synthetic-secret";
const fixture = async (enabled = true) => {
  const handle = vi.fn(async (): Promise<ExpertApplicantReply> => ({
    status: "handled" as const,
    text: "synthetic-safe-reply",
  }));
  const app = Fastify({ logger: false });
  await app.register(expertApplicantTelegramRoutes, {
    enabled,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      service: { handle },
    },
  });
  return { app, handle };
};
const update = {
  update_id: 1,
  message: {
    from: { id: 456 },
    chat: { id: 456, type: "private" },
    text: "/start",
  },
};
it("authenticates the separate promo route and derives identity", async () => {
  const f = await fixture();
  const response = await f.app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: update,
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toEqual({
    method: "sendMessage",
    chat_id: "456",
    text: "synthetic-safe-reply",
    protect_content: true,
    reply_markup: {
      keyboard: [[{ text: "Мой актуальный тариф" }]],
      resize_keyboard: true,
    },
  });
  expect(f.handle).toHaveBeenCalledWith({
    botId: "123",
    botKey: "promo-key",
    telegramUserId: "456",
    chatId: "456",
    updateId: 1,
    text: "/start",
  });
  await f.app.close();
});
it("forwards consent document entities and suppresses link previews in the private chat", async () => {
  const f = await fixture();
  const entities = [
    {
      type: "text_link" as const,
      offset: 0,
      length: 8,
      url: "https://ii-tonya.ru/privacy",
    },
  ];
  f.handle.mockResolvedValueOnce({
    status: "handled",
    text: "Политика",
    entities,
  });
  try {
    const response = await f.app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo-key",
      headers: { "x-telegram-bot-api-secret-token": SYNTHETIC_FIXTURE_VALUE_1 },
      payload: update,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      method: "sendMessage",
      chat_id: "456",
      entities,
      link_preview_options: { is_disabled: true },
    });
  } finally {
    await f.app.close();
  }
});
it.each([{}, { "x-telegram-bot-api-secret-token": "wrong" }])(
  "rejects missing/wrong webhook secret",
  async (headers) => {
    const f = await fixture();
    const r = await f.app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo-key",
      headers,
      payload: update,
    });
    expect(r.statusCode).toBe(401);
    expect(f.handle).not.toHaveBeenCalled();
    await f.app.close();
  },
);
it.each([
  { ...update, update_id: "1" },
  {
    ...update,
    message: { ...update.message, from: { id: 456, is_bot: true } },
  },
  {
    ...update,
    message: { ...update.message, chat: { id: 456, type: "group" } },
  },
  {
    ...update,
    message: { ...update.message, chat: { id: 789, type: "private" } },
  },
])("rejects unsafe updates before repository", async (payload) => {
  const f = await fixture();
  const r = await f.app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload,
  });
  expect(r.statusCode).toBe(400);
  expect(f.handle).not.toHaveBeenCalled();
  await f.app.close();
});
it("acknowledges a consent callback and returns the next message", async () => {
  const acknowledgeCallback = vi.fn(async () => undefined);
  const handle = vi.fn(async (): Promise<ExpertApplicantReply> => ({
    status: "handled",
    text: "Отлично! Добро пожаловать в круг первых.",
    replyMarkup: {
      inline_keyboard: [
        [{ text: "Да, есть промокод", callback_data: "wl:code" }],
      ],
    },
  }));
  const app = Fastify({ logger: false });
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      service: { handle },
      acknowledgeCallback,
    },
  });
  const response = await app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: {
      update_id: 9,
      callback_query: {
        id: "consent-query",
        from: { id: 456, first_name: "Анна" },
        message: {
          from: { id: 123, is_bot: true },
          chat: { id: 456, type: "private" },
        },
        data: "wl:consent:synthetic-consent-keyxxxxxxxxxxxxxxxxxx",
      },
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json()).toMatchObject({
    method: "sendMessage",
    chat_id: "456",
    text: "Отлично! Добро пожаловать в круг первых.",
  });
  expect(handle).toHaveBeenCalledWith(
    expect.objectContaining({
      text: "",
      callbackData: "wl:consent:synthetic-consent-keyxxxxxxxxxxxxxxxxxx",
      firstName: "Анна",
    }),
  );
  expect(acknowledgeCallback).toHaveBeenCalledWith({
    callbackQueryId: "consent-query",
  });
  acknowledgeCallback.mockRejectedValueOnce(new Error("ack failed"));
  handle.mockResolvedValueOnce({ status: "unavailable" });
  const outage = await app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: {
      update_id: 10,
      callback_query: {
        id: "consent-query-2",
        from: { id: 456 },
        message: {
          from: { id: 123, is_bot: true },
          chat: { id: 456, type: "private" },
        },
        data: "wl:wait",
      },
    },
  });
  expect(outage.statusCode).toBe(503);
  expect(acknowledgeCallback).toHaveBeenCalledTimes(1);
  await app.close();
});
it("answers inaccessible private consent buttons without processing a decision or calling another handler", async () => {
  const acknowledgeCallback = vi.fn(async () => undefined);
  const handle = vi.fn(async (): Promise<ExpertApplicantReply> => ({
    status: "unhandled",
  }));
  const other = vi.fn(async () => null);
  const app = Fastify({ logger: false });
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      service: { handle },
      acknowledgeCallback,
      leadManager: other,
      focusGroup: other,
    },
  });
  const chat = { id: 456, type: "private" };
  const message = { message_id: 7, chat, date: 0 };
  const post = (data: string, original: object = message) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo-key",
      headers: { "x-telegram-bot-api-secret-token": SYNTHETIC_FIXTURE_VALUE_1 },
      payload: {
        update_id: 27,
        callback_query: {
          id: "inaccessible-query",
          from: { id: 456, is_bot: false },
          message: original,
          data,
        },
      },
    });
  const token = "x".repeat(43);
  try {
    for (const decision of ["consent", "decline"]) {
      const response = await post(`wl:${decision}:${token}`);
      expect(response.statusCode).toBe(200);
      expect(response.json()).toMatchObject({
        method: "sendMessage",
        chat_id: "456",
        text: expect.stringContaining("/start"),
        protect_content: true,
      });
    }
    expect(acknowledgeCallback).toHaveBeenCalledTimes(2);
    expect(acknowledgeCallback).toHaveBeenCalledWith({
      callbackQueryId: "inaccessible-query",
    });
    for (const candidate of [
      await post("wl:first"),
      await post("lm:agree"),
      await post("wl:consent:short"),
      await post(`wl:consent:${token}`, { ...message, date: 12 }),
      await post(`wl:consent:${token}`, { ...message, message_id: 0 }),
      await post(`wl:consent:${token}`, {
        ...message,
        from: { id: 789, is_bot: true },
      }),
      await post(`wl:consent:${token}`, {
        ...message,
        chat: { ...chat, id: 789 },
      }),
      await post(`wl:consent:${token}`, {
        ...message,
        chat: { ...chat, type: "group" },
      }),
    ])
      expect(candidate.statusCode).toBe(400);
    expect(acknowledgeCallback).toHaveBeenCalledTimes(2);
    expect(handle).not.toHaveBeenCalled();
    expect(other).not.toHaveBeenCalled();
  } finally {
    await app.close();
  }
});

it("still returns the next message when callback acknowledgement fails", async () => {
  const app = Fastify({ logger: false });
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      service: {
        async handle() {
          return { status: "handled" as const, text: "Следующий шаг" };
        },
      },
      acknowledgeCallback: async () => {
        throw new Error("ack failed");
      },
    },
  });
  const response = await app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: {
      update_id: 11,
      callback_query: {
        id: "consent-query",
        from: { id: 456 },
        message: {
          from: { id: 123, is_bot: true },
          chat: { id: 456, type: "private" },
        },
        data: "wl:first",
      },
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().text).toBe("Следующий шаг");
  await app.close();
});
it("omits route when disabled", async () => {
  const f = await fixture(false);
  const r = await f.app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    payload: update,
  });
  expect(r.statusCode).toBe(404);
  await f.app.close();
});
it("fails enabled startup without capability", async () => {
  const app = Fastify({ logger: false });
  await expect(
    app.register(expertApplicantTelegramRoutes, { enabled: true }),
  ).rejects.toThrow("expert_applicant_capability_required");
  await app.close();
});

it("bounds authenticated promo requests before storage", async () => {
  const f = await fixture();
  for (let i = 0; i < 30; i++) {
    expect(
      (
        await f.app.inject({
          method: "POST",
          url: "/v1/webhooks/telegram/expert-promo/promo-key",
          headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
          payload: { ...update, update_id: i },
        })
      ).statusCode,
    ).toBe(200);
  }
  const r = await f.app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: { ...update, update_id: 31 },
  });
  expect(r.statusCode).toBe(429);
  expect(f.handle).toHaveBeenCalledTimes(30);
  await f.app.close();
});
it("accepts scoped form callbacks and private media with per-result markup", async () => {
  const app = Fastify({ logger: false });
  const seen: unknown[] = [];
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      verificationFormEnabled: true,
      service: {
        async handle(input) {
          seen.push(input);
          return {
            status: "handled",
            text: "Выберите роль",
            replyMarkup: {
              inline_keyboard: [[{ text: "EXPERT", callback_data: "rv:test" }]],
            },
          };
        },
      },
    },
  });
  const post = (payload: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo-key",
      headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
      payload,
    });
  const r = await post({
    update_id: 2,
    callback_query: {
      id: "query",
      from: { id: 456 },
      message: {
        from: { id: 123, is_bot: true },
        chat: { id: 456, type: "private" },
      },
      data: "rv:00000000-0000-4000-8000-000000000001:0:r:EXPERT",
    },
  });
  expect(r.statusCode).toBe(200);
  expect(r.json().reply_markup.inline_keyboard[0][0].text).toBe("EXPERT");
  const media = await post({
    update_id: 3,
    message: {
      from: { id: 456 },
      chat: { id: 456, type: "private" },
      document: {
        file_id: "private-file",
        mime_type: "application/pdf",
        file_size: 100,
      },
    },
  });
  expect(media.statusCode).toBe(200);
  expect(seen[1]).toMatchObject({
    media: {
      kind: "document",
      fileId: "private-file",
      mimeType: "application/pdf",
      size: 100,
    },
  });
  expect(
    (
      await post({
        update_id: 4,
        message: {
          from: { id: 456 },
          chat: { id: 456, type: "private" },
          document: {
            file_id: "private-file",
            mime_type: "application/pdf",
            file_size: 20971521,
          },
        },
      })
    ).statusCode,
  ).toBe(200);
  expect(
    (
      await post({
        update_id: 5,
        callback_query: {
          id: "q",
          from: { id: 789 },
          message: {
            from: { id: 123, is_bot: true },
            chat: { id: 456, type: "private" },
          },
          data: "rv:test",
        },
      })
    ).statusCode,
  ).toBe(400);
  await app.close();
});
it("preserves honest unknown media metadata when Telegram omits optional fields", async () => {
  const app = Fastify({ logger: false });
  const handle = vi.fn<
    (input: unknown) => Promise<{ status: "handled"; text: string }>
  >(async () => ({
    status: "handled" as const,
    text: "Документ сохранён для проверки",
  }));
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      verificationFormEnabled: true,
      service: { handle },
    },
  });
  for (const [i, content] of [
    { photo: [{ file_id: "private-photo", width: 100, height: 100 }] },
    { document: { file_id: "private-doc" } },
  ].entries()) {
    const r = await app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo-key",
      headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
      payload: {
        update_id: 100 + i,
        message: {
          from: { id: 456 },
          chat: { id: 456, type: "private" },
          ...content,
        },
      },
    });
    expect(r.statusCode).toBe(200);
    expect(handle.mock.calls[i]?.[0]).toMatchObject({
      media: { size: null, mimeType: null },
    });
  }
  await app.close();
});
it("acknowledges stale form controls without mutation or Telegram retries", async () => {
  const { createResidentVerificationService } =
    await import("../../../../packages/application/src/resident-verification-service.js");
  let mutations = 0;
  const form = createResidentVerificationService({
    enabled: true,
    repository: {
      async mutate(input) {
        if (input.action !== "start") mutations++;
        return {
          id: "00000000-0000-4000-8000-000000000001",
          revision: 2,
          draft: { roles: ["EXPERT"] },
          status: "PENDING_DOCS",
          progress: "FORM_FILLING",
          replay: false,
        };
      },
    },
  });
  const app = Fastify({ logger: false });
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      verificationFormEnabled: true,
      service: {
        async handle(input) {
          return (await form.handle(input)) ?? { status: "rejected" };
        },
      },
    },
  });
  const r = await app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: {
      update_id: 777,
      callback_query: {
        id: "q",
        from: { id: 456 },
        message: {
          from: { id: 123, is_bot: true },
          chat: { id: 456, type: "private" },
        },
        data: "rv:00000000-0000-4000-8000-000000000001:0:r:CENTER",
      },
    },
  });
  expect(r.statusCode).toBe(200);
  expect(r.json().text).toContain("основную роль");
  expect(mutations).toBe(0);
  await app.close();
});

it("remediation: valid unsupported MIME, oversized media and long form text get corrective200 without mutation", async () => {
  const app = Fastify({ logger: false });
  const handle = vi.fn(async () => ({ status: "unhandled" as const }));
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      verificationFormEnabled: true,
      service: { handle },
    },
  });
  let updateId = 850;
  const post = (content: Record<string, unknown>) =>
    app.inject({
      method: "POST",
      url: "/v1/webhooks/telegram/expert-promo/promo-key",
      headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
      payload: {
        update_id: updateId++,
        message: {
          from: { id: 456 },
          chat: { id: 456, type: "private" },
          ...content,
        },
      },
    });
  for (const content of [
    {
      document: {
        file_id: "private_doc",
        mime_type: "application/zip",
        file_size: 100,
      },
    },
    {
      document: {
        file_id: "private_doc",
        mime_type: "application/pdf",
        file_size: 20971521,
      },
    },
    { text: "x".repeat(3001) },
  ]) {
    const response = await post(content);
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      method: "sendMessage",
      chat_id: "456",
      protect_content: true,
      reply_markup: { remove_keyboard: true },
    });
    expect(response.json().text).toContain("не изменены");
  }
  expect(
    (
      await post({
        document: { file_id: "private_doc", mime_type: 17, file_size: 100 },
      })
    ).statusCode,
  ).toBe(400);
  expect(handle).not.toHaveBeenCalled();
  await app.close();
});
it("remediation: old authenticated form controls are acknowledged while the form flag is off", async () => {
  const f = await fixture();
  const response = await f.app.inject({
    method: "POST",
    url: "/v1/webhooks/telegram/expert-promo/promo-key",
    headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
    payload: {
      update_id: 900,
      callback_query: {
        id: "old-query",
        from: { id: 456 },
        message: {
          from: { id: 123, is_bot: true },
          chat: { id: 456, type: "private" },
        },
        data: "rv:00000000-0000-4000-8000-000000000001:0:r:EXPERT",
      },
    },
  });
  expect(response.statusCode).toBe(200);
  expect(response.json().text).toContain("временно");
  expect(f.handle).not.toHaveBeenCalled();
  await f.app.close();
});
it("admits bounded private DOCX and video references without downloading media", async () => {
  const app = Fastify({ logger: false });
  const handle = vi.fn(async (...input: unknown[]) => {
    void input;
    return {
      status: "handled" as const,
      text: "Сохранено",
    };
  });
  await app.register(expertApplicantTelegramRoutes, {
    enabled: true,
    capability: {
      botId: "123",
      botKey: "promo-key",
      webhookSecret: SYNTHETIC_FIXTURE_VALUE_1,
      verificationFormEnabled: true,
      service: { handle },
    },
  });
  try {
    let updateId = 1000;
    for (const [field, mime, kind] of [
      [
        "document",
        "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        "document",
      ],
      ["video", "video/mp4", "video"],
    ]) {
      const response = await app.inject({
        method: "POST",
        url: "/v1/webhooks/telegram/expert-promo/promo-key",
        headers: { "x-telegram-bot-api-secret-token": "synthetic-secret" },
        payload: {
          update_id: updateId++,
          message: {
            from: { id: 456 },
            chat: { id: 456, type: "private" },
            [field!]: {
              file_id: "private_reference",
              mime_type: mime,
              file_size: 20971520,
            },
          },
        },
      });
      expect(response.statusCode).toBe(200);
      expect(handle.mock.calls.at(-1)?.[0]).toMatchObject({
        media: {
          kind,
          fileId: "private_reference",
          mimeType: mime,
          size: 20971520,
        },
      });
    }
  } finally {
    await app.close();
  }
});

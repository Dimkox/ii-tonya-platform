import { randomUUID } from "node:crypto";
import { expect, it, vi } from "vitest";
import { sendFocusGroupContact } from "./focus-group-contact-delivery.js";

it("sends the organic offer only to the scoped private participant", async () => {
  const send = vi.fn(async () =>
    Response.json({
      ok: true,
      result: { message_id: 4, chat: { id: 123, type: "private" } },
    }),
  );
  expect(
    await sendFocusGroupContact(randomUUID(), "123", { kind: "offer" }, send),
  ).toEqual({ status: "delivered" });
  const [, options] = send.mock.calls[0]! as unknown as [string, RequestInit];
  const body = JSON.parse(String(options.body));
  expect(body.chat_id).toBe("123");
  expect(body.text).toContain("Ранняя посадка");
  expect(body.reply_markup.inline_keyboard.flat()).toContainEqual({
    text: "Хочу в Фокус-группу",
    callback_data: "fg:interest:self",
  });
  expect(body.text).not.toContain("User ID");
});

it("routes a pre-sale lead to the private staff recipient with a Telegram reply link", async () => {
  const send = vi.fn(async () =>
    Response.json({
      ok: true,
      result: { message_id: 8, chat: { id: 456, type: "private" } },
    }),
  );
  expect(
    await sendFocusGroupContact(
      randomUUID(),
      "456",
      {
        kind: "fg_interest_self_service",
        participant: "123",
        niche: "Консалтинг",
      },
      send,
    ),
  ).toEqual({ status: "delivered" });
  const [, options] = send.mock.calls[0]! as unknown as [string, RequestInit];
  const body = JSON.parse(String(options.body));
  expect(body.text).toContain("Новый лид FG (Self-service)");
  expect(body.text).toContain("Консалтинг");
  expect(body.reply_markup.inline_keyboard[0][0].url).toBe("tg://user?id=123");
});

it("reschedules only an explicit Telegram rate-limit rejection", async () => {
  const attempt = (send: typeof fetch) =>
    sendFocusGroupContact(randomUUID(), "456", { kind: "offer" }, send);
  expect(
    await attempt(async () =>
      Response.json(
        { ok: false, error_code: 429, parameters: { retry_after: 17 } },
        { status: 429 },
      ),
    ),
  ).toEqual({ status: "retry", seconds: 17 });
  expect(
    await attempt(async () => {
      throw new Error("network lost");
    }),
  ).toEqual({ status: "unknown" });
  expect(
    await attempt(async () =>
      Response.json({
        ok: true,
        result: { message_id: 9, chat: { id: 999, type: "private" } },
      }),
    ),
  ).toEqual({ status: "unknown" });
});

it("delivers the staff lead as text if Telegram refuses the participant link", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          ok: false,
          error_code: 400,
          description: "Bad Request: BUTTON_USER_PRIVACY_RESTRICTED",
        },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({
        ok: true,
        result: { message_id: 7, chat: { type: "private", id: 456 } },
      }),
    );
  const result = await sendFocusGroupContact(
    randomUUID(),
    "456",
    { kind: "fg_question_manager", participant: "123", niche: null },
    send,
  );
  expect(result).toEqual({ status: "delivered" });
  expect(send).toHaveBeenCalledTimes(2);
  const textOnly = JSON.parse(String(send.mock.calls[1]?.[1]?.body));
  expect(textOnly.reply_markup).toBeUndefined();
  expect(textOnly.chat_id).toBe("456");
  expect(textOnly.text).toContain("User ID: 123");
});

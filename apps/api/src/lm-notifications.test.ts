import { expect, it, vi } from "vitest";
import { deliverLmEvent } from "./lm-notifications.js";

const destination = {
  staffToken: "11111:staff",
  promoToken: "22222:promo",
  chatId: "-1001",
};
const event = {
  id: "immutable-scan",
  kind: "staff_scan",
  tg_user_id: "99",
  request_id: "request",
  payload: { file_id: "opaque", media_type: "document", full_name: "Тест" },
};
it("relays a promo-bot scan to the staff group without exposing the promo download URL or foreign file_id", async () => {
  const calls: Array<{ url: string; options?: RequestInit }> = [];
  const send = vi.fn(
    async (url: string | URL | Request, options?: RequestInit) => {
      calls.push({ url: String(url), ...(options ? { options } : {}) });
      if (String(url).endsWith("/getFile"))
        return Response.json({
          ok: true,
          result: { file_path: "documents/file_5.pdf", file_size: 10 },
        });
      if (String(url).includes("/file/")) return new Response("%PDF-1.7\n");
      return Response.json({ ok: true, result: { message_id: 7 } });
    },
  );
  await deliverLmEvent(event, destination, send);
  expect(calls.map((c) => c.url)).toEqual([
    "https://api.telegram.org/bot22222:promo/getFile",
    "https://api.telegram.org/file/bot22222:promo/documents/file_5.pdf",
    "https://api.telegram.org/bot11111:staff/sendDocument",
  ]);
  const form = calls[2]?.options?.body as FormData;
  expect(String(form.get("reply_markup"))).toContain(
    "lm:approve:immutable-scan",
  );
  expect(form.get("chat_id")).toBe("-1001");
  expect(form.get("protect_content")).toBe("true");
  expect(await (form.get("document") as Blob).text()).toBe("%PDF-1.7\n");
});
it("refuses an unsafe file path or excessive file size", async () => {
  for (const result of [
    { file_path: "..//other/token", file_size: 1 },
    { file_path: "documents/a.pdf", file_size: 21 * 1024 * 1024 },
  ]) {
    const send = vi.fn(async () => Response.json({ ok: true, result }));
    await expect(deliverLmEvent(event, destination, send)).rejects.toThrow();
    expect(send).toHaveBeenCalledOnce();
  }
});
it.each([
  ["staff_payout", "pay_approve"],
  ["staff_payout_approved", "paid"],
])(
  "delivers %s details only to the configured staff group",
  async (kind, action) => {
    const calls: RequestInit[] = [];
    const send = vi.fn(
      async (_url: string | URL | Request, options?: RequestInit) => {
        if (options) calls.push(options);
        return Response.json({ ok: true, result: { message_id: 42 } });
      },
    );
    await deliverLmEvent(
      {
        ...event,
        kind,
        payload: {
          full_name: "Тест",
          amount: "10000",
          details: { bank: "Банк", account: "00001234" },
        },
      },
      destination,
      send,
    );
    const sent = JSON.parse(String(calls[0]?.body));
    expect(sent.chat_id).toBe("-1001");
    expect(sent.text).toContain("00001234");
    expect(sent.text).toContain("Банк");
    expect(sent.reply_markup.inline_keyboard[0][0].callback_data).toBe(
      "lm:" + action + ":" + event.request_id,
    );
    expect(sent.protect_content).toBe(true);
  },
);

it.each([
  {
    first: true,
    status: "ACTIVE_GUEST",
    open: true,
    callback: "lm:contract",
    mention: "оформить договор",
  },
  {
    first: true,
    status: "ACTIVE_GUEST",
    open: false,
    callback: "lm:stats",
    mention: "Когда откроется оформление договоров",
  },
  {
    first: true,
    status: "CONTRACTED",
    open: true,
    callback: "lm:stats",
    mention: "Первый резидент",
  },
  {
    first: false,
    status: "ACTIVE_GUEST",
    open: true,
    callback: "lm:stats",
    mention: "Приглашённый вами резидент",
  },
])(
  "renders the accrual message for first=$first, status=$status, contract=$open",
  async ({ first, status, open, callback, mention }) => {
    const calls: RequestInit[] = [];
    const send = vi.fn(
      async (_url: string | URL | Request, options?: RequestInit) => {
        if (options) calls.push(options);
        return Response.json({ ok: true, result: { message_id: 7 } });
      },
    );
    await deliverLmEvent(
      {
        ...event,
        kind: "promo_accrued",
        payload: { first_payment: first, status },
      },
      { ...destination, contractAvailable: open },
      send,
    );
    const sent = JSON.parse(String(calls[0]?.body));
    expect(sent.text).toContain(mention);
    expect(sent.text).toContain("1 000 ₽");
    expect(
      sent.reply_markup.inline_keyboard
        .flat()
        .map((button: { callback_data: string }) => button.callback_data),
    ).toContain(callback);
    if (!open || !first || status === "CONTRACTED")
      expect(JSON.stringify(sent.reply_markup)).not.toContain("lm:contract");
  },
);

it("notifies the partner of the amount released for the specific rejected request", async () => {
  const send = vi.fn(
    async (_url: string | URL | Request, options?: RequestInit) => {
      const body = JSON.parse(String(options?.body));
      expect(body.chat_id).toBe(event.tg_user_id);
      expect(body.text).toContain("По этой заявке разблокировано 10000 ₽");
      expect(body.text).toContain("Неверные реквизиты");
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  );
  await deliverLmEvent(
    {
      ...event,
      kind: "promo_payout_rejected",
      payload: { amount: 10000, reason: "Неверные реквизиты" },
    },
    destination,
    send,
  );
  expect(send).toHaveBeenCalledOnce();
});

it("shows only the masked card and a private-chat instruction to the staff group", async () => {
  const send = vi.fn(
    async (_url: string | URL | Request, opts?: RequestInit) => {
      const body = JSON.parse(String(opts?.body));
      expect(body.chat_id).toBe("-1001");
      expect(body.text).toContain("Банк ···· 1234");
      expect(body.text).toContain("/card " + event.request_id);
      expect(body.text).not.toContain("private-ref");
      return Response.json({ ok: true, result: { message_id: 1 } });
    },
  );
  await deliverLmEvent(
    {
      ...event,
      kind: "staff_payout_approved",
      payload: {
        amount: 10000,
        details: { card_ref: "private-ref", last4: "1234", bank: "Банк" },
      },
    },
    destination,
    send,
  );
  expect(send).toHaveBeenCalledOnce();
});

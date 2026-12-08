import { expect, it, vi } from "vitest";
import {
  deliverLmEvent,
  sendFocusGroupChatInvite,
  sendFocusGroupOnboardingInvite,
  sendFocusGroupPayoutNotice,
  sendFocusGroupPaidConfirmation,
  sendFocusGroupInstallmentReminder,
  sendFocusGroupSaleNotice,
  sendFocusGroupEnrollmentReminder,
} from "./lm-notifications.js";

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
it("keeps a staff copy of the reminder when the manager has never opened the staff bot", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        { ok: false, description: "Bad Request: chat not found" },
        { status: 400 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 7 } }),
    );
  await sendFocusGroupInstallmentReminder(
    destination.staffToken,
    "99",
    {
      recipient: "staff",
      participant: "123",
      days: 7,
      deadline: "22.12.2026 10:00",
      graceEnds: "25.12.2026 10:00",
    },
    send,
    destination.chatId,
  );
  expect(
    send.mock.calls.map(
      ([, options]) => JSON.parse(String(options?.body)).chat_id,
    ),
  ).toEqual(["99", destination.chatId]);
});
it("explains the remaining three-day payment window on an overdue installment", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ ok: true, result: { message_id: 7 } }));
  await sendFocusGroupInstallmentReminder(
    destination.promoToken,
    "99",
    {
      recipient: "participant",
      participant: "99",
      days: -1,
      deadline: "22.12.2026 10:00",
      graceEnds: "25.12.2026 10:00",
    },
    send,
  );
  const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
  expect(body.text).toContain("25.12.2026 10:00");
  expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe(
    "fg:pay:second",
  );
});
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

it("sends the onboarding action to the participant through the promo bot", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ ok: true, result: { message_id: 7 } }));
  await sendFocusGroupOnboardingInvite(destination.promoToken, "99", send);
  const [url, options] = send.mock.calls[0]!;
  expect(url).toBe("https://api.telegram.org/bot22222:promo/sendMessage");
  expect(JSON.parse(String(options?.body))).toMatchObject({
    chat_id: "99",
    protect_content: true,
    reply_markup: {
      inline_keyboard: [[{ callback_data: "fg:profile:start" }]],
    },
  });
});

it.each([
  { ok: false },
  { ok: true, result: {} },
  { ok: true, result: { message_id: 0 } },
])("rejects an unconfirmed onboarding invitation", async (response) => {
  await expect(
    sendFocusGroupOnboardingInvite(destination.promoToken, "99", async () =>
      Response.json(response),
    ),
  ).rejects.toThrow();
});

it("sends the payout total and batch-specific actions to the staff group", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ ok: true, result: { message_id: 7 } }));
  await sendFocusGroupPayoutNotice(
    destination.staffToken,
    destination.chatId,
    {
      id: "batch",
      manager: "99",
      orders: 5,
      rubles: "60000",
      publicName: "Анна",
      contractRef: "MP-25",
    },
    send,
  );
  const [url, opts] = send.mock.calls[0]!;
  expect(url).toBe("https://api.telegram.org/bot11111:staff/sendMessage");
  const body = JSON.parse(String(opts?.body));
  expect(body.chat_id).toBe(destination.chatId);
  expect(body.text).toContain("60000 ₽");
  expect(body.text).toContain("Анна");
  expect(body.text).toContain("MP-25");
  expect(
    body.reply_markup.inline_keyboard[0].map(
      (b: { callback_data: string }) => b.callback_data,
    ),
  ).toEqual(["fg:paid:batch", "fg:defer:batch"]);
});

it("sends a transfer confirmation privately to the sales manager", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ ok: true, result: { message_id: 7 } }));
  await sendFocusGroupPaidConfirmation(
    destination.promoToken,
    "99",
    "60000",
    send,
  );
  const [url, opts] = send.mock.calls[0]!;
  expect(url).toBe("https://api.telegram.org/bot22222:promo/sendMessage");
  expect(JSON.parse(String(opts?.body))).toMatchObject({
    chat_id: "99",
    protect_content: true,
    text: expect.stringContaining("60000 ₽"),
  });
});

it.each([
  ["organic", "без промокода"],
  ["full", "12 000 ₽"],
  ["first", "первый взнос"],
  ["second", "12 500 ₽"],
] as const)(
  "routes the %s sale notice through the recipient's bot",
  async (kind, expected) => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ ok: true, result: { message_id: 7 } }),
      );
    await sendFocusGroupSaleNotice(destination, "99", "123", kind, send);
    const [url, options] = send.mock.calls[0]!;
    expect(url).toBe("https://api.telegram.org/bot11111:staff/sendMessage");
    expect(JSON.parse(String(options?.body))).toMatchObject({
      chat_id: "99",
      text: expect.stringContaining(expected),
      protect_content: true,
    });
  },
);

it("uses the manager's promo chat if the staff bot cannot initiate a private conversation", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValueOnce(
      Response.json(
        {
          ok: false,
          error_code: 403,
          description: "Forbidden: bot can't initiate conversation with a user",
        },
        { status: 403 },
      ),
    )
    .mockResolvedValueOnce(
      Response.json({ ok: true, result: { message_id: 7 } }),
    );
  await sendFocusGroupSaleNotice(destination, "99", "123", "first", send);
  expect(send.mock.calls.map(([url]) => url)).toEqual([
    "https://api.telegram.org/bot11111:staff/sendMessage",
    "https://api.telegram.org/bot22222:promo/sendMessage",
  ]);
});

it("identifies FG accrual and the current LM balance", async () => {
  const send = vi
    .fn<typeof fetch>()
    .mockResolvedValue(Response.json({ ok: true, result: { message_id: 7 } }));
  await deliverLmEvent(
    {
      ...event,
      kind: "promo_accrued",
      payload: { focus_group: true, balance: 3000 },
    },
    destination,
    send,
  );
  const body = JSON.parse(String(send.mock.calls[0]?.[1]?.body));
  expect(body.text).toContain("фокус-группе");
  expect(body.text).toContain("3 000 ₽");
});

it.each(["22.12.2026 10:00", null])(
  "includes only an outstanding installment in the chat invitation (%s)",
  async (deadline) => {
    const invite = "https://t.me/+test_invite";
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ ok: true, result: { message_id: 7 } }),
      );
    await sendFocusGroupChatInvite(
      destination.promoToken,
      "99",
      invite,
      deadline,
      send,
    );
    const body = JSON.parse(String(send.mock.calls[0]![1]?.body));
    expect(body.reply_markup.inline_keyboard[0][0].url).toBe(invite);
    if (deadline) {
      expect(body.reply_markup.inline_keyboard[1]).toEqual([
        { text: "Доплатить 25 000 ₽", callback_data: "fg:pay:second" },
      ]);
      expect(body.text).toContain(deadline);
      expect(body.text).toContain("25 000 ₽");
    } else {
      expect(body.text).not.toContain("25 000 ₽");
    }
  },
);

it.each([
  [20, false, "5 дней", "fg:categories"],
  [23, true, "2 дня", "fg:pay:second"],
  [25, false, "последний день", "fg:categories"],
] as const)(
  "sends the December %i campaign reminder for the applicable payment",
  async (day, split, phrase, action) => {
    const send = vi
      .fn<typeof fetch>()
      .mockResolvedValue(
        Response.json({ ok: true, result: { message_id: 7 } }),
      );
    await sendFocusGroupEnrollmentReminder(
      destination.promoToken,
      "99",
      day,
      split,
      send,
    );
    const body = JSON.parse(String(send.mock.calls[0]![1]?.body));
    expect(body.text).toContain(phrase);
    expect(body.reply_markup.inline_keyboard[0][0].callback_data).toBe(action);
    expect(body.text).toContain(split ? "25 000 ₽" : "48 000 ₽");
  },
);

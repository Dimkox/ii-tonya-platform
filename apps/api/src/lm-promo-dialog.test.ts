import { describe, expect, it, vi } from "vitest";
import {
  classifyLmEntry,
  lmDialog,
  type LmActions,
  type LmDialog,
  type LmInput,
  type LmProfile,
  validLmAnswer,
  validLmInn,
} from "./lm-promo-dialog.js";

describe("private LM promo dialogue", () => {
  it("only enters on exact LM invocation, independent of expert REF", () => {
    expect(classifyLmEntry("ПАРТНЁР ЛМ")).toEqual({ type: "enter" });
    expect(classifyLmEntry("/start LM_INIT")).toEqual({ type: "enter" });
    expect(classifyLmEntry("Партнер ЛМ!")).toBeNull();
    expect(classifyLmEntry("/start REF_123")).toBeNull();
    expect(classifyLmEntry("/start LM_123_X7Z2")).toEqual({
      type: "invite",
      code: "LM_123_X7Z2",
    });
    expect(classifyLmEntry("LM_123_X7Z2")).toEqual({
      type: "invite",
      code: "LM_123_X7Z2",
    });
  });
  it("checks both tax checksum digits and the field shape", () => {
    expect(validLmInn("500100732259")).toBe(true);
    expect(validLmInn("500100732258")).toBe(false);
    expect(validLmInn("000000000000")).toBe(false);
    expect(validLmAnswer("full_name", "Мария")).toBe(false);
    expect(validLmAnswer("full_name", "Мария Петрова")).toBe(true);
    expect(validLmAnswer("phone", "123")).toBe(false);
  });
});
const guest: LmProfile = {
  status: "ACTIVE_GUEST",
  promo_code: "LM_123_X7Z2",
  clicks: 2,
  registrations: 1,
  paid: 1,
  total_earned: 1000,
  available: 1000,
  balance: 1000,
};
function session(
  profile: LmProfile | null = guest,
  cardFormLink?: (final: boolean) => string,
) {
  const d: LmDialog = { step: "idle", attempts: 0, draft: {} };
  const a = {
    ...(cardFormLink ? { cardFormLink } : {}),
    profile: vi.fn(async () => profile),
    consent: vi.fn(async () => guest),
    submit: vi.fn(async () => "00000000-0000-4000-8000-000000000001"),
    attribute: vi.fn(async () => true),
    upload: vi.fn(async () => true),
    help: vi.fn(async () => "help-id"),
    previousAccount: vi.fn(
      async (): Promise<{ id: string; suffix: string } | null> => null,
    ),
    reuseAccount: vi.fn(async () => "payout-id"),
    payout: vi.fn(async () => "payout-id"),
  } satisfies LmActions;
  let updateId = 0;
  const send = (text = "", callbackData?: string, media?: LmInput["media"]) =>
    lmDialog(
      {
        text,
        botId: "10",
        botKey: "promo",
        telegramUserId: "42",
        chatId: "42",
        updateId: ++updateId,
        ...(callbackData ? { callbackData } : {}),
        ...(media ? { media } : {}),
      },
      d,
      a,
      "https://ii-tonya.ru/assets/templates/lm_contract_draft.pdf",
    );
  return { d, a, send };
}
it("requires private entry and explicit consent before allocating a code", async () => {
  const { d, a, send } = session(null);
  expect(await send("", "lm:agree")).toMatchObject({ kind: "message" });
  expect(a.consent).not.toHaveBeenCalled();
  await send("/start LM_INIT");
  expect(d.step).toBe("consent");
  await send("", "lm:decline");
  expect(d.step).toBe("idle");
  expect(a.consent).not.toHaveBeenCalled();
  await send("партнер лм");
  expect(await send("", "lm:agree")).toMatchObject({
    text: expect.stringContaining(guest.promo_code),
  });
  expect(a.consent).toHaveBeenCalledOnce();
});
it("handles attribution from links and manual codes before normal registration", async () => {
  const { a, send } = session(null);
  expect(await send("/start LM_123_X7Z2")).toEqual({
    kind: "continue",
    text: "/start",
  });
  expect(a.attribute).toHaveBeenCalledWith(guest.promo_code);
  a.attribute.mockResolvedValue(false);
  expect(await send("LM_123_X7Z2")).toMatchObject({
    kind: "message",
    text: expect.stringContaining("Не удалось"),
  });
  expect(await send("/start REF_123")).toBeNull();
});
it("keeps the existing form isolated and clears unfinished private inputs when returning to the resident bot", async () => {
  const { d, send } = session();
  await send("", "lm:contract");
  await send("", "lm:ip");
  await send("Иван Петров");
  expect(d.step).toBe("inn");
  expect(await send("", "wl:materials")).toBeNull();
  expect(d).toEqual({ step: "idle", attempts: 0, draft: {} });
  expect(await send("500100732259")).toBeNull();
});
it("escalates on the third invalid answer, once, and only on request", async () => {
  const { d, a, send } = session();
  await send("", "lm:contract");
  await send("", "lm:npd");
  await send("Анна Петрова");
  for (let i = 0; i < 3; i++) await send("555");
  expect(d.step).toBe("escalate");
  expect(a.help).not.toHaveBeenCalled();
  await send("", "lm:help");
  await send("", "lm:help");
  expect(a.help).toHaveBeenCalledTimes(1);
  expect(d.draft).toEqual({});
});
it("sends a printable template, accepts only supported signed scans and discards private fields", async () => {
  const { d, a, send } = session();
  await send("", "lm:contract");
  await send("", "lm:ip");
  for (const field of [
    "Анна Петрова",
    "500100732259",
    "Краснодар",
    "test@example.org",
  ])
    await send(field);
  expect(await send("+7 (999) 555-23-23")).toMatchObject({
    kind: "document",
    document: expect.stringMatching(/\.pdf$/u),
  });
  expect(a.submit).toHaveBeenCalledWith(
    expect.objectContaining({
      tax_status: "INDIVIDUAL_ENTREPRENEUR_IP",
      inn: "500100732259",
    }),
  );
  expect(Object.keys(d.draft)).toEqual(["request_id"]);
  await send("", undefined, {
    kind: "video",
    fileId: "file",
    mimeType: "video/mp4",
    size: 2000,
  });
  expect(a.upload).not.toHaveBeenCalled();
  await send("", undefined, {
    kind: "document",
    fileId: "doc",
    mimeType: "application/pdf",
    size: 2000,
  });
  expect(a.upload).toHaveBeenCalledTimes(1);
  expect(d.step).toBe("idle");
});
it("requires contract and threshold for ordinary payouts and explicit confirmation for termination", async () => {
  const guestSession = session();
  await guestSession.send("/stop");
  await guestSession.send("", "lm:terminate");
  expect(guestSession.a.payout).not.toHaveBeenCalled();
  const { d, a, send } = session({ ...guest, status: "CONTRACTED" });
  await send("", "lm:payout");
  expect(d.step).toBe("idle");
  await send("", "lm:terminate");
  expect(d.step).toBe("idle");
  await send("/stop");
  await send("", "lm:terminate");
  expect(a.payout).not.toHaveBeenCalled();
  await send("40700815000000000000");
  await send("Банк");
  expect(a.payout).toHaveBeenCalledWith(
    { account: "40700815000000000000", bank: "Банк" },
    true,
  );
  expect(d).toEqual({ step: "idle", attempts: 0, draft: {} });
});
it("explains the hold before taking details for a final payout", async () => {
  const { a, send } = session({
    ...guest,
    status: "CONTRACTED",
    balance: 11000,
    available: 9000,
    pending: 2000,
  });
  const reply = await send("/stop");
  expect(reply).toMatchObject({
    text: expect.stringMatching(/2\s000[^]*30 дней/u),
  });
  await send("", "lm:terminate");
  expect(a.previousAccount).not.toHaveBeenCalled();
  expect(a.payout).not.toHaveBeenCalled();
});
it("keeps the guest menu available and asks for no personal data without a template", async () => {
  const { d, a } = session();
  const result = await lmDialog(
    {
      text: "",
      callbackData: "lm:contract",
      botId: "10",
      botKey: "promo",
      telegramUserId: "42",
      chatId: "42",
      updateId: 1,
    },
    d,
    a,
  );
  expect(result).toMatchObject({
    kind: "message",
    text: expect.stringMatching(/после публикации/u),
  });
  expect(d).toEqual({ step: "idle", attempts: 0, draft: {} });
  expect(a.submit).not.toHaveBeenCalled();
});

it("offers separate shareable invitations carrying this partner's code", async () => {
  const code = "LM_" + "9".repeat(20) + "_" + "A".repeat(32);
  const { send } = session({ ...guest, promo_code: code });
  const pack = await send("", "lm:materials");
  expect(pack).toMatchObject({
    kind: "message",
    text: expect.stringContaining(code),
    buttons: expect.arrayContaining([
      [{ text: "Пост для соцсетей", callback_data: "lm:post" }],
      [{ text: "Сообщение для чата", callback_data: "lm:chat" }],
    ]),
  });
  const texts = new Set<string>();
  for (const action of ["post", "chat"]) {
    const reply = await send("", "lm:" + action);
    if (reply?.kind !== "message") throw new Error("invitation expected");
    expect(reply.text).toContain(
      "https://t.me/ii_tonya_expert_promo_bot?start=" + code,
    );
    const channel = "https://t.me/ii_tonya_experts_promo";
    expect(reply.text).toContain(channel);
    expect(reply.text.indexOf(channel)).toBeLessThan(
      reply.text.indexOf("?start="),
    );
    expect(reply.text.length).toBeLessThanOrEqual(256);
    expect(reply.buttons.flat()).toContainEqual({
      text: "Скопировать текст",
      copy_text: { text: reply.text },
    });
    texts.add(reply.text);
  }
  expect(texts.size).toBe(2);
  expect(await session(null).send("", "lm:post")).toMatchObject({
    kind: "message",
    text: expect.not.stringContaining("?start="),
  });
});
it("offers only a masked previous account and binds confirmation to this prompt", async () => {
  const { d, a, send } = session({
    ...guest,
    status: "CONTRACTED",
    available: 10000,
  });
  a.previousAccount.mockResolvedValue({ id: "paid-request", suffix: "1234" });
  const result = await send("", "lm:payout");
  expect(result).toMatchObject({ text: expect.stringContaining("•••• 1234") });
  expect(d.draft).toEqual({
    terminate: "false",
    previous: "paid-request",
    prompt: "1",
  });
  await send("", "lm:reuse_0");
  expect(a.reuseAccount).not.toHaveBeenCalled();
  await send("", "lm:reuse_1");
  expect(a.reuseAccount).toHaveBeenCalledWith("paid-request", false);
  await send("", "lm:reuse_1");
  expect(a.reuseAccount).toHaveBeenCalledTimes(1);
});

it("allows entering new details for a final payout without reusing the paid account", async () => {
  const { a, send } = session({ ...guest, status: "CONTRACTED" });
  a.previousAccount.mockResolvedValue({ id: "paid-request", suffix: "1234" });
  await send("/stop");
  await send("", "lm:terminate");
  await send("", "lm:new_account_2");
  await send("40700815000000000000");
  await send("Банк");
  expect(a.payout).toHaveBeenCalledWith(
    { account: "40700815000000000000", bank: "Банк" },
    true,
  );
  expect(a.reuseAccount).not.toHaveBeenCalled();
});
it.each([false, true])(
  "links to a private card form with the confirmed final intent %s",
  async (final) => {
    const { send } = session(
      { ...guest, status: "CONTRACTED", available: 10000 },
      (requestedFinal) =>
        "https://ii-tonya.ru/v1/lm/cards?launch=" +
        (requestedFinal ? "signed-final" : "signed-ordinary"),
    );
    if (final) await send("/stop");
    const reply = await send("", final ? "lm:terminate" : "lm:payout");
    expect(reply).toMatchObject({
      buttons: expect.arrayContaining([
        [
          {
            text: "Карта",
            web_app: {
              url:
                "https://ii-tonya.ru/v1/lm/cards?launch=" +
                (final ? "signed-final" : "signed-ordinary"),
            },
          },
        ],
      ]),
    });
  },
);

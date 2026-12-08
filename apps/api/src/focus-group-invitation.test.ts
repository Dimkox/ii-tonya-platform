import { expect, it, vi } from "vitest";
import { focusGroupInvitation } from "./focus-group-invitation.js";

it.each(["MP_FG_7842", "/start MP_FG_7842"])(
  "resolves %s through the database",
  async (text) => {
    const enter = vi.fn(async () => "MANAGER");
    expect(
      (await focusGroupInvitation(text, undefined, enter))?.text,
    ).toContain("48 000 ₽");
    expect(enter).toHaveBeenCalledWith("MP_FG_7842");
  },
);
it("checks organic eligibility on bare start and preserves the default welcome when ineligible", async () => {
  const enter = vi.fn(async () => null);
  expect(await focusGroupInvitation("/start", undefined, enter)).toBeNull();
  expect(enter).toHaveBeenCalledWith(null);
});
it.each([
  "/stats",
  "/start LM_INIT",
  "/start MP_REG",
  "заявка",
  "/start REF_123",
  "/start card_12345678",
  "/start promo_12345678",
])("preserves the existing handler for %s", async (text) => {
  const enter = vi.fn();
  expect(await focusGroupInvitation(text, undefined, enter)).toBeNull();
  expect(enter).not.toHaveBeenCalled();
});

it.each([
  "/start REF_0123456789AB",
  "REF_0123456789AB",
  "REF_Ё00000",
  "/start REF_A99998",
  "/start summer2026",
])(
  "offers organic entry on %s only when eligible and preserves the original route otherwise",
  async (command) => {
    const enter = vi
      .fn()
      .mockResolvedValueOnce(null)
      .mockResolvedValueOnce("SELF_SERVICE")
      .mockResolvedValueOnce("MANAGER");
    expect(await focusGroupInvitation(command, undefined, enter)).toBeNull();
    expect(
      (await focusGroupInvitation(command, undefined, enter))?.text,
    ).toContain("Ранняя посадка");
    expect(await focusGroupInvitation(command, undefined, enter)).toBeNull();
    expect(enter.mock.calls).toEqual([[null], [null], [null]]);
  },
);

it("offers only configured checkout and maps buttons to fixed installment choices", async () => {
  const enter = vi.fn(async () => "MANAGER");
  const checkout = vi.fn(async () => ({
    kind: "message" as const,
    text: "К оплате",
    buttons: [],
  }));
  const offer = await focusGroupInvitation(
    "/start",
    undefined,
    enter,
    checkout,
  );
  expect(offer?.buttons[0]).toEqual([
    {
      text: "Условия участия",
      url: "https://ii-tonya.ru/oferta#focus-group-appendix",
    },
  ]);
  expect(
    offer?.buttons
      .slice(1)
      .flat()
      .map((b) => b.callback_data),
  ).toEqual(["fg:pay:full", "fg:pay:split"]);
  for (const action of ["full", "split", "second"])
    await focusGroupInvitation("", "fg:pay:" + action, enter, checkout);
  expect(checkout.mock.calls).toEqual([
    ["full", 1],
    ["split", 1],
    ["split", 2],
  ]);
  expect(
    await focusGroupInvitation("", "fg:pay:1", enter, checkout),
  ).toBeNull();
  expect(
    (await focusGroupInvitation("/start", undefined, enter))?.buttons,
  ).toEqual([]);
});

it("accepts a receipt email only in an explicit focus-group payment command", async () => {
  const checkout = vi.fn(async () => ({
    kind: "message" as const,
    text: "Оплата",
    buttons: [],
  }));
  const enter = vi.fn();
  expect(
    await focusGroupInvitation(
      "person@example.org",
      undefined,
      enter,
      checkout,
    ),
  ).toBeNull();
  const result = await focusGroupInvitation(
    "/fg_receipt split person@example.org",
    undefined,
    enter,
    checkout,
  );
  expect(result?.text).toBe("Оплата");
  expect(checkout).toHaveBeenCalledWith("split", 1, "person@example.org");
  expect(enter).not.toHaveBeenCalled();
});

it("acknowledges declining only after the waitlist transition succeeds", async () => {
  const decline = vi.fn(async () => true);
  const result = await focusGroupInvitation(
    "",
    "fg:decline",
    vi.fn(),
    undefined,
    decline,
  );
  expect(decline).toHaveBeenCalledOnce();
  expect(result?.text).toContain("останетесь в списке ожидания");
  expect(result?.buttons).toEqual([]);
});
it.each(["MG_FG_0001", "/start MG_FG_9999"])("recognizes %s", async (text) => {
  const enter = vi.fn(async () => "MANAGER");
  expect(await focusGroupInvitation(text, undefined, enter)).not.toBeNull();
  expect(enter).toHaveBeenCalledWith(text.replace("/start ", ""));
});
it.each(["/start MG_FG_10000", "MG_FG_A123"])(
  "rejects malformed %s",
  async (text) => {
    const enter = vi.fn();
    expect(await focusGroupInvitation(text, undefined, enter)).toBeNull();
    expect(enter).not.toHaveBeenCalled();
  },
);

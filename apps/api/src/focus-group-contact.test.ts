import { expect, it, vi } from "vitest";
import { focusGroupInvitation } from "./focus-group-invitation.js";

it.each([
  [
    "SELF_SERVICE",
    "Хочу в Фокус-группу",
    "fg:interest:self",
    "fg_interest_self_service",
  ],
  [
    "MANAGER",
    "Задать вопрос менеджеру",
    "fg:interest:manager",
    "fg_question_manager",
  ],
  [
    "LEAD_MANAGER",
    "Задать вопрос менеджеру",
    "fg:interest:manager",
    "fg_question_manager",
  ],
] as const)(
  "accepts a consultation before checkout for %s",
  async (source, label, action, kind) => {
    const request = vi.fn(async () => true);
    const enter = vi.fn(async () => source);
    const offer = await focusGroupInvitation(
      "/start",
      undefined,
      enter,
      undefined,
      undefined,
      request,
    );
    expect(offer?.buttons.flat()).toContainEqual({
      text: label,
      callback_data: action,
    });
    const result = await focusGroupInvitation(
      "",
      action,
      enter,
      undefined,
      undefined,
      request,
    );
    expect(request).toHaveBeenCalledWith(kind);
    expect(enter).toHaveBeenCalledTimes(1);
    expect(result?.text).toContain("запрос");
  },
);

it("does not claim a lead when a forwarded or expired button is refused", async () => {
  const request = vi.fn(async () => false);
  const result = await focusGroupInvitation(
    "",
    "fg:interest:self",
    vi.fn(),
    undefined,
    undefined,
    request,
  );
  expect(result?.text).toContain("недоступ");
});

it("uses only a public partner display name in the introduction", async () => {
  const enter = vi.fn(async () => "MANAGER");
  const show = async (name: string) =>
    (
      await focusGroupInvitation(
        "/start MP_FG_102",
        undefined,
        enter,
        undefined,
        undefined,
        undefined,
        async () => name,
      )
    )?.text;
  expect(await show("Анна Петрова")).toContain(
    "Вас направил наш партнёр Анна Петрова.",
  );
  expect(await show("+7 123 0000000")).not.toContain("+7");
});

it("offers organic checkout only after the interest was actually saved, including repeat /start", async () => {
  let saved = false;
  const enter = async () => "SELF_SERVICE";
  const checkout = vi.fn(async () => ({
    kind: "message" as const,
    text: "Оплата",
    buttons: [],
  }));
  const show = (action?: string) =>
    focusGroupInvitation(
      "/start",
      action,
      enter,
      checkout,
      async () => true,
      async () => {
        saved = true;
        return true;
      },
      undefined,
      async () => saved,
    );
  const first = await show();
  expect(first?.buttons.flat().map((b) => b.callback_data)).toEqual([
    "fg:interest:self",
    "fg:decline",
  ]);
  expect(
    (await show("fg:interest:self"))?.buttons
      .flat()
      .map((b) => b.callback_data),
  ).toContain("fg:pay:full");
  expect((await show())?.buttons.flat().map((b) => b.callback_data)).toContain(
    "fg:pay:split",
  );
});

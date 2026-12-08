import { expect, it, vi } from "vitest";
import { focusGroupInvitation } from "./focus-group-invitation.js";

it("lets an invited expert select their own category before choosing a payment plan", async () => {
  const checkout = vi.fn(async () => ({
    kind: "message" as const,
    text: "",
    buttons: [],
  }));
  const select = vi.fn(async () => true);
  const dialog = (action?: string) =>
    focusGroupInvitation(
      "/start",
      action,
      async () => "MANAGER",
      checkout,
      undefined,
      undefined,
      undefined,
      undefined,
      select,
    );
  const offer = await dialog();
  expect(offer?.buttons.flat()).toContainEqual({
    text: "Хочу в Фокус-группу",
    callback_data: "fg:categories",
  });
  const categories = await dialog("fg:categories");
  expect(categories?.buttons.map((row) => row[0]?.text)).toEqual([
    "Голова и душа",
    "Тело",
    "Движение",
    "Организаторы",
    "Владельцы пространств",
  ]);
  const plans = await dialog("fg:category:events");
  expect(select).toHaveBeenCalledWith("Организаторы");
  expect(
    plans?.buttons
      .flat()
      .map((b) => b.callback_data)
      .filter(Boolean),
  ).toEqual(["fg:buy:full:events", "fg:buy:split:events"]);
  expect(plans?.buttons).toHaveLength(2);
  expect(checkout).not.toHaveBeenCalled();
  await focusGroupInvitation(
    "Доплатить 25 000 ₽",
    undefined,
    async () => "MANAGER",
    checkout,
  );
  expect(checkout).toHaveBeenCalledWith("split", 2);
});

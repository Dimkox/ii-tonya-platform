import { expect, it, vi } from "vitest";
import { salesManagerRegistration } from "./focus-group-registration.js";

it.each(["МП_ФГ", "/start MP_REG"])("asks for consent on %s", async (text) => {
  const consent = vi.fn();
  const result = await salesManagerRegistration(text, undefined, consent);
  expect(result?.text).toContain("https://ii-tonya.ru/privacy");
  expect(result?.buttons.flat().map((button) => button.text)).toEqual([
    "Даю согласие",
    "Отказываюсь",
  ]);
  expect(consent).not.toHaveBeenCalled();
});

it("returns the persisted manager code only after consent", async () => {
  const consent = vi.fn(async () => "MP_FG_7842");
  const accept = await salesManagerRegistration("", "fg:mp:accept", consent);
  expect(accept?.text).toContain("MP_FG_7842");
  expect(accept?.text).toContain("отправить код в промобот");
  expect(accept?.text).toContain("48 000 ₽");
  expect(accept?.text).toContain("продажа будет закреплена за вами");
  expect(accept?.buttons.flat()).toContainEqual({
    text: "Скопировать мой код",
    copy_text: { text: "MP_FG_7842" },
  });
  expect(accept?.text).toContain("договор");
  expect(consent).toHaveBeenCalledOnce();
  const refuse = await salesManagerRegistration("", "fg:mp:decline", consent);
  expect(refuse?.text).toContain("Регистрация отменена");
  expect(
    await salesManagerRegistration("/start LM_INIT", undefined, consent),
  ).toBeNull();
  expect(consent).toHaveBeenCalledOnce();
});

it.each(["MG_FG_0123", "MP_FG_7842"])(
  "offers a personal checkout entry link for %s",
  async (code) => {
    const result = await salesManagerRegistration(
      "",
      "fg:mp:accept",
      async () => code,
    );
    expect(result?.buttons.flat()).toContainEqual({
      text: "Скопировать ссылку для клиента",
      copy_text: {
        text: "https://t.me/ii_tonya_expert_promo_bot?start=" + code,
      },
    });
  },
);

it("shows earned commission without registering a new manager", async () => {
  const register = vi.fn();
  const results = vi.fn(async () => ({ orders: 2, rubles: "24500" }));
  const reply = await salesManagerRegistration(
    "",
    "fg:mp:stats",
    register,
    results,
  );
  expect(reply?.text).toContain("заказов: 2");
  expect(reply?.text).toContain("24500 ₽");
  expect(register).not.toHaveBeenCalled();
});

it("offers commission history when registration is archived", async () => {
  const result = await salesManagerRegistration(
    "",
    "fg:mp:accept",
    async () => null,
  );
  expect(result?.text).toContain("Регистрация завершена");
  expect(result?.buttons).toEqual([
    [{ text: "Мои результаты / Комиссии", callback_data: "fg:mp:stats" }],
  ]);
});

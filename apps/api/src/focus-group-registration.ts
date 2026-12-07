import { partnerBotLink, type LmResult } from "./lm-promo-dialog.js";

type Message = Extract<LmResult, { kind: "message" }>;

export async function salesManagerRegistration(
  text: string,
  callback: string | undefined,
  registerConsentingManager: () => Promise<string | null>,
  readResults?: () => Promise<{ orders: number; rubles: string } | undefined>,
): Promise<Message | null> {
  if (callback === "fg:mp:stats" && readResults) {
    const results = await readResults();
    return {
      kind: "message",
      text: results
        ? `В текущем цикле полностью оплаченных заказов: ${results.orders}. Комиссия к выплате: ${results.rubles} ₽. После пяти полностью оплаченных заказов система автоматически готовит выплату для проверки бухгалтером.`
        : "Чтобы посмотреть результаты, зарегистрируйтесь как менеджер фокус-группы.",
      buttons: [],
    };
  }
  if (callback === "fg:mp:decline") {
    return { kind: "message", text: "Регистрация отменена.", buttons: [] };
  }
  if (callback === "fg:mp:accept") {
    const code = await registerConsentingManager();
    if (!code)
      return {
        kind: "message",
        text: "Регистрация завершена. Менеджеры могут посмотреть результаты продаж в разделе комиссий.",
        buttons: [
          [{ text: "Мои результаты / Комиссии", callback_data: "fg:mp:stats" }],
        ],
      };
    return {
      kind: "message",
      text: [
        `Ваш рабочий промокод: ${code}`,
        "Отправьте клиенту личную ссылку через кнопку ниже. Попросите открыть промобот и нажать «Старт». Также можно отправить код в промобот вручную. Бот предложит оплатить участие сразу за 48 000 ₽ или двумя взносами по 25 000 ₽ и выдаст ссылку ЮKassa, когда клиенту назначат категорию, для него будет забронировано место и указан контакт для чека.",
        "Если эксперт впервые войдёт в фокус-группу по вашему коду, продажа будет закреплена за вами. После полной оплаты ваша комиссия появится в разделе «Мои результаты / Комиссии».",
        "Перед началом работы подпишите договор с менеджером проекта и укажите в нём этот код. Если код изменится, сообщите менеджеру.",
      ].join("\n\n"),
      buttons: [
        [
          {
            text: "Скопировать ссылку для клиента",
            copy_text: { text: partnerBotLink(code) },
          },
        ],
        [{ text: "Скопировать мой код", copy_text: { text: code } }],
        [{ text: "Мои результаты / Комиссии", callback_data: "fg:mp:stats" }],
      ],
    };
  }
  if (callback || !/^(?:МП_ФГ|\/start MP_REG)$/iu.test(text.trim()))
    return null;
  return {
    kind: "message",
    text: "Вы регистрируетесь как менеджер по продажам фокус-группы «ии-Тоня». Для связи и расчёта вознаграждения нужно ваше согласие на обработку ФИО и контактных данных. Политика конфиденциальности: https://ii-tonya.ru/privacy",
    buttons: [
      [
        { text: "Даю согласие", callback_data: "fg:mp:accept" },
        { text: "Отказываюсь", callback_data: "fg:mp:decline" },
      ],
    ],
  };
}

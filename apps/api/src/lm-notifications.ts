export type LmEvent = {
  id: string;
  kind: string;
  tg_user_id: string;
  request_id: string;
  payload: Record<string, unknown>;
};
interface LmStaffDestinations {
  staffToken: string;
  promoToken: string;
  chatId: string;
}

export type LmDestinations = ({ promoToken: string } | LmStaffDestinations) & {
  contractAvailable?: boolean;
};

const fileLimit = 20 * 1024 * 1024;
type BotResult = {
  file_path?: string;
  file_size?: number;
  message_id?: number;
};
class UnknownTelegramChat extends Error {}

async function callBot(
  send: typeof fetch,
  token: string,
  method: string,
  body: Record<string, unknown> | FormData,
): Promise<BotResult> {
  const options =
    body instanceof FormData
      ? { body }
      : {
          headers: { "content-type": "application/json" },
          body: JSON.stringify(body),
        };
  const response = await send(
    "https://api.telegram.org/bot" + token + "/" + method,
    {
      method: "POST",
      redirect: "error",
      signal: AbortSignal.timeout(15000),
      ...options,
    },
  );
  const result = (await response.json()) as {
    ok?: boolean;
    description?: string;
    result?: BotResult;
  };
  if (
    result.ok === false &&
    ((response.status === 400 &&
      result.description === "Bad Request: chat not found") ||
      (response.status === 403 &&
        result.description ===
          "Forbidden: bot can't initiate conversation with a user"))
  )
    throw new UnknownTelegramChat("lm_telegram_chat_unavailable");
  if (!response.ok || result.ok !== true || !result.result)
    throw new Error("lm_telegram_delivery_failed");
  return result.result;
}

async function relayScan(
  event: LmEvent,
  d: LmStaffDestinations,
  send: typeof fetch,
  keyboard: object,
) {
  const p = event.payload;
  const file = await callBot(send, d.promoToken, "getFile", {
    file_id: p.file_id,
  });
  const path = file.file_path ?? "";
  if (
    !/^(?:documents|photos)\/[a-zA-Z0-9_-]+\.[a-zA-Z0-9]{1,6}$/u.test(path) ||
    !Number.isSafeInteger(file.file_size) ||
    !file.file_size ||
    file.file_size > fileLimit
  )
    throw new Error("lm_scan_invalid");
  // A file_id is scoped to the uploading bot. Only the bytes cross to the staff bot.
  const response = await send(
    "https://api.telegram.org/file/bot" + d.promoToken + "/" + path,
    {
      redirect: "error",
      signal: AbortSignal.timeout(15000),
    },
  );
  if (!response.ok || !response.body) throw new Error("lm_scan_unavailable");
  const reader = response.body.getReader();
  const chunks: BlobPart[] = [];
  let length = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    length += value.length;
    if (length > fileLimit) {
      await reader.cancel();
      throw new Error("lm_scan_too_large");
    }
    chunks.push(Uint8Array.from(value));
  }
  if (!length) throw new Error("lm_scan_empty");
  const blob = new Blob(chunks);
  const bytes = Buffer.from(await blob.slice(0, 8).arrayBuffer());
  const extension =
    bytes.subarray(0, 5).toString() === "%PDF-"
      ? "pdf"
      : bytes.subarray(0, 3).equals(Buffer.from([0xff, 0xd8, 0xff]))
        ? "jpg"
        : bytes.equals(
              Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
            )
          ? "png"
          : undefined;
  if (!extension) throw new Error("lm_scan_type_invalid");
  const form = new FormData();
  form.set("chat_id", d.chatId);
  form.set("protect_content", "true");
  form.set(
    "caption",
    "Подписанный договор ЛМ. Проверьте подписи.\n" +
      String(p.full_name ?? "") +
      "\nЗаявка " +
      event.request_id,
  );
  form.set("document", blob, "contract." + extension);
  form.set("reply_markup", JSON.stringify(keyboard));
  await callBot(send, d.staffToken, "sendDocument", form);
}

export async function deliverLmEvent(
  e: LmEvent,
  d: LmDestinations,
  send: typeof fetch = globalThis.fetch,
): Promise<void> {
  const p = e.payload;
  const button = (text: string, callback_data: string) => ({
    text,
    callback_data,
  });
  const staffAction = (text: string, action: string) =>
    button(
      text,
      "lm:" +
        action +
        ":" +
        (e.kind.startsWith("staff_payout") ? e.request_id : e.id),
    );
  const contractKeyboard = {
    inline_keyboard: [
      [
        staffAction("Одобрить договор", "approve"),
        staffAction("Отклонить", "reject"),
      ],
      [staffAction("Запросить документы", "request_docs")],
    ],
  };
  const isStaff = e.kind.startsWith("staff_");
  if (isStaff && !("staffToken" in d))
    throw new Error("lm_staff_destination_required");
  if (
    !isStaff &&
    (!/^[1-9]\d{0,15}$/u.test(e.tg_user_id) ||
      !Number.isSafeInteger(Number(e.tg_user_id)))
  )
    throw new Error("lm_private_destination_required");
  if (e.kind === "staff_scan" && "staffToken" in d) {
    await relayScan(e, d, send, contractKeyboard);
    return;
  }
  const lines = [
    ["ФИО", p.full_name],
    ["ИНН", p.inn],
    ["Статус", p.tax_status],
    ["Регион", p.region],
    ["Почта", p.email],
    ["Телефон", p.phone],
  ]
    .filter(([, value]) => value != null && value !== "")
    .map(([k, v]) => k + ": " + v);
  let text: string;
  let keyboard: { inline_keyboard: ReturnType<typeof button>[][] } | undefined;
  switch (e.kind) {
    case "staff_contract":
      text = [
        "Новая заявка на договор ЛМ " + e.request_id,
        "Telegram ID: " + e.tg_user_id,
        ...lines,
        "Ожидаем скан подписанного договора.",
      ].join("\n");
      keyboard = {
        inline_keyboard: [
          [
            staffAction("Отклонить", "reject"),
            staffAction("Запросить документы", "request_docs"),
          ],
        ],
      };
      break;
    case "staff_help":
      text = [
        "Нужна помощь при оформлении ЛМ.",
        "Telegram ID: " + e.tg_user_id,
        ...lines,
      ].join("\n");
      break;
    case "staff_payout":
    case "staff_payout_approved":
      text = [
        (e.kind === "staff_payout"
          ? "Заявка на выплату ЛМ "
          : "Одобрена выплата ЛМ ") + String(p.full_name ?? ""),
        "Заявка " + e.request_id,
        "Сумма: " + p.amount + " ₽",
        ...(p.details &&
        typeof p.details === "object" &&
        "card_ref" in p.details
          ? [
              "Карта: " +
                String((p.details as Record<string, unknown>).bank) +
                " ···· " +
                String((p.details as Record<string, unknown>).last4),
              ...(e.kind === "staff_payout_approved"
                ? [
                    "В личном чате со служебным ботом отправьте /card " +
                      e.request_id,
                  ]
                : []),
            ]
          : [
              "Реквизиты: " +
                (typeof p.details === "string"
                  ? p.details
                  : Object.values(
                      (p.details ?? {}) as Record<string, unknown>,
                    ).join(" · ")),
            ]),
      ].join("\n");
      keyboard = {
        inline_keyboard:
          e.kind === "staff_payout"
            ? [
                [
                  staffAction("Одобрить выплату", "pay_approve"),
                  staffAction("Отклонить", "pay_reject"),
                ],
              ]
            : [
                [staffAction("Отметить перевод", "paid")],
                [staffAction("Банк отклонил перевод", "pay_failed")],
              ],
      };
      break;
    case "promo_payout_rejected":
      text =
        "Заявка на выплату отклонена. Причина: " +
        p.reason +
        "\nПо этой заявке разблокировано " +
        p.amount +
        " ₽. Вы можете подать новую заявку.";
      keyboard = { inline_keyboard: [[button("Мои результаты", "lm:stats")]] };
      break;
    case "promo_approved":
      text =
        "✅ Договор одобрен! Теперь начисления фиксируются официально. Минимальная сумма выплаты — 10 000 ₽.";
      keyboard = { inline_keyboard: [[button("Мои результаты", "lm:stats")]] };
      break;
    case "promo_rejected":
      text =
        "Менеджер отклонил заявку. Причина: " +
        p.reason +
        "\nИсправьте данные и нажмите «Оформить снова».";
      keyboard = {
        inline_keyboard: [[button("Оформить снова", "lm:contract")]],
      };
      break;
    case "promo_docs":
      text =
        "Менеджер запросил дополнительные документы. " +
        p.reason +
        "\nНажмите «Прислать документы», затем отправьте исправленный файл в этот чат.";
      keyboard = {
        inline_keyboard: [[button("Прислать документы", "lm:contract")]],
      };
      break;
    case "promo_paid":
      text = "💸 Выплата произведена. Остаток на счёте: " + p.balance + " ₽.";
      break;
    case "promo_accrued": {
      const firstGuestPayment =
        p.first_payment === true && p.status === "ACTIVE_GUEST";
      text =
        p.first_payment === true
          ? "🎉 Первый резидент по вашей рекомендации оплатил участие! Вам начислено 1 000 ₽."
          : "Приглашённый вами резидент оплатил тариф. Вам начислено 1 000 ₽.";
      if (p.focus_group === true && typeof p.balance === "number") {
        const balance = p.balance
          .toLocaleString("ru-RU")
          .replaceAll("\u00a0", " ");
        text = `Приглашённый вами эксперт оплатил участие в фокус-группе. Вам начислено 1 000 ₽. Текущий баланс: ${balance} ₽.`;
      }
      if (firstGuestPayment)
        text += d.contractAvailable
          ? " Хотите оформить договор для будущих выплат?"
          : " Баланс продолжит расти. Когда откроется оформление договоров, подать заявку можно будет в кабинете партнёра.";
      keyboard = {
        inline_keyboard: [
          ...(firstGuestPayment && d.contractAvailable
            ? [[button("Оформить договор", "lm:contract")]]
            : []),
          [button("Мои результаты", "lm:stats")],
        ],
      };
      break;
    }
    case "promo_threshold":
      text = "🎉 Достигнут порог выплаты! На счёте " + p.balance + " ₽.";
      keyboard = {
        inline_keyboard:
          p.status === "CONTRACTED"
            ? [
                [button("Оформить выплату", "lm:payout")],
                [button("Продолжить работу", "lm:menu")],
              ]
            : [[button("Оформить договор", "lm:contract")]],
      };
      break;
    default:
      throw new Error("lm_event_unsupported");
  }
  const staff = isStaff && "staffToken" in d ? d : undefined;
  await callBot(send, staff ? staff.staffToken : d.promoToken, "sendMessage", {
    chat_id: staff ? staff.chatId : e.tg_user_id,
    text,
    protect_content: true,
    link_preview_options: { is_disabled: true },
    ...(keyboard ? { reply_markup: keyboard } : {}),
  });
}

export async function sendFocusGroupOnboardingInvite(
  token: string,
  chatId: string,
  send: typeof fetch = globalThis.fetch,
): Promise<void> {
  const receipt = await callBot(send, token, "sendMessage", {
    chat_id: chatId,
    protect_content: true,
    text: "Начинаем настройку вашего профиля! Татьяна лично курирует ваш вход в проект. Давайте шаг за шагом создадим вашу карточку, чтобы Тоня могла рекомендовать вас клиентам.",
    reply_markup: {
      inline_keyboard: [
        [{ text: "Начать заполнение", callback_data: "fg:profile:start" }],
      ],
    },
  });
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_onboarding_receipt_required");
}

export async function sendFocusGroupChatInvite(
  token: string,
  chatId: string,
  inviteUrl: string,
  deadline: string | null,
  send: typeof fetch = globalThis.fetch,
): Promise<void> {
  if (
    !/^https:\/\/t\.me\/(?:\+|joinchat\/)[A-Za-z0-9_-]{8,128}$/u.test(inviteUrl)
  )
    throw new Error("fg_chat_invite_invalid");
  const receipt = await callBot(send, token, "sendMessage", {
    chat_id: chatId,
    protect_content: true,
    text:
      (deadline
        ? `Первый платёж принят! Внесите оставшиеся 25 000 ₽ в течение 2–3 недель, до ${deadline} по Москве. `
        : "Оплата принята! ") +
      "Добро пожаловать в фокус-группу. Ваша публичная карточка пока скрыта. Татьяна отдельно пригласит вас заполнить профиль.",
    reply_markup: {
      inline_keyboard: [
        [{ text: "Войти в закрытый чат", url: inviteUrl }],
        ...(deadline
          ? [[{ text: "Доплатить 25 000 ₽", callback_data: "fg:pay:second" }]]
          : []),
      ],
    },
  });
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_chat_receipt_required");
}

export async function sendFocusGroupPayoutNotice(
  token: string,
  chatId: string,
  batch: {
    id: string;
    manager: string;
    orders: number;
    rubles: string;
    publicName: string | null;
    contractRef: string | null;
  },
  send: typeof fetch = globalThis.fetch,
) {
  const receipt = await callBot(send, token, "sendMessage", {
    chat_id: chatId,
    protect_content: true,
    text: [
      `Выплата менеджеру фокус-группы${batch.publicName ? " — " + batch.publicName : ""}. Telegram ID: ${batch.manager}.`,
      `Оплаченных заказов: ${batch.orders}. Сумма: ${batch.rubles} ₽.`,
      batch.contractRef
        ? `Сверьте реквизиты с подписанным договором № ${batch.contractRef}.`
        : "В системе ещё нет номера подписанного договора. Перед переводом сверьте договор и реквизиты с бухгалтером.",
    ].join("\n"),
    reply_markup: {
      inline_keyboard: [
        [
          { text: "Перевод выполнен", callback_data: `fg:paid:${batch.id}` },
          { text: "Отложить", callback_data: `fg:defer:${batch.id}` },
        ],
      ],
    },
  });
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_payout_notice_receipt_required");
}

export async function sendFocusGroupInstallmentReminder(
  token: string,
  chatId: string,
  reminder: {
    recipient: string;
    participant: string;
    days: number;
    deadline: string;
    graceEnds: string;
  },
  send: typeof fetch = globalThis.fetch,
  staffGroup?: string,
) {
  const staff = reminder.recipient === "staff";
  const body = {
    chat_id: chatId,
    protect_content: true,
    text:
      reminder.days === -1
        ? staff
          ? `🔴 Просрочен второй взнос участника ${reminder.participant}. По условиям оферты оплату можно принять до ${reminder.graceEnds} по Москве.`
          : `Срок второго взноса прошёл. По условиям оферты вы ещё можете оплатить 25 000 ₽ до ${reminder.graceEnds} по Москве. Если нужна помощь, свяжитесь с менеджером.`
        : (staff ? `Участник фокус-группы ${reminder.participant}. ` : "") +
          (reminder.days === 1
            ? "Срок второго взноса истекает завтра."
            : "До второго взноса осталась неделя.") +
          ` Сумма 25 000 ₽. Срок оплаты: ${reminder.deadline} по Москве.`,
    ...(staff
      ? {}
      : {
          reply_markup: {
            inline_keyboard: [
              [{ text: "Доплатить 25 000 ₽", callback_data: "fg:pay:second" }],
            ],
          },
        }),
  };
  let receipt: BotResult;
  try {
    receipt = await callBot(send, token, "sendMessage", body);
  } catch (error) {
    if (
      !staff ||
      !staffGroup ||
      staffGroup === chatId ||
      !(error instanceof UnknownTelegramChat)
    )
      throw error;
    receipt = await callBot(send, token, "sendMessage", {
      ...body,
      chat_id: staffGroup,
    });
  }
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_reminder_receipt_required");
}

export async function sendFocusGroupPaidConfirmation(
  token: string,
  chatId: string,
  rubles: string,
  send: typeof fetch = globalThis.fetch,
) {
  const receipt = await callBot(send, token, "sendMessage", {
    chat_id: chatId,
    protect_content: true,
    text: `Ваша выплата за продажи фокус-группы произведена: ${rubles} ₽. Следующий цикл начислений запущен.`,
  });
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_paid_confirmation_receipt_required");
}

export async function sendFocusGroupSaleNotice(
  destination: Pick<LmStaffDestinations, "staffToken" | "promoToken">,
  chatId: string,
  participant: string,
  kind: "organic" | "full" | "first" | "second",
  send: typeof fetch = globalThis.fetch,
) {
  const messages = {
    organic: "оплатил участие в фокус-группе без промокода.",
    full: "оплатил участие полностью. Ваша комиссия: 12 000 ₽.",
    first: "внес первый взнос. Ждём второй.",
    second: "завершил оплату в рассрочку. Ваша комиссия: 12 500 ₽.",
  };
  const body = {
    chat_id: chatId,
    protect_content: true,
    text: `Участник ${participant} ${messages[kind]}`,
  };
  let receipt: BotResult;
  try {
    receipt = await callBot(send, destination.staffToken, "sendMessage", body);
  } catch (error) {
    if (kind === "organic" || !(error instanceof UnknownTelegramChat))
      throw error;
    receipt = await callBot(send, destination.promoToken, "sendMessage", body);
  }
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_sale_notice_receipt_required");
}

export async function sendFocusGroupClosure(
  token: string,
  chatId: string,
  send: typeof fetch = globalThis.fetch,
) {
  const receipt = await callBot(send, token, "sendMessage", {
    chat_id: chatId,
    protect_content: true,
    text: "🔒 Специальное предложение по Фокус-группе завершено. Вы переведены в основной режим коммуникации проекта «ии-Тоня». Мы скоро откроем демо-доступ для всех резидентов. Пожалуйста, ожидайте дальнейших новостей.",
  });
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_closure_receipt_required");
}

export async function sendFocusGroupEnrollmentReminder(
  token: string,
  chatId: string,
  day: 20 | 23 | 25,
  secondDue: boolean,
  send: typeof fetch = globalThis.fetch,
  firstPlan?: string | null,
) {
  const opening = {
    20: "До закрытия набора осталось 5 дней.",
    23: "До закрытия набора осталось 2 дня.",
    25: "Сегодня последний день набора.",
  }[day];
  const text = secondDue
    ? "Первый взнос уже принят. Остаток по вашей рассрочке — 25 000 ₽. Индивидуальный срок второго взноса сохраняется."
    : "Набор закрывается в конце 25 декабря по Москве. Год участия стоит 48 000 ₽ при оплате сразу или 50 000 ₽ двумя взносами.";
  const buttons = secondDue
    ? [[{ text: "Доплатить 25 000 ₽", callback_data: "fg:pay:second" }]]
    : [
        [
          firstPlan === "full"
            ? {
                text: "Продолжить оплату 48 000 ₽",
                callback_data: "fg:pay:full",
              }
            : firstPlan === "split"
              ? {
                  text: "Продолжить оплату взноса 25 000 ₽",
                  callback_data: "fg:pay:split",
                }
              : { text: "Хочу в Фокус-группу", callback_data: "fg:categories" },
        ],
        [
          {
            text: day === 25 ? "Отказаться" : "Не интересно",
            callback_data: "fg:decline",
          },
        ],
      ];
  const receipt = await callBot(send, token, "sendMessage", {
    chat_id: chatId,
    protect_content: true,
    text: opening + " " + text,
    reply_markup: { inline_keyboard: buttons },
  });
  if (
    !Number.isSafeInteger(receipt.message_id) ||
    Number(receipt.message_id) <= 0
  )
    throw new Error("fg_campaign_receipt_required");
}

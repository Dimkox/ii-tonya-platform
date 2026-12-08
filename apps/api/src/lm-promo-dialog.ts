import type {
  ExpertApplicantService,
  ResidentDocument,
} from "@ii-tonya/application";

import type { ReceiptChoice } from "./focus-group-receipt-prompt.js";
export type LmInput = Parameters<ExpertApplicantService["handle"]>[0] & {
  receiptReply?: ReceiptChoice;
};
export type LmButton = {
  text: string;
  callback_data?: string;
  url?: string;
  web_app?: { url: string };
  copy_text?: { text: string };
};
type Buttons = LmButton[][];
export type LmResult =
  | { kind: "message"; text: string; buttons: Buttons; promptEmail?: true }
  | { kind: "document"; document: string; caption: string; buttons: Buttons }
  | { kind: "duplicate" }
  | { kind: "continue"; text: string };
export type LmDialog = {
  step: string;
  attempts: number;
  draft: Record<string, string>;
};
export type LmProfile = {
  status: string;
  promo_code: string;
  clicks: number;
  registrations: number;
  paid: number;
  total_earned: number | string;
  available: number | string;
  pending?: number | string;
  under_review?: number | string;
  balance: number | string;
  request_id?: string;
  contract_state?: string;
  unblock_date?: string;
};
export interface LmActions {
  cardFormLink?: (final: boolean) => string;
  profile(): Promise<LmProfile | null>;
  consent(): Promise<LmProfile | null>;
  attribute(code: string): Promise<boolean>;
  submit(fields: Record<string, string>): Promise<string | null>;
  upload(id: string, media: ResidentDocument): Promise<boolean>;
  help(fields: Record<string, string>): Promise<string | null>;
  previousAccount(): Promise<{ id: string; suffix: string } | null>;
  reuseAccount(id: string, terminate: boolean): Promise<string | null>;
  payout(
    details: Record<string, string>,
    terminate: boolean,
  ): Promise<string | null>;
}

function cardButton(url: string | undefined): Buttons {
  return url
    ? [
        [
          {
            text: "Карта",
            web_app: { url },
          },
        ],
      ]
    : [];
}

function accountPrompt(url: string | undefined) {
  return say(
    url
      ? "Введите номер банковского счёта (20 цифр) или нажмите «Карта», чтобы указать карту в защищённой форме."
      : "Введите номер банковского счёта для выплаты (20 цифр).",
    [...cardButton(url), back],
  );
}

export function classifyLmEntry(text: string) {
  const clean = text.trim();
  if (/^(?:партн[её]р\s+лм|\/start LM_INIT)$/iu.test(clean))
    return { type: "enter" } as const;
  const code = /^(?:\/start\s+)?(LM_[1-9][0-9]{0,19}_[A-Z0-9]{4,32})$/iu.exec(
    clean,
  )?.[1];
  return code ? ({ type: "invite", code: code.toUpperCase() } as const) : null;
}

export function validLmInn(text: string): boolean {
  if (!/^\d{12}$/u.test(text) || /^(\d)\1{11}$/u.test(text)) return false;
  const digits = [...text].map(Number);
  const sum = (weights: number[]) =>
    (weights.reduce((n, w, i) => n + w * digits[i]!, 0) % 11) % 10;
  return (
    sum([7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[10] &&
    sum([3, 7, 2, 4, 10, 3, 5, 9, 4, 6, 8]) === digits[11]
  );
}
const questions = {
  full_name: "Введите ваши фамилию, имя и отчество (при наличии).",
  inn: "Введите ваш ИНН из 12 цифр.",
  region: "Укажите регион проживания.",
  email: "Укажите адрес электронной почты.",
  phone: "Введите номер телефона с кодом страны.",
};
type Field = keyof typeof questions;
const fields = Object.keys(questions) as Field[];
export function validLmAnswer(field: Field, text: string): boolean {
  if (text.length > 200 || /[\p{Cc}\p{Cf}]/u.test(text)) return false;
  switch (field) {
    case "full_name":
      return /^[\p{L}][\p{L}’'-]*(?: [\p{L}][\p{L}’'-]*){1,5}$/u.test(text);
    case "inn":
      return validLmInn(text);
    case "region":
      return /^[\p{L}][\p{L}\p{N}., -]{1,99}$/u.test(text);
    case "email":
      return /^[^\s@]+@[^\s@]+\.[^\s@]{2,}$/u.test(text);
    case "phone":
      return (
        /^\+?[\d ()-]+$/u.test(text) &&
        /^\d{10,15}$/u.test(text.replace(/\D/gu, ""))
      );
  }
}
const btn = (text: string, name: string): LmButton => ({
  text,
  callback_data: "lm:" + name,
});
const back = [btn("В меню партнёра", "menu")];
const say = (text: string, buttons: Buttons = []): LmResult => ({
  kind: "message",
  text,
  buttons,
});
const roubles = (amount: string | number) =>
  Number(amount).toLocaleString("ru-RU") + " ₽";
const taxHelp =
  "Статус самозанятого можно оформить через сервис ФНС «Мой налог». Когда зарегистрируетесь, вернитесь к оформлению договора.";
function setStep(
  d: LmDialog,
  step: string,
  draft: Record<string, string> = {},
) {
  d.step = step;
  d.draft = draft;
  d.attempts = 0;
}
export const partnerBotLink = (code: string) =>
  "https://t.me/ii_tonya_expert_promo_bot?start=" + code;
function menu(p: LmProfile): LmResult {
  const buttons: Buttons = [
    [
      {
        text: "Скопировать личную ссылку",
        copy_text: { text: partnerBotLink(p.promo_code) },
      },
    ],
    [{ text: "Скопировать мой код", copy_text: { text: p.promo_code } }],
    [
      btn("Материалы для рассылки", "materials"),
      btn("📊 Мои результаты", "stats"),
    ],
  ];
  if (p.status === "ACTIVE_GUEST" || p.contract_state === "changes_requested")
    buttons.push([btn("📝 Оформить сотрудничество", "contract")]);
  if (p.status === "CONTRACTED" && Number(p.available) >= 10000)
    buttons.push([btn("Оформить выплату", "payout")]);
  buttons.push([btn("Хочу выйти и забрать остаток", "stop")]);
  return say(
    "Твой кабинет партнёра ии-Тони. ✨\n\nТвой промокод для коллег: " +
      p.promo_code +
      "\nОткрой «Материалы для рассылки»: там твоя личная ссылка и два готовых приглашения для коллег. За оплатившего резидента начисляется 1 000 ₽.",
    buttons,
  );
}
function stats(p: LmProfile): LmResult {
  const buttons: Buttons = [];
  if (p.status === "ACTIVE_GUEST" || p.contract_state === "changes_requested")
    buttons.push([
      btn("📝 Оформить сотрудничество", "contract"),
      btn("Как получить статус СЗ?", "taxhelp"),
    ]);
  if (p.status === "CONTRACTED" && Number(p.available) >= 10000)
    buttons.push([btn("Оформить выплату", "payout")]);
  return say(
    `📈 Твои показатели на сегодня\n\nПереходов: ${p.clicks}\nРегистраций: ${p.registrations}\nОплативших резидентов: ${p.paid}\nЗаработано всего: ${roubles(p.total_earned)}\nБаланс: ${roubles(p.balance)}\nДоступно к выплате: ${roubles(p.available)}\n\nЗа каждого нового оплатившего резидента вы получаете 1 000 ₽. Через 30 дней после оплаты начисление доступно к выплате. Полный возврат в эти 30 дней отменяет начисление. Для обычной выплаты нужны договор и доступная сумма от 10 000 ₽. При закрытии договора срок тот же, минимальной суммы нет.`,
    [...buttons, back],
  );
}
export async function lmDialog(
  input: LmInput,
  d: LmDialog,
  actions: LmActions,
  contractUrl?: string,
): Promise<LmResult | null> {
  const text = input.text.trim(),
    cb = input.callbackData;
  const entry = !cb && !input.media ? classifyLmEntry(text) : null;
  if (cb && !cb.startsWith("lm:")) {
    setStep(d, "idle");
    return null;
  }
  if (entry?.type === "invite") {
    setStep(d, "idle");
    const ok = await actions.attribute(entry.code);
    return ok
      ? { kind: "continue", text: "/start" }
      : say(
          "Не удалось применить код партнёра. Проверьте код или нажмите /start для обычной регистрации.",
        );
  }
  if (
    !cb &&
    !entry &&
    ((text.startsWith("/") && !["/stats", "/stop"].includes(text)) ||
      /^REF[_-]/iu.test(text))
  ) {
    setStep(d, "idle");
    return null;
  }
  const action = cb?.slice(3);
  const explicit =
    entry || action || /^(?:\/stats|\/stop|оформить снова)$/iu.test(text);
  if (!explicit && d.step === "idle") return null;
  const p = await actions.profile();
  if (entry?.type === "enter" || (action === "agree" && d.step === "consent")) {
    if (
      p &&
      p.status !== "CLOSED" &&
      p.status !== "TERMINATED_PENDING_PAYMENT"
    ) {
      setStep(d, "idle");
      return menu(p);
    }
    if (
      p?.status === "TERMINATED_PENDING_PAYMENT" ||
      (p?.unblock_date && Date.parse(p.unblock_date) > Date.now())
    ) {
      setStep(d, "idle");
      return say(
        "Партнёрский договор закрывается или действует срок ожидания. Повторный вход доступен после завершения выплаты и 30 дней с даты расторжения.",
      );
    }
    if (action === "agree") {
      const guest = await actions.consent();
      setStep(d, "idle");
      return guest?.status === "ACTIVE_GUEST"
        ? menu(guest)
        : say("Регистрация пока недоступна.");
    }
    setStep(d, "consent");
    return say(
      "Привет! 👋 Ты хочешь стать партнёром проекта «ии-Тоня». Для участия мы сохраним твой Telegram ID и уникальный промокод для учёта начислений. Политика конфиденциальности: https://ii-tonya.ru/privacy. Даёшь согласие на обработку данных для расчёта вознаграждений и связи по проекту?",
      [
        [btn("Даю согласие и продолжаю", "agree")],
        [btn("Отказываюсь", "decline")],
      ],
    );
  }
  if (action === "decline" && d.step === "consent") {
    setStep(d, "idle");
    return say(
      "Без согласия зарегистрировать партнёра не получится. Если передумаешь, напиши «партнёр ЛМ» снова. 💜",
    );
  }
  if (d.step === "consent")
    return say(
      "Выберите, даёте ли вы согласие на обработку данных для партнёрской программы.",
      [
        [btn("Даю согласие и продолжаю", "agree")],
        [btn("Отказываюсь", "decline")],
      ],
    );
  if (!p) return cb ? say("Для входа напишите «партнёр ЛМ».") : null;
  if (p.status === "CLOSED" || p.status === "TERMINATED_PENDING_PAYMENT") {
    return say(
      "Партнёрский кабинет закрыт. Повторный вход возможен после завершения выплаты и срока ожидания.",
    );
  }
  if (action === "menu") {
    setStep(d, "idle");
    return menu(p);
  }
  if (action === "stats" || text === "/stats") return stats(p);
  const partnerLink = partnerBotLink(p.promo_code);
  if (action === "materials")
    return say(
      `Выбери текст для публикации. В каждом уже есть твоя личная ссылка. Когда коллега откроет бота, ему нужно нажать «Старт». Если он пришёл без ссылки, пусть до регистрации отправит боту твой код: ${p.promo_code}.\n\nКанал проекта: https://t.me/ii_tonya_experts_promo`,
      [
        [btn("Пост для соцсетей", "post")],
        [btn("Сообщение для чата", "chat")],
        [
          {
            text: "Скопировать личную ссылку",
            copy_text: { text: partnerLink },
          },
        ],
        back,
      ],
    );
  if (action === "post" || action === "chat") {
    const invitation =
      (action === "post"
        ? "Ведёте консультации и ищете клиентов? Познакомьтесь с ии-Тоней в канале проекта:"
        : "Коллеги, привет! Если ищете клиентов для консультаций, загляните в канал ии-Тони:") +
      " https://t.me/ii_tonya_experts_promo\nВстать в лист ожидания: " +
      partnerLink;
    return say(invitation, [
      [{ text: "Скопировать текст", copy_text: { text: invitation } }],
      [btn("К материалам", "materials")],
      back,
    ]);
  }
  if (action === "taxhelp") return say(taxHelp, [back]);
  if (
    action === "contract" ||
    text.toLocaleLowerCase("ru") === "оформить снова"
  ) {
    if (
      p.request_id &&
      ["awaiting_scan", "changes_requested"].includes(p.contract_state ?? "")
    ) {
      setStep(d, "scan", { request_id: p.request_id });
      return contractDocument(contractUrl);
    }
    if (p.status === "PENDING_APPROVAL")
      return say("Договор уже передан на проверку.", [back]);
    if (p.status !== "ACTIVE_GUEST")
      return say("Договор уже оформлен.", [back]);
    if (!contractUrl)
      return say(
        "Шаблон договора готовится. Оформление будет доступно после публикации.",
        [back],
      );
    setStep(d, "tax");
    return say("Выберите ваш налоговый статус для заключения договора.", [
      [btn("Я самозанятый (НПД)", "npd")],
      [btn("Я ИП", "ip")],
      [btn("Физлицо / нет статуса", "individual")],
      back,
    ]);
  }
  if (d.step === "tax" && action === "individual") {
    setStep(d, "idle");
    return say(
      "Для договора требуется статус НПД или ИП. Вы можете продолжать работу как гость. " +
        taxHelp,
      [back],
    );
  }
  if (d.step === "tax" && (action === "npd" || action === "ip")) {
    setStep(d, "full_name", {
      tax_status:
        action === "npd" ? "SELF_EMPLOYED_NPD" : "INDIVIDUAL_ENTREPRENEUR_IP",
    });
    return say(questions.full_name, [back]);
  }
  if (d.step === "escalate" && action === "help") {
    const request = await actions.help(d.draft);
    setStep(d, "idle");
    return say(
      request
        ? "Передали запрос менеджеру для помощи с оформлением."
        : "Заявка уже изменилась. Проверьте её статус.",
      [back],
    );
  }
  if (
    (action === "stop" || text === "/stop" || action === "terminate") &&
    p.status === "CONTRACTED" &&
    Number(p.under_review ?? 0) > 0
  ) {
    setStep(d, "idle");
    return say(
      "Менеджер сверяет дату возврата по одному из начислений. После сверки вы сможете закрыть договор.",
      [back],
    );
  }
  if (
    (action === "stop" || text === "/stop" || action === "terminate") &&
    p.status === "CONTRACTED" &&
    Number(p.pending ?? 0) > 0
  ) {
    setStep(d, "idle");
    return say(
      `Пока ожидают выплаты ${roubles(p.pending ?? 0)}. Закрыть договор и получить весь остаток можно, когда с каждой оплаты пройдёт 30 дней. Промокод пока действует.`,
      [back],
    );
  }
  if (action === "stop" || text === "/stop") {
    setStep(d, "stop");
    return say(
      `При расторжении выплачивается весь доступный остаток — ${roubles(p.available)}. Нужны действующий договор и реквизиты. Промокод будет отключён. Вернуться можно через 30 дней. Подтверждаете закрытие?`,
      [
        [btn("Да, закрыть и выплатить остаток", "terminate")],
        [btn("Нет, продолжить работу", "menu")],
      ],
    );
  }
  if (action === "payout" || (action === "terminate" && d.step === "stop")) {
    if (p.status !== "CONTRACTED")
      return say("Для получения выплаты сначала оформите договор.", [
        [btn("Оформить сотрудничество", "contract")],
        back,
      ]);
    if (action === "payout" && Number(p.available) < 10000)
      return say("Обычная выплата доступна при накоплении 10 000 ₽.", [back]);
    if (action === "terminate" && Number(p.available) === 0) {
      const closed = await actions.payout({}, true);
      setStep(d, "idle");
      return say(
        closed
          ? "Заявка на закрытие принята. Доступный остаток — 0 ₽."
          : "Сейчас закрытие недоступно. Проверьте незавершённые заявки.",
        [back],
      );
    }
    const previous = await actions.previousAccount();
    if (previous) {
      const prompt = String(input.updateId);
      setStep(d, "previous_account", {
        terminate: String(action === "terminate"),
        previous: previous.id,
        prompt,
      });
      return say(
        "Использовать счёт •••• " +
          previous.suffix +
          " из последней оплаченной заявки?",
        [
          [btn("Подтверждаю этот счёт", "reuse_" + prompt)],
          [btn("Ввести новые реквизиты", "new_account_" + prompt)],
          ...cardButton(actions.cardFormLink?.(action === "terminate")),
          back,
        ],
      );
    }
    setStep(d, "account", { terminate: String(action === "terminate") });
    return accountPrompt(actions.cardFormLink?.(d.draft.terminate === "true"));
  }
  if (
    d.step === "previous_account" &&
    p.status === "CONTRACTED" &&
    d.draft.prompt
  ) {
    if (action === "new_account_" + d.draft.prompt) {
      setStep(d, "account", { terminate: d.draft.terminate! });
      return accountPrompt(
        actions.cardFormLink?.(d.draft.terminate === "true"),
      );
    }
    if (action === "reuse_" + d.draft.prompt) {
      const id = await actions.reuseAccount(
        d.draft.previous!,
        d.draft.terminate === "true",
      );
      setStep(d, "idle");
      return payoutResult(id);
    }
  }
  if (action)
    return say("Кнопка уже не действует. Откройте актуальное меню.", [back]);
  if (d.step === "account") {
    if (!/^\d{20}$/u.test(text))
      return say("Нужен номер банковского счёта из 20 цифр.", [back]);
    setStep(d, "bank", { ...d.draft, account: text });
    return say("Укажите название банка.", [back]);
  }
  if (d.step === "bank") {
    if (text.length < 2 || text.length > 100 || !/\p{L}/u.test(text))
      return say("Введите название банка.", [back]);
    const id = await actions.payout(
      { account: d.draft.account!, bank: text },
      d.draft.terminate === "true",
    );
    setStep(d, "idle");
    return payoutResult(id);
  }
  if (d.step === "scan") {
    const m = input.media;
    if (
      !m ||
      !(
        m.kind === "photo" ||
        (m.kind === "document" &&
          ["application/pdf", "image/jpeg", "image/png"].includes(
            m.mimeType ?? "",
          ))
      ) ||
      (m.size !== null && (m.size < 1 || m.size > 20971520))
    )
      return say("Пришлите фото или PDF подписанного договора до 20 МБ.", [
        back,
      ]);
    const accepted = await actions.upload(d.draft.request_id!, m);
    setStep(d, "idle");
    return say(
      accepted
        ? "Скан получен и передан менеджеру на проверку. Сообщим о решении здесь."
        : "Заявка уже изменилась. Откройте её заново.",
      [back],
    );
  }
  const field = fields.find((f) => f === d.step);
  if (field) {
    if (input.media || !validLmAnswer(field, text)) {
      if (++d.attempts >= 3) {
        setStep(d, "escalate", d.draft);
        return say(
          "Похоже, возникли сложности. Менеджер поможет вам оформить документы вручную.",
          [[btn("Позвать менеджера", "help")], back],
        );
      }
      return say(
        field === "inn"
          ? "ИНН содержит ошибку. Проверьте цифры и попробуйте снова."
          : questions[field],
        [back],
      );
    }
    d.draft[field] = field === "phone" ? text.replace(/[ ()-]/gu, "") : text;
    const next = fields[fields.indexOf(field) + 1];
    if (next) {
      setStep(d, next, d.draft);
      return say(questions[next], [back]);
    }
    const requestId = await actions.submit(d.draft);
    if (!requestId) {
      setStep(d, "idle");
      return say("Заявка уже изменилась. Проверьте её статус.", [back]);
    }
    setStep(d, "scan", { request_id: requestId });
    return contractDocument(contractUrl);
  }
  if (d.step === "tax")
    return say("Выберите налоговый статус кнопкой.", [
      [btn("Я самозанятый (НПД)", "npd"), btn("Я ИП", "ip")],
      [btn("Физлицо / нет статуса", "individual")],
      back,
    ]);
  if (d.step === "stop")
    return say("Для закрытия кабинета подтвердите решение.", [
      [btn("Подтверждаю закрытие", "terminate")],
      back,
    ]);
  if (d.step === "escalate")
    return say("Нажмите кнопку, чтобы мы передали заявку менеджеру.", [
      [btn("Позвать менеджера", "help")],
      back,
    ]);
  return null;
}
function contractDocument(url?: string): LmResult {
  return url
    ? {
        kind: "document",
        document: url,
        caption:
          "Проект договора ЛМ. Распечатайте и подпишите договор, затем отправьте фото или PDF подписанного экземпляра в этот чат.",
        buttons: [back],
      }
    : say("Шаблон договора временно недоступен. Попробуйте позже.", [back]);
}

function payoutResult(id: string | null) {
  return say(
    id
      ? "Заявка на выплату передана менеджеру. После перевода придёт уведомление."
      : "Сейчас оформить заявку невозможно. Проверьте баланс и текущие заявки.",
    [back],
  );
}

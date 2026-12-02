import { randomBytes } from "node:crypto";
import type { FastifyPluginAsync } from "fastify";
import { createWindowedRateLimiter } from "../rate-limit.js";
import { lmCardUrl, type LmCards } from "../lm-cards.js";

const page = (nonce: string) => `<!doctype html>
<html lang="ru">
  <meta charset="utf-8" /><meta
    name="viewport"
    content="width=device-width, initial-scale=1"
  /><title>Карта для выплаты · ии-Тоня</title>
  <style nonce="${nonce}">
    * {
      box-sizing: border-box;
    }
    body {
      font: 18px/1.5 system-ui;
      color: #25173a;
      background: #faf8fc;
      margin: 0;
    }
    main {
      max-width: 32rem;
      margin: 6vh auto;
      padding: 1.5rem;
    }
    h1 {
      font-size: 1.65rem;
      line-height: 1.2;
    }
    input,
    button {
      font: inherit;
      width: 100%;
      margin: 0.3rem 0 1rem;
      padding: 0.7rem;
      border: 1px solid #84768c;
      border-radius: 0.5rem;
    }
    button {
      background: #45275c;
      color: white;
    }
    button:disabled {
      opacity: 0.55;
    }
    label {
      display: block;
    }
    output {
      overflow-wrap: anywhere;
      font-variant-numeric: tabular-nums;
    }
    p {
      margin: 0.75rem 0;
    }
    [hidden] {
      display: none !important;
    }
  </style>
  <main>
    <h1 id="title">Карта для выплаты</h1>
    <p id="status" role="status">Откройте форму в личном чате с ботом.</p>
    <section id="capture" hidden>
      <p id="saved"></p>
      <button id="reuse" hidden>Подтвердить сохранённую карту</button>
      <form autocomplete="off">
        <label
          >Номер карты<input
            name="pan"
            inputmode="numeric"
            minlength="12"
            maxlength="32"
            required /></label
        ><label
          >Название банка<input name="bank" maxlength="160" required /></label
        ><button id="submit">Создать заявку</button>
      </form>
    </section>
    <button id="show" hidden>Показать номер для перевода</button
    ><output id="result" aria-live="polite"></output>
  </main>
  <script nonce="${nonce}">
    "use strict";
    const el = (id) => document.getElementById(id),
      query = new URLSearchParams(location.search),
      fragment = new URLSearchParams(location.hash.slice(1)),
      proofs = fragment.getAll("tgWebAppData");
    const proof =
        proofs.length === 1 && proofs[0].length <= 6139 ? proofs[0] : "",
      request = query.get("request"),
      final = query.get("final") === "1";
    history.replaceState(null, "", location.pathname);
    let ref = null,
      busy = false;
    async function api(body) {
      const response = await fetch(location.pathname, {
        method: "POST",
        headers: { "content-type": "application/json", "x-lm-launch": proof,"x-lm-ticket":query.get("t") || "" },
        credentials: "omit",
        cache: "no-store",
        body: JSON.stringify(body),
      });
      if (!response.ok) throw Error();
      return response.json();
    }
    function clear() {
      el("result").textContent = "";
      document.forms[0].reset();
    }
    function failure() {
      el("status").textContent =
        "Действие недоступно. Закройте форму и снова откройте её из бота.";
    }
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) clear();
    });
    window.addEventListener("pagehide", clear);
    async function submit(data) {
      if (busy) return;
      busy = true;
      try {
        const result = await api({ ...data, op: "submit", final });
        if (!result.request) throw Error();
        el("capture").hidden = true;
        el("status").textContent =
          "Заявка на выплату создана. Форму можно закрыть.";
      } catch {
        failure();
      } finally {
        clear();
        busy = false;
      }
    }
    document.forms[0].onsubmit = (event) => {
      event.preventDefault();
      const inputs = event.target.elements;
      const data = { pan: inputs.pan.value, bank: inputs.bank.value };
      inputs.pan.value = "";
      void submit(data);
    };
    el("reuse").onclick = () => submit({ ref });
    el("show").onclick = async () => {
      if (busy) return;
      busy = true;
      try {
        const data = await api({ op: "reveal", request });
        if (document.hidden) {
          clear();
          return;
        }
        el("result").textContent = data.bank + " · " + data.pan;
        setTimeout(clear, 30000);
      } catch {
        failure();
      } finally {
        busy = false;
      }
    };
    if (proof && request) {
      el("title").textContent = "Реквизиты одобренной выплаты";
      el("status").textContent = "Номер будет виден 30 секунд.";
      el("show").hidden = false;
    } else if (proof) {
      api({ op: "info",final })
        .then((data) => {
          ref = data.ref;
          el("status").textContent = final
            ? "Окончательный расчёт: создание заявки запустит завершение договора."
            : "Подтвердите реквизиты для заявки.";
          el("capture").hidden = false;
          if (ref) {
            el("saved").textContent =
              "Сохранённая карта: " + data.bank + " ···· " + data.last4;
            el("reuse").hidden = false;
          }
        })
        .catch(failure);
    }
  </script>
</html>`;

export const lmCardRoutes: FastifyPluginAsync<{ cards: LmCards }> = async (
  app,
  { cards },
) => {
  const path = new URL(lmCardUrl).pathname,
    origin = new URL(lmCardUrl).origin;
  const limiter = createWindowedRateLimiter();
  app.addHook("onRequest", async (_req, reply) => {
    reply
      .header("Cache-Control", "no-store, private")
      .header("Referrer-Policy", "no-referrer")
      .header("X-Content-Type-Options", "nosniff");
  });
  app.get(path, async (_req, reply) => {
    const nonce = randomBytes(18).toString("base64");
    return reply
      .header(
        "Content-Security-Policy",
        `default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'self' https://web.telegram.org https://webk.telegram.org https://webz.telegram.org`,
      )
      .type("text/html; charset=utf-8")
      .send(page(nonce));
  });
  app.post<{ Body: Record<string, unknown> }>(
    path,
    {
      bodyLimit: 1024,
      errorHandler: (_error, _req, reply) =>
        reply.code(400).send({ error: "unavailable" }),
    },
    async (req, reply) => {
      const raw = req.headers["x-lm-launch"];
      const ticket = req.headers["x-lm-ticket"];
      if (
        req.headers.origin !== origin ||
        typeof ticket !== "string" ||
        ticket.length > 90 ||
        typeof raw !== "string" ||
        raw.length > 6139 ||
        !req.headers["content-type"]?.startsWith("application/json") ||
        !req.body ||
        typeof req.body !== "object" ||
        Array.isArray(req.body)
      )
        return reply.code(403).send({ error: "unavailable" });
      if (!limiter.consume(req.ip, 90, 60_000))
        return reply.code(429).send({ error: "unavailable" });
      try {
        const data = await cards.handleRequest(raw, ticket, req.body);
        if (data) return data;
      } catch {
        /* Provider or database detail must never enter HTTP diagnostics. */
      }
      return reply.code(403).send({ error: "unavailable" });
    },
  );
};

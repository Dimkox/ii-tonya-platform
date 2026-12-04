import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { renderLanding } from "./landing-view.js";
import { readPublicConfig } from "./config.js";

const html = renderLanding(readPublicConfig({}));
const asset = (name: string) =>
  new URL("../public/home-v1/" + name, import.meta.url);

describe("temporary promotional homepage", () => {
  it("renders the approved invitation and brand illustration before JavaScript", () => {
    expect(html.match(/<h1\b/gu)).toHaveLength(1);
    expect(html).toContain("Ваше призвание — практика.");
    expect(html).toContain("Остальное мы возьмём на себя.");
    expect(html).toContain('src="/home-v1/brand-avatar.webp"');
    expect(html).toContain('src="/home-v1/logo.webp"');
    expect(html).not.toContain("portrait.webp");
    for (const file of ["brand-avatar.webp", "logo.webp", "waves.webp"]) {
      expect(readFileSync(asset(file)).subarray(8, 12).toString()).toBe("WEBP");
    }
  });

  it("provides named regions and a target for every local navigation link", () => {
    expect(html).toContain('href="#main-content"');
    for (const [, id] of html.matchAll(
      /(?:aria-labelledby="|href="#)([^"]+)"/gu,
    )) {
      expect(html.split(`id="${id}"`)).toHaveLength(2);
    }
    expect(html).toContain('aria-label="Навигация в подвале"');
    expect(html).toContain('aria-label="Юридическая информация"');
  });

  it("links each audience to its channel or assistant and honours the configured bot", () => {
    expect(html).toContain(
      'id="experts" href="https://t.me/ii_tonya_experts_promo"',
    );
    expect(html).toContain(
      'id="clients" href="https://t.me/ii_tonya_assistant_bot"',
    );
    expect(html).toContain(
      'class="th-button" href="https://t.me/ii_tonya_expert_promo_bot"',
    );
    const custom = renderLanding(
      readPublicConfig({
        VITE_EXPERT_CHAT_URL: "tg://resolve?domain=ii_tonya_bot&start=expert",
      }),
    );
    expect(custom).toContain(
      'class="th-button" href="tg://resolve?domain=ii_tonya_bot&amp;start=expert"',
    );
    for (const route of ["/catalog", "/account", "/privacy", "/oferta"]) {
      expect(html).toContain(`href="${route}"`);
    }
  });

  it("retains operator identification and public support contacts", () => {
    expect(html).toContain("326680000031840");
    expect(html).toContain('href="mailto:ii-tonya@yandex.ru"');
    expect(html).toContain('href="tel:+79204742866"');
  });

  it("uses local assets and mobile stacking without collecting personal data", () => {
    const css = readFileSync(asset("home.css"), "utf8");
    expect(css).toMatch(
      /@media\(max-width:760px\)\{\.th-hero,\.th-pair\{grid-template-columns:1fr/u,
    );
    expect(css).toContain(":focus-visible");
    const global = readFileSync(
      new URL("./styles.css", import.meta.url),
      "utf8",
    );
    expect(global).toContain("prefers-reduced-motion");
    expect(html + css).not.toMatch(
      /<form\b|<input\b|<(?:iframe|script)\b|\bon(?:click|submit|load)=|url\(https?:|mc\.yandex|google-analytics|fonts\.googleapis/iu,
    );
  });
});

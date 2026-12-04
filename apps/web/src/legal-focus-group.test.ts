import { expect, it } from "vitest";
import { renderLegalPage } from "./legal-view.js";

it("links the introductory notice to the focus-group appendix following payment terms", () => {
  const page = renderLegalPage("oferta");
  const article = page.slice(page.indexOf('<article class="legal-document">'));
  const target = article.indexOf('id="focus-group-appendix"');
  expect(article).toContain('<a href="#focus-group-appendix">Для участников закрытой Фокус-группы');
  expect(target).toBeGreaterThan(article.indexOf("РАЗДЕЛ 7."));
  expect(target).toBeLessThan(article.indexOf("РАЗДЕЛ 8."));
  expect(article).toContain("6.2. По истечении указанного срока");
  expect(article).not.toContain("Рекомендации по внедрению");
});

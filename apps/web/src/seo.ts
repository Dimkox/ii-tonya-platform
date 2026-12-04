import { landingContent } from "./content.js";

const canonicalUrl = "https://ii-tonya.ru/";

export function renderStructuredData(): string {
  const { operator } = landingContent;
  const graph = {
    "@context": "https://schema.org",
    "@graph": [
      {
        "@type": "WebSite",
        "@id": `${canonicalUrl}#website`,
        url: canonicalUrl,
        name: landingContent.brand,
        inLanguage: "ru",
      },
      {
        "@type": "Organization",
        "@id": `${canonicalUrl}#organization`,
        name: operator.name,
        url: canonicalUrl,
        email: operator.email,
        telephone: operator.phone,
        address: {
          "@type": "PostalAddress",
          streetAddress: "ул. А. Бебеля, 38",
          addressLocality: "Тамбов",
          postalCode: "392000",
          addressCountry: "RU",
        },
      },
    ],
  };

  return JSON.stringify(graph).replaceAll("<", "\\u003c");
}

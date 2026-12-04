import { createHash } from "node:crypto";
import { sql } from "drizzle-orm";
import { afterAll, beforeAll, expect, it } from "vitest";
import {
  startTestPostgres,
  type TestDatabase,
} from "../../../../packages/db/src/testkit/postgres.js";
import { buildTestApp, type TestApp } from "../app.js";
import { createPublicConsentDocumentReader } from "./public-consent-document.js";

const body =
  "\nПервый абзац: согласие на сообщения.\r\n\n<em>Текст & знаки</em> \"'\nПодробности: https://example.invalid/privacy\n";
const hash = createHash("sha256").update(body, "utf8").digest("hex");
const prefix = "/v1/public/consent/client-messaging";
let db: TestDatabase;
let app: TestApp;

beforeAll(async () => {
  db = await startTestPostgres();
  await db.migrate();
  await db.db
    .execute(sql`insert into consent_document_versions(document_key,version,title,body,text_sha256,status,effective_at,approved_at,approved_by)
    select document_key,version,'Synthetic consent',${body},${hash},status,effective_at,approved_at,'test-author'
    from (values
      ('consent.client_messaging',800,'approved',now()-interval '1 day',now()-interval '2 days'),
      ('consent.client_messaging',801,'approved',now(),now()-interval '1 day'),
      ('consent.client_messaging',802,'inactive',now(),null),
      ('consent.client_messaging',803,'approved',now()+interval '1 day',now()),
      ('consent.client_messaging',804,'retired',now()-interval '1 day',now()-interval '2 days'),
      ('consent.selarti_ai_processing',805,'approved',now(),now())
    ) v(document_key,version,status,effective_at,approved_at)`);
  app = await buildTestApp({
    publicConsentDocument: createPublicConsentDocumentReader(db.db),
  });
}, 120000);
afterAll(async () => {
  await app?.close();
  await db?.stop();
});

it("returns the exact approved UTF-8 bytes for each accessible version without a session", async () => {
  for (const version of [800, 801]) {
    const r = await app.inject({
      method: "GET",
      url: `${prefix}/v${version}/${hash}`,
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(r.headers["x-content-type-options"]).toBe("nosniff");
    expect(r.rawPayload).toEqual(Buffer.from(body, "utf8"));
    expect(createHash("sha256").update(r.rawPayload).digest("hex")).toBe(hash);
  }
});

it("keeps the canonical bytes for plain requests, wildcards, or an HTML refusal", async () => {
  for (const accept of [
    "text/plain",
    "*/*",
    "text/*",
    "text/html;q=0, */*",
    "text/html;q=0.2, text/plain;q=0.8",
  ]) {
    const r = await app.inject({
      method: "GET",
      url: `${prefix}/v800/${hash}`,
      headers: { accept },
    });
    expect(r.statusCode).toBe(200);
    expect(r.headers["content-type"]).toBe("text/plain; charset=utf-8");
    expect(r.headers.vary).toBe("Accept");
    expect(r.rawPayload).toEqual(Buffer.from(body, "utf8"));
  }
});

it("serves a responsive, script-free reading view only for an explicit HTML preference", async () => {
  const accept =
    "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8";
  const r = await app.inject({
    method: "GET",
    url: `${prefix}/v800/${hash}`,
    headers: { accept },
  });
  expect(r.statusCode).toBe(200);
  expect(r.headers["content-type"]).toBe("text/html; charset=utf-8");
  expect(r.headers.vary).toBe("Accept");
  expect(r.headers["cache-control"]).toBe("no-store");
  expect(r.headers["x-content-type-options"]).toBe("nosniff");
  expect(r.headers["content-security-policy"]).toContain("default-src 'none'");
  const css = r.body.match(/<style>([^<]+)<\/style>/u)?.[1];
  expect(css).toBeDefined();
  expect(r.headers["content-security-policy"]).toContain(
    `style-src 'sha256-${createHash("sha256")
      .update(css ?? "")
      .digest("base64")}'`,
  );
  expect(r.body).toContain(
    'name="viewport" content="width=device-width, initial-scale=1"',
  );
  expect(r.body).not.toContain("<em>");
  // An HTML parser normalizes literal CRLF. A character reference preserves the original CR.
  expect(r.body).toContain(
    "<main>\nПервый абзац: согласие на сообщения.&#13;\n\n&lt;em&gt;Текст &amp; знаки&lt;/em&gt;",
  );
  expect(r.body).toContain("https://example.invalid/privacy\n</main>");
  expect(r.body).not.toContain("<script");
});

it("does not return drafts, future or retired versions, another purpose, or malformed and mismatched pins", async () => {
  for (const suffix of [
    `v802/${hash}`,
    `v803/${hash}`,
    `v804/${hash}`,
    `v805/${hash}`,
    `v0999/${hash}`,
    `v2147483648/${hash}`,
    `v800/${"0".repeat(64)}`,
    `v800/${hash.toUpperCase()}`,
  ]) {
    for (const accept of ["text/plain", "text/html"]) {
      const r = await app.inject({
        method: "GET",
        url: `${prefix}/${suffix}`,
        headers: { accept },
      });
      expect(r.statusCode).toBe(404);
      expect(r.body).not.toContain(body);
    }
  }
});

import { randomBytes } from "node:crypto";
import { expect, it, vi } from "vitest";
import type { RuntimeConfig } from "@ii-tonya/config";
import type { DrizzleDb } from "@ii-tonya/db";
import { createLmStaffComposition } from "./lm-staff-composition.js";

const env = {
  LM_STAFF_ENABLED: "true",
  LM_STAFF_BOT_TOKEN: `12345:${randomBytes(24).toString("hex")}`,
  LM_STAFF_MANAGER_IDS: "111,222",
  LM_STAFF_CHAT_ID: "-100234",
  LM_STAFF_WEBHOOK_SECRET: randomBytes(24).toString("hex"),
};
const runtime = {
  features: { expertApplicant: true },
  expertApplicant: {
    botId: "98765",
    botToken: `98765:${randomBytes(24).toString("hex")}`,
    webhookSecret: randomBytes(24).toString("hex"),
  },
} as RuntimeConfig;

it("fails closed for missing staff allowlist or shared bot credentials", () => {
  const db = {} as DrizzleDb;
  expect(createLmStaffComposition(db, runtime, {})).toBeUndefined();
  for (const bad of [
    {
      LM_STAFF_WEBHOOK_SECRET: `placeholder_${randomBytes(24).toString("hex")}`,
    },
    { LM_STAFF_MANAGER_IDS: "" },
    { LM_STAFF_MANAGER_IDS: "111," },
    { LM_STAFF_WEBHOOK_SECRET: runtime.expertApplicant!.webhookSecret },
    { LM_STAFF_BOT_TOKEN: runtime.expertApplicant!.botToken! },
    { LM_STAFF_CHAT_ID: "111" },
  ])
    expect(() =>
      createLmStaffComposition(db, runtime, { ...env, ...bad }),
    ).toThrow("lm_staff_configuration_invalid");
});

it("refuses an older scan even after a replacement is pending under the same request", async () => {
  const execute = vi
    .fn()
    .mockResolvedValueOnce({ rows: [{ request_id: "same-request" }] })
    .mockResolvedValueOnce({ rows: [{ id: "replacement-notice" }] });
  const transaction = vi.fn(
    async (run: (tx: { execute: typeof execute }) => Promise<boolean>) =>
      run({ execute }),
  );
  const staff = createLmStaffComposition(
    { transaction } as unknown as DrizzleDb,
    runtime,
    env,
  )!;
  await expect(staff.decide("old-notice", "approve", "", "111")).resolves.toBe(
    false,
  );
  expect(execute).toHaveBeenCalledTimes(2);
  expect(transaction).toHaveBeenCalledTimes(1);
});

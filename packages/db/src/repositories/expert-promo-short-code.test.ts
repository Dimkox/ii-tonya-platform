import { describe, expect, it } from "vitest";
import {
  formatExpertPromoShortCode,
  parseExpertPromoShortCode,
} from "./expert-promo-short-code.js";

describe("expert promo short code", () => {
  it.each([
    [0, "REF_A00000"],
    [99_999, "REF_A99999"],
    [100_000, "REF_B00000"],
    [2_599_999, "REF_Z99999"],
    [2_600_000, "REF_А00000"],
    [3_199_999, "REF_Е99999"],
    [3_200_000, "REF_Ё00000"],
    [3_300_000, "REF_Ж00000"],
    [5_899_999, "REF_Я99999"],
  ] as const)("round-trips allocation %i as %s", (number, code) => {
    expect(formatExpertPromoShortCode(number)).toBe(code);
    expect(parseExpertPromoShortCode(code)).toBe(number);
  });

  it("keeps malformed and historical identifiers out of the short namespace", () => {
    for (const code of [
      "REF_A1234",
      "REF_A123456",
      "REF_A１２３４５",
      "REF_Ї00000",
      "REF_ABCDEF012345",
      "promo_aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
    ])
      expect(parseExpertPromoShortCode(code)).toBeUndefined();
    for (const number of [-1, 0.1, 5_900_000])
      expect(() => formatExpertPromoShortCode(number)).toThrow();
  });
});

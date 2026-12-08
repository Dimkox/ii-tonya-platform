const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const codesPerLetter = 100_000;

export function formatExpertPromoShortCode(number: number): string {
  const letter = letters[Math.floor(number / codesPerLetter)];
  if (!Number.isInteger(number) || letter === undefined)
    throw new RangeError("promo_short_number_out_of_range");
  return `REF_${letter}${String(number % codesPerLetter).padStart(5, "0")}`;
}

export function parseExpertPromoShortCode(code: string): number | undefined {
  const match = /^REF_(.)([0-9]{5})$/u.exec(code);
  if (!match) return undefined;
  const letter = letters.indexOf(match[1]!);
  return letter === -1 ? undefined : letter * codesPerLetter + Number(match[2]);
}

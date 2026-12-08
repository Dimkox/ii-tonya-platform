const letters = "ABCDEFGHIJKLMNOPQRSTUVWXYZАБВГДЕЁЖЗИЙКЛМНОПРСТУФХЦЧШЩЪЫЬЭЮЯ";
const codesPerLetter = 100_000;

export function parseExpertPromoShortCode(code: string): number | undefined {
  const match = /^REF_(.)([0-9]{5})$/u.exec(code);
  if (!match) return undefined;
  const letter = letters.indexOf(match[1]!);
  return letter === -1 ? undefined : letter * codesPerLetter + Number(match[2]);
}

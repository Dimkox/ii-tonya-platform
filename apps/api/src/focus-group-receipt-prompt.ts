export type ReceiptChoice = "full" | "split" | "second";
const labels = {
  full: "полная оплата 48 000 ₽",
  split: "первый взнос 25 000 ₽",
  second: "второй взнос 25 000 ₽",
};
export function receiptPrompt(choice: ReceiptChoice) {
  return `На какую почту прислать кассовый чек (${labels[choice]})? Ответьте на это сообщение своим адресом. После оплаты ЮKassa отправит туда чек за этот платёж.`;
}
export function receiptReply(
  message: Record<string, unknown>,
  botId: string,
  chatId: string,
): ReceiptChoice | undefined {
  const parent = message.reply_to_message as
    | {
        from?: { id?: number; is_bot?: boolean };
        chat?: { id?: number; type?: string };
        text?: string;
        forward_origin?: unknown;
      }
    | undefined;
  if (
    !parent ||
    parent.from?.is_bot !== true ||
    String(parent.from.id) !== botId ||
    parent.chat?.type !== "private" ||
    String(parent.chat.id) !== chatId ||
    parent.forward_origin
  )
    return;
  return (["full", "split", "second"] as const).find(
    (choice) => receiptPrompt(choice) === parent.text,
  );
}

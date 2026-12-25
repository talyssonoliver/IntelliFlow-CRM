/**
 * Phone numbers as WhatsApp providers send them (IFC-320): digits only, or inside a chat id.
 * Typed numbers are read by `normalizeE164`, which lives in shared because PhoneNumber uses it too.
 */
import { isE164 } from '../../shared/e164';

export * from '../../shared/e164';

/**
 * Meta sends the sender as digits with no plus (`wa_id`): always international.
 * Note for IFC-325: for a few countries (Brazil, Mexico, Argentina) the wa_id can differ from
 * the dialled number by a 9 or a 1, so contact matching should try both forms.
 */
export function e164FromWaId(waId: string): string | null {
  if (typeof waId !== 'string') return null;
  const candidate = `+${waId.trim()}`;
  return isE164(candidate) ? candidate : null;
}

const USER_CHAT_SUFFIXES = ['@c.us', '@s.whatsapp.net'];

/**
 * Number behind a WAHA / WhatsApp chat id, for 1:1 chats only. Groups (`@g.us`),
 * broadcast and status ids, and `@lid` ids (no phone number inside) give null.
 */
export function e164FromChatId(chatId: string): string | null {
  const id = chatId.trim().toLowerCase();
  const suffix = USER_CHAT_SUFFIXES.find((s) => id.endsWith(s));
  if (!suffix) return null;
  const local = id.slice(0, -suffix.length);
  // Linked-device ids look like "4477...:12@s.whatsapp.net"; the number is before ":".
  return e164FromWaId(local.split(':')[0] ?? '');
}

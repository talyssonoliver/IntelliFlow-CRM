/**
 * The outbound sender from the environment. RESEND_FROM_EMAIL (or EMAIL_FROM_ADDRESS) may hold
 * a bare address or the common "Name <address>" form; the outbound schema accepts only a bare
 * address, so the second form is split into name and address here. EMAIL_FROM_NAME, when set,
 * names the sender. A value that is neither form is passed on unchanged, so the send reports
 * it as an invalid sender address.
 */

export interface SenderIdentity {
  fromAddress: string;
  fromName?: string;
}

/** The address between the last `<` and a closing `>` at the end, when it looks like one. */
function bracketedAddress(value: string): { name: string; address: string } | null {
  if (!value.endsWith('>')) return null;
  const open = value.lastIndexOf('<');
  if (open < 0) return null;
  const address = value.slice(open + 1, -1);
  const at = address.indexOf('@');
  if (at <= 0 || at === address.length - 1 || /[\s<>]/.test(address)) return null;
  return { name: value.slice(0, open), address };
}

export function parseSenderSetting(value: string): SenderIdentity {
  const trimmed = value.trim();
  const match = bracketedAddress(trimmed);
  if (!match) return { fromAddress: trimmed };
  let name = match.name.trim();
  if (name.length >= 2 && name.startsWith('"') && name.endsWith('"')) {
    name = name.slice(1, -1).trim();
  }
  return name ? { fromAddress: match.address, fromName: name } : { fromAddress: match.address };
}

export function senderIdentityFromEnv(
  env: Record<string, string | undefined>,
  fallbackAddress = 'crm@leangency.com'
): SenderIdentity {
  const setting = env.RESEND_FROM_EMAIL || env.EMAIL_FROM_ADDRESS || fallbackAddress;
  const identity = parseSenderSetting(setting);
  const name = env.EMAIL_FROM_NAME?.trim();
  return name ? { ...identity, fromName: name } : identity;
}

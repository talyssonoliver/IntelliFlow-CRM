import { phoneSchema } from '@intelliflow/validators';

/**
 * The API's own phone rule, run before a form is sent: the message for a phone the API would refuse,
 * undefined for one it accepts and for a blank field.
 */
export function phoneProblem(typed: string): string | undefined {
  const read = phoneSchema.safeParse(typed.trim());
  return read.success ? undefined : read.error.issues[0]?.message;
}

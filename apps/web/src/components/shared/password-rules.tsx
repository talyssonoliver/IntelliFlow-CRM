'use client';

/**
 * The password rules, listed before anything is typed and ticked off while the visitor types.
 * The list is the API's own (PASSWORD_RULES from @intelliflow/validators). The API also has a
 * maximum of PASSWORD_MAX_LENGTH bytes (what the sign-in service accepts; accented letters and
 * emoji count as more than one): it gets a line of its own only while the password is longer,
 * and the form refuses such a password with its own sentence (passwordProblems).
 *
 * The password field points at the list with aria-describedby (pass `id`), so a screen reader
 * reads the rules when the field gets focus. The list is not a live region, so it is not read
 * again at every key.
 */
import { useId } from 'react';
import { cn } from '@intelliflow/ui';
import {
  PASSWORD_MAX_LENGTH,
  PASSWORD_RULES,
  passwordIsTooLong,
  passwordRuleFailures,
} from '@intelliflow/validators';

export interface PasswordRulesProps {
  password: string;
  /** The list's id, for the password field's aria-describedby. */
  id?: string;
  className?: string;
}

function RuleItem({
  met,
  label,
  className,
}: Readonly<{ met: boolean; label: string; className?: string }>) {
  return (
    <li
      data-met={met ? 'true' : 'false'}
      className={cn(
        'flex items-center gap-1.5 text-xs',
        met ? 'text-green-400' : 'text-slate-400',
        className
      )}
    >
      <span className="material-symbols-outlined shrink-0 text-sm" aria-hidden="true">
        {met ? 'check_circle' : 'radio_button_unchecked'}
      </span>
      <span>{label}</span>
      <span className="sr-only">{met ? '(done)' : '(not yet)'}</span>
    </li>
  );
}

export function PasswordRules({ password, id, className }: Readonly<PasswordRulesProps>) {
  const headingId = useId();
  const failing = new Set(passwordRuleFailures(password).map((rule) => rule.id));

  return (
    <div className={cn('mt-2', className)}>
      <p id={headingId} className="text-xs text-slate-400">
        Password must have:
      </p>
      <ul id={id} aria-labelledby={headingId} className="mt-1 grid gap-x-4 gap-y-1 sm:grid-cols-2">
        {PASSWORD_RULES.map((rule) => (
          <RuleItem key={rule.id} met={!failing.has(rule.id)} label={rule.label} />
        ))}
        {passwordIsTooLong(password) && (
          <RuleItem
            met={false}
            className="sm:col-span-2"
            label={`At most ${PASSWORD_MAX_LENGTH} characters (accented letters and emoji count as more)`}
          />
        )}
      </ul>
    </div>
  );
}

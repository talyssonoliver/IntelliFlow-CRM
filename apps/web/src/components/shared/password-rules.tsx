'use client';

/**
 * The password rules, listed before anything is typed and ticked off while the visitor types.
 * The list is the API's own (PASSWORD_RULES from @intelliflow/validators), so a password that
 * meets every item here is one the server accepts.
 */
import { useId } from 'react';
import { cn } from '@intelliflow/ui';
import { PASSWORD_RULES, passwordRuleFailures } from '@intelliflow/validators';

export interface PasswordRulesProps {
  password: string;
  className?: string;
}

export function PasswordRules({ password, className }: Readonly<PasswordRulesProps>) {
  const headingId = useId();
  const failing = new Set(passwordRuleFailures(password).map((rule) => rule.id));

  return (
    <div className={cn('mt-2', className)}>
      <p id={headingId} className="text-xs text-slate-400">
        Password must have:
      </p>
      <ul aria-labelledby={headingId} className="mt-1 grid gap-x-4 gap-y-1 sm:grid-cols-2">
        {PASSWORD_RULES.map((rule) => {
          const met = !failing.has(rule.id);
          return (
            <li
              key={rule.id}
              data-met={met ? 'true' : 'false'}
              className={cn(
                'flex items-center gap-1.5 text-xs',
                met ? 'text-green-400' : 'text-slate-400'
              )}
            >
              <span className="material-symbols-outlined text-sm" aria-hidden="true">
                {met ? 'check_circle' : 'radio_button_unchecked'}
              </span>
              <span>{rule.label}</span>
              <span className="sr-only">{met ? '(done)' : '(not yet)'}</span>
            </li>
          );
        })}
      </ul>
    </div>
  );
}

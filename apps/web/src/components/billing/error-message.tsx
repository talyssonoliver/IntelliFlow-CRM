/** What went wrong, readable in light and dark (#1697). */

import type { ReactNode, Ref } from 'react';
import { cn } from '@intelliflow/ui';

/** For error text. `text-destructive` is made for areas and is too pale, or too dark, to read. */
export const ERROR_TEXT_CLASS = 'text-red-700 dark:text-red-300';

interface ErrorMessageProps {
  children: ReactNode;
  className?: string;
  /** A sign before the text. */
  hasIcon?: boolean;
  ref?: Ref<HTMLDivElement>;
}

/** Why something did not work, in a box, read out at once. */
export function ErrorMessage({ children, className, hasIcon, ref }: Readonly<ErrorMessageProps>) {
  return (
    <div
      ref={ref}
      role="alert"
      className={cn(
        'rounded-lg border border-destructive/20 bg-destructive/10 p-3 text-sm',
        ERROR_TEXT_CLASS,
        hasIcon && 'flex items-center gap-2',
        className
      )}
    >
      {hasIcon && (
        <span className="material-symbols-outlined shrink-0 text-base" aria-hidden="true">
          error
        </span>
      )}
      {children}
    </div>
  );
}

'use client';

/**
 * Who may change, pause, cancel or resume the workspace's plan (#1697): its admins, whoever started
 * the workspace among them. Anyone may buy one while there is none. The API enforces the same.
 */

import { PLAN_MANAGERS_ONLY_MESSAGE } from '@intelliflow/validators';
import { useAuth } from '@/lib/auth/AuthContext';

/** True for the people who may change the plan the workspace has. */
export function useIsPlanManager(): boolean {
  return useAuth().user?.role === 'ADMIN';
}

/** A first payment that was never made is no plan yet, and one that ended is none any more. */
const NOT_IN_USE = new Set(['incomplete', 'incomplete_expired', 'canceled']);

/** Whether the workspace has a plan, so that choosing another one is a change and not a purchase. */
export function isPlanInUse(subscription: { status: string } | null | undefined): boolean {
  return !!subscription && !NOT_IN_USE.has(subscription.status);
}

/** Shown where a plan manager finds the buttons. */
export function PlanManagersNotice() {
  return (
    <p
      role="note"
      className="flex items-start gap-2 rounded-lg border border-slate-200 px-4 py-3 text-sm text-slate-600 dark:border-slate-800 dark:text-slate-400"
    >
      <span className="material-symbols-outlined text-lg" aria-hidden="true">
        admin_panel_settings
      </span>
      <span>{PLAN_MANAGERS_ONLY_MESSAGE}</span>
    </p>
  );
}

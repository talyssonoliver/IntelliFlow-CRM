/**
 * Enquiry triage — IFC-333 (/email/triage).
 *
 * Inbound mail from people who are not yet leads or contacts is read by Aurora's AI. This page lists
 * what it did not turn into a lead (supplier, spam or automated, existing customer) and what it
 * could not decide, so a person can overrule it in one click.
 */
import { Suspense } from 'react';
import { TypeSettingsLoading } from '@/components/settings/TypeSettingsLoading';
import TriageContent from './TriageContent';

export const metadata = {
  title: { absolute: 'Enquiry triage — Aurora' },
  description: 'Inbound mail Aurora did not treat as a new enquiry, and mail that needs a look.',
};

export default function TriagePage() {
  return (
    <Suspense
      fallback={
        <TypeSettingsLoading
          label="Loading enquiry triage"
          heading="Enquiry triage"
          keyPrefix="triage"
        />
      }
    >
      <TriageContent />
    </Suspense>
  );
}

import { TextLink } from '@aptura/ui';
import type { ReactNode } from 'react';

function Notice({ children }: { children: ReactNode }) {
  return (
    <p className="text-sm text-ink-muted">
      {children}{' '}
      <TextLink href="/legal/privacy" target="_blank" rel="noopener">
        Privacy notice
      </TextLink>
    </p>
  );
}

/** Beside the CV upload: who reads the CV, where it goes, and what to leave out. */
export function CvNotice() {
  return (
    <Notice>
      We keep your CV to review your application. An AI model (Anthropic, on servers in the United
      States) reads its text to suggest profile entries, and Aptura staff can read it too. Remove
      your photo, date of birth and any health details before you upload.
    </Notice>
  );
}

/** Beside the profile details form: what is collected and why. */
export function DetailsNotice() {
  return (
    <Notice>
      We collect your legal name, phone number, time zone, hours and rate to contact you, prepare
      your agreements and match you to projects. Aptura staff can see them. You can change them here
      at any time.
    </Notice>
  );
}

import { COMPANY_LINE } from '@aptura/domain';
import { BaseLink } from './link.js';
import { LEGAL_LINKS } from './legal-links.js';

/**
 * The footer for every page in both apps: the legal pages, "Your data" and the company details.
 * The company line is a marked placeholder until the real details are filled in.
 */
export function LegalFooter() {
  return (
    <footer className="border-t border-line px-4 py-6 text-sm text-ink-muted lg:px-10">
      <div className="mx-auto flex w-full max-w-6xl flex-col gap-3">
        <ul aria-label="Legal" className="flex flex-wrap gap-x-5 gap-y-2">
          {LEGAL_LINKS.map(({ label, href }) => (
            <li key={href}>
              <BaseLink href={href} className="rounded-sm underline underline-offset-2">
                {label}
              </BaseLink>
            </li>
          ))}
        </ul>
        <p>{COMPANY_LINE}</p>
      </div>
    </footer>
  );
}

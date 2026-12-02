// @vitest-environment jsdom
import '@testing-library/jest-dom/vitest';
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { CvNotice, DetailsNotice } from './data-notice';

afterEach(cleanup);

it('tells the expert who reads the CV, where it goes and what to leave out', () => {
  render(<CvNotice />);
  const notice = screen.getByText(/An AI model \(Anthropic/);
  expect(notice).toHaveTextContent(/United States/);
  expect(notice).toHaveTextContent(/Remove your photo, date of birth and any health details/);
  expect(screen.getByRole('link', { name: 'Privacy notice' })).toHaveAttribute(
    'href',
    '/legal/privacy',
  );
});

it('says what the details form collects and why', () => {
  render(<DetailsNotice />);
  expect(screen.getByText(/to contact you, prepare your agreements/)).toBeVisible();
  expect(screen.getByRole('link', { name: 'Privacy notice' })).toBeVisible();
});

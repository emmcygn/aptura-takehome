import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Gallery } from '../gallery/gallery.js';

it('shows exact pay text in the gallery header, listings and offers', () => {
  render(<Gallery />);

  const header = screen.getByRole('heading', {
    level: 1,
    name: 'Clinical AI Expert',
  }).parentElement;
  expect(header).toContainElement(
    screen.getByText('US$1,500–US$2,000 per case', { normalizer: (text) => text }),
  );

  const pay = within(screen.getByRole('region', { name: 'Pay' }));
  expect(
    pay
      .getAllByRole('definition')
      .map((definition) => [
        definition.previousElementSibling?.textContent,
        definition.textContent,
      ]),
  ).toEqual([
    ['Hourly rate', '£45 per hour'],
    ['Case rate range', 'KWD\u00a012,500.500–KWD\u00a020,000.000 per case'],
    ['Minimum task rate', 'From £120.50 per task'],
    ['Maximum hourly rate', 'Up to £60.50 per hour'],
    ['No advertised rate', 'Pay will be confirmed in your offer'],
    ['Hourly', '£45 per hour'],
    ['Daily', '£360 per day'],
    ['Task', 'JP¥7,500 per task'],
    ['Case', 'US$1,750 per case'],
    ['Fixed fee', '£5,000 fixed fee'],
  ]);
});

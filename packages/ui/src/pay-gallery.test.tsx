import { formatPay } from '@aptura/domain';
import { render, screen, within } from '@testing-library/react';
import { expect, it } from 'vitest';
import { Gallery } from '../gallery/gallery.js';

it('shows listing pay and offers in the gallery', () => {
  render(<Gallery />);

  const pay = within(screen.getByRole('region', { name: 'Pay' }));
  expect(pay.getAllByRole('definition').map((definition) => definition.textContent)).toEqual([
    expect.stringMatching(/^£[\d,.]+ per hour$/),
    expect.stringMatching(/^KWD.+–KWD.+ per case$/),
    expect.stringMatching(/^From .+ per task$/),
    expect.stringMatching(/^Up to .+ per hour$/),
    formatPay(null),
    expect.stringMatching(/^£[\d,.]+ per hour$/),
    expect.stringMatching(/^£[\d,.]+ per day$/),
    expect.stringMatching(/^JP¥[\d,.]+ per task$/),
    expect.stringMatching(/^US\$[\d,.]+ per case$/),
    expect.stringMatching(/^£[\d,.]+ fixed fee$/),
  ]);
});

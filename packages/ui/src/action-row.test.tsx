import { render, screen } from '@testing-library/react';
import { expect, it } from 'vitest';
import { ActionRow } from './action-row.js';
import { Button } from './button.js';

it('lays buttons out in one wrapping row that stacks full width only on narrow screens', () => {
  render(
    <ActionRow data-testid="row" className="mt-4">
      <Button variant="primary">Save</Button>
      <Button>Cancel</Button>
    </ActionRow>,
  );
  const row = screen.getByTestId('row');
  expect(row.className.split(' ')).toEqual(
    expect.arrayContaining([
      'flex',
      'flex-wrap',
      'gap-2',
      'max-[30rem]:flex-col',
      'max-[30rem]:items-stretch',
      'mt-4',
    ]),
  );
  // Never a column on wider screens.
  expect(row.className.split(' ')).not.toContain('flex-col');
  expect(screen.getAllByRole('button').map((button) => button.textContent)).toEqual([
    'Save',
    'Cancel',
  ]);
});

it('can sit at the end, as dialog footers do', () => {
  render(
    <ActionRow data-testid="row" align="end">
      <Button>Back</Button>
    </ActionRow>,
  );
  expect(screen.getByTestId('row')).toHaveClass('justify-end');
});

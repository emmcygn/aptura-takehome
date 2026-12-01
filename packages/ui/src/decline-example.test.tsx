import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { it, expect } from 'vitest';
import { Gallery } from '../gallery/gallery.js';

it('shows the decline reason to the expert and the private note only to ops', async () => {
  render(<Gallery />);
  await userEvent.click(screen.getByRole('button', { name: 'Actions for Amara Okafor' }));
  await userEvent.click(screen.getByRole('menuitem', { name: 'Decline' }));
  const dialog = await screen.findByRole('dialog', { name: /^Decline / });
  const decline = within(dialog).getByRole('button', { name: 'Decline' });
  await userEvent.click(decline);
  expect(within(dialog).getByText('Enter a reason to share with the expert.')).toBeVisible();
  await userEvent.type(within(dialog).getByLabelText(/^Reason/), '  The role is filled.  ');
  await userEvent.type(
    within(dialog).getByLabelText(/^Private note/),
    '  Consider for the next project.  ',
  );
  await userEvent.click(decline);

  const expert = await screen.findByRole('region', { name: 'Expert view' });
  expect(within(expert).getByText('The role is filled.')).toBeVisible();
  expect(document.body).not.toHaveTextContent('Consider for the next project.');
  expect(document.body.innerHTML).not.toContain('Consider for the next project.');
  expect(screen.queryByRole('region', { name: 'Ops view' })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Show ops view' }));
  const ops = screen.getByRole('region', { name: 'Ops view' });
  expect(within(ops).getByText('Consider for the next project.')).toBeVisible();
  expect(screen.queryByRole('region', { name: 'Expert view' })).not.toBeInTheDocument();

  await userEvent.click(screen.getByRole('button', { name: 'Show expert view' }));
  expect(screen.getByRole('region', { name: 'Expert view' })).toBeVisible();
  expect(document.body.innerHTML).not.toContain('Consider for the next project.');
});

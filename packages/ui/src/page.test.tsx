import { render, screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { describe, expect, it, vi } from 'vitest';
import { Badge } from './badge.js';
import { Button } from './button.js';
import { Card } from './card.js';
import { CardSkeleton, EmptyState, ErrorState, Loading, TextSkeleton } from './feedback.js';
import { PageHeader } from './page-header.js';
import { StepProgress, type ProgressStep } from './step-progress.js';
import { expectAccessible } from './test/axe.js';
import { Timeline } from './timeline.js';

describe('PageHeader', () => {
  it('shows the page heading, a back link, status and actions', async () => {
    render(
      <PageHeader
        title="Clinical AI Expert"
        description="UK, remote"
        back={{ label: 'All jobs', href: '/jobs' }}
        meta={<Badge tone="success">Open</Badge>}
        actions={<Button>Edit</Button>}
      />,
    );
    expect(screen.getByRole('heading', { level: 1 })).toHaveTextContent('Clinical AI Expert');
    expect(screen.getByRole('link', { name: 'All jobs' })).toHaveAttribute('href', '/jobs');
    expect(screen.getByText('Open')).toBeVisible();
    expect(screen.getByRole('button', { name: 'Edit' })).toBeVisible();
    await expectAccessible();
  });
});

describe('Card', () => {
  it('names itself after its title', async () => {
    render(
      <Card title="Pay" actions={<Button>Edit</Button>}>
        £45 per hour
      </Card>,
    );
    const card = screen.getByRole('region', { name: 'Pay' });
    expect(within(card).getByRole('heading', { level: 2 })).toHaveTextContent('Pay');
    expect(card).toHaveTextContent('£45 per hour');
    await expectAccessible();
  });

  it('is a plain box without a title', () => {
    render(<Card>Content</Card>);
    expect(screen.queryByRole('region')).not.toBeInTheDocument();
  });
});

describe('EmptyState, ErrorState and loading', () => {
  it('explains an empty page and offers a next step', async () => {
    render(
      <EmptyState
        title="No applications yet"
        description="Roles you apply for appear here."
        action={<Button>Browse opportunities</Button>}
      />,
    );
    expect(screen.getByRole('heading', { name: 'No applications yet' })).toBeVisible();
    expect(screen.getByRole('button', { name: 'Browse opportunities' })).toBeVisible();
    await expectAccessible();
  });

  it('announces an error and retries once at a time', async () => {
    const onRetry = vi.fn(() => new Promise<void>(() => {}));
    render(<ErrorState message="We could not load your applications." onRetry={onRetry} />);
    expect(screen.getByRole('alert')).toHaveTextContent('We could not load your applications.');
    const retry = screen.getByRole('button', { name: 'Try again' });
    await userEvent.click(retry);
    await userEvent.click(retry);
    expect(onRetry).toHaveBeenCalledTimes(1);
    await expectAccessible();
  });

  it('has no retry button when retrying is not possible', () => {
    render(<ErrorState message="You do not have access." />);
    expect(screen.queryByRole('button')).not.toBeInTheDocument();
  });

  it('gives loading placeholders one message, and hides the shapes from screen readers', async () => {
    const { container } = render(
      <Loading label="Loading jobs">
        <TextSkeleton lines={3} />
        <CardSkeleton />
      </Loading>,
    );
    expect(screen.getByRole('status')).toHaveTextContent(/^Loading jobs$/);
    // The pale shapes are too faint to be the only sign of loading, so the text must be visible.
    expect(screen.getByText('Loading jobs')).not.toHaveClass('sr-only');
    expect(container.querySelector('[aria-hidden="true"]')).not.toBeNull();
    await expectAccessible();
  });
});

describe('Timeline', () => {
  const now = '2026-12-01T12:00:00Z';

  it('says who did what and when, in order, with optional details', async () => {
    render(
      <Timeline
        label="Application history"
        now={now}
        timeZone="Europe/London"
        entries={[
          {
            id: '2',
            actor: 'Priya Shah',
            action: 'declined the application',
            at: '2026-12-01T11:00:00Z',
            details: 'Reason: no GMC licence',
          },
          { id: '1', actor: null, action: 'moved to In assessment', at: '2026-11-30T09:30:00Z' },
        ]}
      />,
    );
    const items = within(screen.getByRole('list', { name: 'Application history' })).getAllByRole(
      'listitem',
    );
    expect(items[0]).toHaveTextContent('Priya Shah declined the application');
    expect(items[0]).toHaveTextContent('Reason: no GMC licence');
    expect(items[0]).toHaveTextContent('1 hour ago');
    expect(items[0]).toHaveTextContent('1 Dec 2026, 11:00 GMT');
    expect(items[1]).toHaveTextContent('System moved to In assessment');
    expect(items[0]?.querySelector('time')).toHaveAttribute('datetime', '2026-12-01T11:00:00.000Z');
    await expectAccessible();
  });

  it('shows the date only once for older entries', () => {
    render(
      <Timeline
        label="History"
        now={now}
        timeZone="Europe/London"
        entries={[{ id: '1', actor: 'Ada', action: 'applied', at: '2026-10-12T15:00:00Z' }]}
      />,
    );
    expect(screen.getByRole('time')).toHaveTextContent(/^12 Oct 2026, 16:00 BST$/);
  });
});

describe('StepProgress', () => {
  const states: [ProgressStep['state'], string][] = [
    ['passed', 'Passed'],
    ['waived', 'Waived'],
    ['failed', 'Not passed'],
    ['in_progress', 'In progress'],
    ['available', 'Ready to start'],
    ['locked', 'Locked'],
  ];

  it.each(states)('shows %s as the words "%s", with an icon', (state, label) => {
    const { container } = render(
      <StepProgress label="Steps" steps={[{ id: 'a', title: 'Case study', state }]} />,
    );
    expect(screen.getByText(label)).toBeVisible();
    expect(container.querySelector('svg')).toHaveAttribute('aria-hidden', 'true');
  });

  it('uses a different icon for every state', () => {
    const icons = states.map(([state]) => {
      const { container } = render(
        <StepProgress label="Steps" steps={[{ id: 'a', title: 'Case study', state }]} />,
      );
      return container.querySelector('li svg')?.innerHTML;
    });
    expect(new Set(icons).size).toBe(states.length);
  });

  it('marks the current step, carried-over results and how many are done', async () => {
    render(
      <StepProgress
        label="Your application"
        steps={[
          {
            id: '1',
            title: 'Case study',
            state: 'passed',
            carriedOver: true,
            description: 'Valid until 1 Jun 2027',
          },
          { id: '2', title: 'Interview', state: 'waived' },
          {
            id: '3',
            title: 'Identity check',
            state: 'available',
            timeEstimate: 'About 5 min',
            action: <Button>Start</Button>,
          },
          { id: '4', title: 'Contract', state: 'locked', stateLabel: 'Opens after identity check' },
        ]}
      />,
    );
    expect(screen.getByText('2 of 4 steps done')).toBeVisible();
    const items = screen.getAllByRole('listitem');
    expect(items[0]).toHaveTextContent('Carried over');
    expect(items[0]).toHaveTextContent('Valid until 1 Jun 2027');
    expect(items.map((item) => item.getAttribute('aria-current'))).toEqual([
      null,
      null,
      'step',
      null,
    ]);
    expect(items[2]).toHaveTextContent('About 5 min');
    expect(within(items[2]!).getByRole('button', { name: 'Start' })).toBeVisible();
    expect(items[3]).toHaveTextContent('Opens after identity check');
    await expectAccessible();
  });

  it('has no current step when everything is done', () => {
    const { container } = render(
      <StepProgress label="Steps" steps={[{ id: 'a', title: 'CV', state: 'passed' }]} />,
    );
    expect(container.querySelector('[aria-current]')).toBeNull();
  });
});

import { describe, expect, it } from 'vitest';
import { classifyPipeline, type PipelineFacts } from './pipeline.js';

const ready: PipelineFacts = {
  rankedMatch: false,
  invitationStatus: 'accepted',
  invitationExpired: false,
  applicationStatus: 'ready',
  testRequired: true,
  testPassed: true,
  testFailed: false,
  identityCurrent: true,
  payoutReady: true,
  projectTermsAccepted: true,
  msaSigned: true,
  activelyAssigned: false,
};

describe('project pipeline classification', () => {
  it.each([
    [
      'matched',
      {
        rankedMatch: true,
        invitationStatus: null,
        applicationStatus: null,
      },
    ],
    ['invited', { invitationStatus: 'pending' }],
    ['test', { testPassed: false, applicationStatus: 'in_assessment' }],
    ['identity', { identityCurrent: false }],
    ['bank', { payoutReady: false }],
    ['terms', { projectTermsAccepted: false }],
    ['terms', { msaSigned: false }],
    ['ready', {}],
    ['staffed', { activelyAssigned: true }],
    ['out', { invitationStatus: 'declined', applicationStatus: null }],
    ['out', { testPassed: false, testFailed: true }],
  ] as const)('places the expert in %s', (column, changed) => {
    expect(classifyPipeline({ ...ready, ...changed })).toBe(column);
  });

  it('treats an expired pending invitation as Out', () => {
    expect(
      classifyPipeline({
        ...ready,
        invitationStatus: 'pending',
        invitationExpired: true,
        applicationStatus: null,
      }),
    ).toBe('out');
  });

  it('keeps a passed test out of Out even when an older attempt failed', () => {
    expect(classifyPipeline({ ...ready, testPassed: true, testFailed: true })).toBe('ready');
  });
});

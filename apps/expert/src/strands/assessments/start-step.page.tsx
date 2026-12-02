import type { PageProps } from '../../pages';
import { isUuid } from './format';
import { LostAnswersNotice, Unavailable } from './parts';
import { StartPanel } from './start-panel';

export default function StartStep({ params }: PageProps) {
  const id = params['applicationStepId'];
  // The same step written in capital or small letters is one step, one page, one gate.
  return (
    <>
      <LostAnswersNotice />
      {isUuid(id) ? (
        <StartPanel
          key={id.toLowerCase()}
          target={{ kind: 'application_step', applicationStepId: id.toLowerCase() }}
        />
      ) : (
        <Unavailable />
      )}
    </>
  );
}

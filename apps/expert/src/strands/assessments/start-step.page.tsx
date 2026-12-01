import type { PageProps } from '../../pages';
import { PracticeStart, validPracticeId } from './start-step.practice';

export default function StartStep({ params }: PageProps) {
  const id = params['applicationStepId'];
  return validPracticeId(id) ? (
    <PracticeStart key={id} target={{ kind: 'application_step', applicationStepId: id }} />
  ) : (
    <p>This assessment is unavailable. Open the practice quiz from your application.</p>
  );
}

import { TextLink } from '@aptura/ui';
import type { PageProps } from '../../pages';
import { isUuid } from './talent-support';

/** A link to an expert's profile, shown only when Pipeline's page says which expert it is about. */
export default function ExpertProfileLink({ params }: PageProps) {
  const { expertId } = params;
  if (!isUuid(expertId)) return null;
  return (
    <p>
      <TextLink href={`/profiles/experts/${expertId}`}>
        See this expert's skills and fields
      </TextLink>
    </p>
  );
}

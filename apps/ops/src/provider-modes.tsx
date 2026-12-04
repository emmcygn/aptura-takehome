import { PracticeNotice, type ProviderMode } from '@aptura/ui';
import { useEffect, useState, type ReactNode } from 'react';
import { usePrivateApi } from './router';

export type ProviderKind =
  'cv' | 'quality' | 'email' | 'payouts' | 'identity' | 'esign' | 'sourcing' | 'sequences';
type Modes = Record<ProviderKind, ProviderMode>;

/**
 * The mode of one provider (`system.providerModes`), for its `PracticeNotice`. Undefined
 * while loading or if the read fails, and the notice shows then, which is the safe side.
 */
export function useProviderModes(): Modes | undefined {
  const scope = usePrivateApi();
  const [modes, setModes] = useState<Modes | undefined>(undefined);
  useEffect(() => {
    let live = true;
    // Public and cheap; a failed read leaves the notice showing.
    Promise.resolve()
      .then(() => scope.rpc.system.providerModes.query())
      .then(
        (value) => live && setModes(value),
        () => undefined,
      );
    return () => {
      live = false;
    };
  }, [scope]);
  return modes;
}

export function useProviderMode(kind: ProviderKind): ProviderMode | undefined {
  return useProviderModes()?.[kind];
}

/** A `PracticeNotice` that shows only while `kind` is a stand-in or a sandbox. */
export function ProviderNotice({
  kind,
  lead,
  children,
  className,
}: {
  kind: ProviderKind;
  lead: string;
  children?: ReactNode;
  className?: string;
}) {
  const mode = useProviderMode(kind);
  return (
    <PracticeNotice lead={lead} mode={mode} {...(className === undefined ? {} : { className })}>
      {children}
    </PracticeNotice>
  );
}

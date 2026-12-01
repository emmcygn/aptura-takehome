import { createContext, useContext, type ComponentProps, type ComponentType } from 'react';
import { cn } from './cn.js';

/** The props our components pass to a link. The app's link component must forward all of them. */
export type LinkProps = ComponentProps<'a'> & { href: string };
export type LinkComponent = ComponentType<LinkProps>;

function PlainLink(props: LinkProps) {
  return <a {...props} />;
}

export const LinkContext = createContext<LinkComponent>(PlainLink);

/** The unstyled link: the app's router link if one was given to `UiProvider`, otherwise `<a>`. */
export function BaseLink(props: LinkProps) {
  const Component = useContext(LinkContext);
  return <Component {...props} />;
}

/** A link inside text. Underlined, so colour is not the only cue. */
export function TextLink({ className, ...props }: LinkProps) {
  return (
    <BaseLink
      className={cn(
        'rounded-sm text-info underline underline-offset-2 hover:decoration-2',
        className,
      )}
      {...props}
    />
  );
}

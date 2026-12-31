/** The two buttons of saved queries on a query page. On a phone their words are short. */
import type { JSX, Ref } from 'react';
import { usePhone } from '../../../explore/query/useNarrow';
import { tsq } from '../../../i18n/messages.savedQueries';
import { Button } from '../../../kit/Button';

interface Props {
  readonly buttonRef: Ref<HTMLButtonElement>;
  readonly onPress: () => void;
  /** Loads the dialog when a press is likely. */
  readonly onNear: () => void;
}

export function SavedButton({ buttonRef, onPress, onNear }: Props): JSX.Element {
  const phone = usePhone();
  return (
    <Button
      ref={buttonRef}
      aria-label={tsq('list')}
      onHoverStart={onNear}
      onFocus={onNear}
      onPress={onPress}
    >
      {tsq(phone ? 'list.short' : 'list')}
    </Button>
  );
}

export function SaveQueryButton({
  buttonRef,
  onPress,
  onNear,
  isDisabled,
}: Props & { readonly isDisabled: boolean }): JSX.Element {
  const phone = usePhone();
  return (
    <Button
      ref={buttonRef}
      aria-label={tsq('save')}
      isDisabled={isDisabled}
      onHoverStart={onNear}
      onFocus={onNear}
      onPress={onPress}
    >
      {tsq(phone ? 'save.short' : 'save')}
    </Button>
  );
}

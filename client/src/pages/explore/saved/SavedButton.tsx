/** The two buttons of saved queries on a query page. Their words are short, as on every query page. */
import type { JSX, Ref } from 'react';
import { tsq } from '../../../i18n/messages.savedQueries';
import { Button } from '../../../kit/Button';
import { Icon } from '../../../kit/Icon';

interface Props {
  readonly buttonRef: Ref<HTMLButtonElement>;
  readonly onPress: () => void;
  /** Loads the dialog when a press is likely. */
  readonly onNear: () => void;
}

export function SavedButton({ buttonRef, onPress, onNear }: Props): JSX.Element {
  return (
    <Button
      variant="ghost"
      ref={buttonRef}
      aria-label={tsq('list')}
      onHoverStart={onNear}
      onFocus={onNear}
      onPress={onPress}
    >
      <Icon name="list" />
      {tsq('list.short')}
    </Button>
  );
}

export function SaveQueryButton({
  buttonRef,
  onPress,
  onNear,
  isDisabled,
}: Props & { readonly isDisabled: boolean }): JSX.Element {
  return (
    <Button
      variant="ghost"
      ref={buttonRef}
      aria-label={tsq('save')}
      isDisabled={isDisabled}
      onHoverStart={onNear}
      onFocus={onNear}
      onPress={onPress}
    >
      <Icon name="pin" />
      {tsq('save.short')}
    </Button>
  );
}

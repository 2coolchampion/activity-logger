import type { RefObject } from 'react';

type Props = {
  isActive: boolean;
  paneCount: number;
  slotIndex: number;
  cardRef: RefObject<HTMLElement | null>;
};

export function ActivePanelIndicator(_props: Props) {
  return null;
}

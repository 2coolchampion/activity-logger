import type { RefObject } from 'react';

export type PanelProps = {
  replacing: boolean;
  geometry: () => { bounds: DOMRect; hovered: boolean; radius: number; innerRadius: number } | undefined;
  isActive: boolean;
  paneCount: number;
  slotIndex: number;
  cardRef: RefObject<HTMLElement | null>;
};

export function ActivePanelIndicator(_props: PanelProps) {
  return null;
}

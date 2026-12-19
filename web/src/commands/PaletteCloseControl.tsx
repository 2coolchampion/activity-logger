import { CardClose } from '../canvas/CardClose';

export function PaletteCloseControl({ back, close }: { back: boolean; close: () => void }) {
  return <CardClose panel title="palette" label={back ? 'Back to Actions' : 'Close palette'} close={close} />;
}

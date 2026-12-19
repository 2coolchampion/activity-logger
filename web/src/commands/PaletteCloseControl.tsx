export function PaletteCloseControl({ back, close }: { back: boolean; close: () => void }) {
  return <button onClick={close} aria-label={back ? 'Back to Actions' : 'Close palette'}>
    <kbd>Esc</kbd>
  </button>;
}

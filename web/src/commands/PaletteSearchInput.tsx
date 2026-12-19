import { useState, type ComponentPropsWithRef, type ReactNode } from 'react';

type Props = ComponentPropsWithRef<'input'> & { icon: ReactNode; closeControl: ReactNode };

export function PaletteSearchInput({ icon, closeControl, ...input }: Props) {
  const [selection, setSelection] = useState({ start: 0, end: 0, caret: 0, focused: false });
  function track(field: HTMLInputElement) {
    const start = field.selectionStart ?? 0;
    const end = field.selectionEnd ?? start;
    setSelection({
      start,
      end,
      caret: field.selectionDirection === 'backward' ? start : end,
      focused: field === document.activeElement,
    });
  }
  return (
    <div
      className="palette-search"
      data-focused={selection.focused}
      data-caret={selection.caret}
      data-start={selection.start}
      data-end={selection.end}
    >
      {icon}
      <input
        {...input}
        onSelect={(event) => track(event.currentTarget)}
        onFocus={(event) => track(event.currentTarget)}
        onBlur={(event) => track(event.currentTarget)}
      />
      {closeControl}
    </div>
  );
}

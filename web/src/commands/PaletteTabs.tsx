import { useLayoutEffect, useRef, type Ref } from 'react';

type Props<T extends string> = {
  label: string;
  options: readonly T[];
  selected: T;
  onChange?: (value: T) => void;
  buttonRef?: (value: T) => Ref<HTMLButtonElement> | undefined;
};

export function PaletteTabs<T extends string>({ label, options, selected, onChange, buttonRef }: Props<T>) {
  const group = useRef<HTMLDivElement>(null);
  const indicator = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const bar = group.current!;
    const pill = indicator.current!;
    const active = bar.querySelector<HTMLButtonElement>('[aria-pressed=true]')!;
    function measure() {
      const rect = active.getBoundingClientRect();
      if (!rect.width) return; // The dialog may still be closed.
      const left = rect.left - bar.getBoundingClientRect().left + bar.scrollLeft;
      pill.style.width = rect.width + 'px';
      pill.style.transform = `translateX(${left}px)`;
      if (left < bar.scrollLeft) bar.scrollLeft = left;
      else if (left + rect.width > bar.scrollLeft + bar.clientWidth)
        bar.scrollLeft = left + rect.width - bar.clientWidth;
    }
    measure();
    // Earlier labels can change width as the font loads.
    const observer = new ResizeObserver(measure);
    observer.observe(bar);
    bar.querySelectorAll('button').forEach(button => observer.observe(button));
    return () => observer.disconnect();
  }, [selected, label]);

  return <div className="palette-tabs" role="group" aria-label={label} ref={group}>
    <span className="palette-indicator" aria-hidden="true" ref={indicator} />
    {options.map(name => <button type="button" key={name} ref={buttonRef?.(name)}
      aria-pressed={selected === name} onClick={() => onChange?.(name)}>{name}</button>)}
  </div>;
}

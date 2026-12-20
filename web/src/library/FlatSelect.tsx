import { useId, useLayoutEffect, useRef, useState } from 'react';

type Option = { value: string; label: string };

export function FlatSelect({
  label,
  options,
  value,
  change,
}: {
  label: string;
  options: Option[];
  value: string;
  change: (value: string) => void;
}) {
  const id = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const menu = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState<number>();
  const selected = options.findIndex((item) => item.value === value);
  const open = active !== undefined;
  useLayoutEffect(() => {
    if (!open) return;
    const list = menu.current!;
    const button = trigger.current!;
    function position() {
      const rect = button.getBoundingClientRect();
      const below = window.innerHeight - rect.bottom;
      const above = below < 220 && rect.top > below;
      Object.assign(list.style, {
        left: rect.left + 'px',
        width: rect.width + 'px',
        maxHeight: Math.min(260, (above ? rect.top : below) - 12) + 'px',
        top: above ? 'auto' : rect.bottom + 4 + 'px',
        bottom: above ? window.innerHeight - rect.top + 4 + 'px' : 'auto',
      });
    }
    list.showPopover();
    position();
    const controller = new AbortController();
    const config = { capture: true, signal: controller.signal };
    window.addEventListener('resize', position, config);
    window.addEventListener('scroll', position, config);
    document.addEventListener(
      'pointerdown',
      (e) => {
        if (!button.contains(e.target as Node) && !list.contains(e.target as Node)) setActive(undefined);
      },
      config,
    );
    return () => {
      controller.abort();
      list.hidePopover();
    };
  }, [open]);
  useLayoutEffect(() => {
    if (open) menu.current?.children[active]?.scrollIntoView({ block: 'nearest' });
  }, [active]);
  function pick(index: number) {
    setActive(undefined);
    if (options[index]) change(options[index].value);
  }
  return (
    <div className="flat-select">
      <span>{label}</span>
      <button
        type="button"
        role="combobox"
        ref={trigger}
        aria-label={label}
        aria-expanded={open}
        aria-controls={id}
        aria-activedescendant={open ? id + active : undefined}
        onClick={() => setActive(open ? undefined : Math.max(0, selected))}
        onBlur={() => setActive(undefined)}
        onKeyDown={(event) => {
          const key = event.key;
          if (key === 'Escape' && open) setActive(undefined);
          else if (key === 'Enter' || key === ' ') {
            if (open) pick(active);
            else setActive(Math.max(0, selected));
          } else if (key === 'Home') setActive(0);
          else if (key === 'End') setActive(options.length - 1);
          else if (key === 'ArrowDown' || key === 'ArrowUp') {
            const delta = key === 'ArrowDown' ? 1 : -1;
            setActive(((active ?? selected) + delta + options.length) % options.length);
          } else return;
          event.preventDefault();
          event.stopPropagation();
        }}
      >
        {options[selected]?.label} <span aria-hidden="true">⌄</span>
      </button>
      <div
        ref={menu}
        id={id}
        role="listbox"
        aria-label={label}
        popover="manual"
        className="flat-menu"
        onMouseDown={(event) => event.preventDefault()}
      >
        {options.map((option, i) => (
          <div
            key={option.value}
            role="option"
            id={id + i}
            aria-selected={selected === i}
            data-highlight={i === active}
            onClick={() => pick(i)}
          >
            {option.label}
          </div>
        ))}
      </div>
    </div>
  );
}

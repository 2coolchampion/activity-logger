import { useLayoutEffect, useRef, type ComponentPropsWithRef } from 'react';

// Measure a non-interactive copy so resizing never collapses the live selection.
export function PageText({ value, ...props }: ComponentPropsWithRef<'textarea'> & { value: string }) {
  const wrapper = useRef<HTMLSpanElement>(null);
  useLayoutEffect(() => {
    const root = wrapper.current!;
    const mirror = root.querySelector('span')!;
    const measure = () => root.style.setProperty('--page-height', mirror.offsetHeight + 'px');
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(mirror);
    return () => observer.disconnect();
  }, []);
  return (
    <span ref={wrapper} className="page-text">
      <span aria-hidden="true" data-copy={value} />
      <textarea rows={1} {...props} value={value} />
    </span>
  );
}

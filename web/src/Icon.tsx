const paths = {
  close: 'M6 6l12 12M18 6 6 18',
  back: 'M20 12H4m7-7-7 7 7 7',
  forward: 'M4 12h16m-7-7 7 7-7 7',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0Zm-2 5 6 6',
  help: 'M7 8a5 5 0 1 1 8 4c-2 1.4-3 1.8-3 4m0 4h.01',
  plus: 'M5 12h14M12 5v14',
  minus: 'M5 12h14',
  check: 'M4 12l5 5L20 6',
  grip: 'M9 5h.01M15 5h.01M9 12h.01M15 12h.01M9 19h.01M15 19h.01',
  condition: 'M12 2 22 12 12 22 2 12Z',
};

export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return <svg className="ui-icon" aria-hidden="true" width={size} height={size} viewBox="0 0 24 24"
    fill="none" stroke="currentColor" strokeWidth={name === 'grip' ? 3.5 : 2}
    strokeLinecap="round" strokeLinejoin="round">
    <path d={paths[name]} />
  </svg>;
}

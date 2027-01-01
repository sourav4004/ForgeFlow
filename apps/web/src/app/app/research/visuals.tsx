import { useEffect, useRef, type ReactNode } from 'react';

const paths = {
  add: 'M12 5v14M5 12h14',
  menu: 'M3 6h18M3 12h18M3 18h18',
  layers: 'm12 3 10 5-10 5L2 8zM2 12l10 5 10-5M2 16l10 5 10-5',
  pen: 'm14 5 5 5m-1-8 4 4-12 12-5 1 1-5zM11 4H5a3 3 0 0 0-3 3v12a3 3 0 0 0 3 3h12a3 3 0 0 0 3-3v-6',
  chat: 'M5 18l-2 3V6a3 3 0 0 1 3-3h12a3 3 0 0 1 3 3v9a3 3 0 0 1-3 3z',
  library: 'M4 4v16M8 4v16m4-16h3v16h-3zM18 5l3 15',
  book: 'M12 6Q7 3 2 5v14q5-2 10 1 5-3 10-1V5Q17 3 12 6zM12 6v14',
  console: 'M3 3h7v7H3zM14 3h7v7h-7zM3 14h7v7H3zM14 14h7v7h-7z',
  signout: 'M9 4H4v16h5m0-8h13m-5-5 5 5-5 5',
  select: 'm8 9 4-4 4 4m-8 6 4 4 4-4',
  upload: 'M12 16V3M6 9l6-6 6 6M3 15v4q0 2 2 2h14q2 0 2-2v-4',
  file: 'M14 2H5v20h14V7zM14 2v5h5m-11 5h8m-8 4h6',
  papers: 'M14 2H7v16h13V8zM14 2v6h6M3 6v16h13',
  close: 'M6 6l12 12M6 18 18 6',
  send: 'M12 20V4m-7 7 7-7 7 7',
  stop: 'M6 6h12v12H6z',
  compare: 'M4 3h6v14H4zm10 4h6v14h-6z',
  arrow: 'M5 18 18 5M6 5h12v12',
  search: 'M18 10a7 7 0 1 1-14 0 7 7 0 0 1 14 0zm-2 5 6 6',
  pulse: 'M2 12h5l3-8 4 16 3-8h5',
  check: 'm4 12 5 5L20 6',
  down: 'm6 9 6 6 6-6',
  refresh: 'M3 11a9 9 0 1 1 2 7M3 5v6h6',
  history: 'M3 11a9 9 0 1 1 2 7M3 5v6h6m3-4v6l4 2',
};
export function Icon({ name, size = 18 }: { name: keyof typeof paths; size?: number }) {
  return (
    <svg
      aria-hidden="true"
      viewBox="0 0 24 24"
      width={size}
      height={size}
      fill={name === 'stop' ? 'currentColor' : 'none'}
      stroke="currentColor"
      strokeWidth="1.7"
      strokeLinecap="round"
      strokeLinejoin="round"
    >
      <path d={paths[name]} />
    </svg>
  );
}

export function Mark({ size = 30 }: { size?: number }) {
  return (
    <svg aria-hidden="true" width={size} height={size} viewBox="0 0 32 32" fill="currentColor">
      <path d="M1 3q9 0 14 5v6Q10 9 1 9zm0 9q9 0 14 5v6Q10 18 1 18zm0 9q9 0 14 5v5Q10 27 1 27zM17 8q5-5 14-5v6q-9 0-14 5zm0 9q5-5 14-5v6q-9 0-14 5zm0 9q5-5 14-5v6q-9 0-14 4z" />
    </svg>
  );
}

// Curved leaves of a book, drawn as a single engraved mark.
export function Bookplate() {
  return (
    <svg
      className="rf-bookplate"
      aria-hidden="true"
      viewBox="0 0 132 78"
      fill="none"
      stroke="currentColor"
      strokeWidth="1.45"
      strokeLinecap="round"
    >
      {[0, 1].map((side) => (
        <g key={side} transform={side ? 'translate(132 0) scale(-1 1)' : undefined}>
          {Array.from({ length: 15 }, (_, i) => (
            <path
              key={i}
              d={`M65 ${71 - i * 1.8} Q${34 + i * 1.85} ${52 - i * 2.2} ${4 + i * 2.4} ${62 - i * 4}`}
            />
          ))}
        </g>
      ))}
    </svg>
  );
}

export function Modal({
  title,
  close,
  children,
}: {
  title: string;
  close: () => void;
  children: ReactNode;
}) {
  const ref = useRef<HTMLDialogElement>(null);
  useEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    return () => dialog.close();
  }, []);
  return (
    <dialog className="rf-modal" aria-label={title} ref={ref} onCancel={close}>
      <div className="rf-line">
        <h2>{title}</h2>
        <button type="button" aria-label="Close" className="rf-icon" onClick={close}>
          <Icon name="close" />
        </button>
      </div>
      {children}
    </dialog>
  );
}

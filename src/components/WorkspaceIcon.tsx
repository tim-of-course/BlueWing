// Navigation glyphs use the same 24-unit strokes as the drawing tools.
const paths = {
  plan: 'M3 3h18v18H3z M11 3v7H3m8 11v-6h5m5-5h-5',
  '3d': 'M12 2 21 7v10l-9 5-9-5V7z M3 7l9 5 9-5m-9 5v10',
  split: 'M3 4h18v16H3z M12 4v16',
  quantities: 'M5 4h14v16H5z M5 9h14m-9 0v11m-5-6h14',
  wingman:
    'M5 4h14a2 2 0 0 1 2 2v10a2 2 0 0 1-2 2h-8l-6 4v-4a2 2 0 0 1-2-2V6a2 2 0 0 1 2-2Z M7 9h10M7 13h6',
  sheets: 'M12 2 2 7l10 5 10-5z M2 12l10 5 10-5M2 17l10 5 10-5',
  team: 'M12 8a4 4 0 1 1-8 0 4 4 0 1 1 8 0ZM2 20v-2a4 4 0 0 1 4-4h4a4 4 0 0 1 4 4v2m2-16a4 4 0 0 1 0 8m2 2a4 4 0 0 1 4 4v2',
  settings:
    'M3 6h4m4 0h10M3 12h10m4 0h4M3 18h4m4 0h10M7 4h4v4H7zM13 10h4v4h-4zM7 16h4v4H7z',
  down: 'm6 9 6 6 6-6',
  back: 'm14 5-7 7 7 7',
  forward: 'm10 5 7 7-7 7',
  undo: 'M9 4 3 10l6 6M4 10h10a6 6 0 0 1 6 6v3',
  redo: 'm15 4 6 6-6 6m5-6H10a6 6 0 0 0-6 6v3',
  duplicate: 'M9 9h12v12H9z M15 5V3H3v12h2',
  delete: 'M3 6h18M9 6V3h6v3M5 6l1 15h12l1-15M10 10v7m4-7v7',
  fit: 'M3 9V4h5M3 15v5h5M16 20h5v-5M16 4h5v5M8 9h8v6H8z',
  gear: 'M10.5 2h3l.6 2.3 1.9.8 2-1.2 2.1 2.1-1.2 2 .8 1.9 2.3.6v3l-2.3.6-.8 1.9 1.2 2-2.1 2.1-2-1.2-1.9.8-.6 2.3h-3l-.6-2.3-1.9-.8-2 1.2-2.1-2.1 1.2-2-.8-1.9-2.3-.6v-3l2.3-.6.8-1.9-1.2-2L6 3.9l2 1.2 1.9-.8Z M15.5 12a3.5 3.5 0 1 1-7 0 3.5 3.5 0 1 1 7 0',
  offline: 'M3 3l18 18M5 6a5 5 0 0 0 2 11h8M10 5a7 7 0 0 1 9 5 4 4 0 0 1 2 6',
  tools: 'M4 4h6v6H4zM14 4h6v6h-6zM4 14h6v6H4zM14 14h6v6h-6z',
  construction: 'M3 21V5h18v16H3z M3 8h18M9 8v13M15 8v13',
  review:
    'M15 3h3a2 2 0 0 1 2 2v16H4V5a2 2 0 0 1 2-2h3m0-1h6v4H9z M8 13l3 3 5-6',
  search: 'M17 10a7 7 0 1 1-14 0 7 7 0 1 1 14 0M15 15l6 6',
  more: 'M3 6h18M3 12h18M3 18h18',
  check: 'm4 12 5 5L20 6',
  close: 'M6 6l12 12M6 18 18 6',
  open: 'M3 18V5h7l2 3h8v3M3 19l3-8h16l-3 8z',
  edit: 'M4 20l5-1L20 8l-4-4L5 15Z M13 7l4 4',
  link: 'M10 14a5 5 0 0 0 7 0l3-3a5 5 0 0 0-7-7l-1 1M14 10a5 5 0 0 0-7 0l-3 3a5 5 0 0 0 7 7l1-1',
  download: 'M12 3v12m-5-5 5 5 5-5M4 20h16',
  handoff: 'M5 3h10l4 4v14H5zM14 3v5h5M9 12h6M9 16h4',
  activity: 'M2 12h5l3-8 4 16 3-8h5',
  updates: 'M21 11a9 9 0 1 0-3 8M21 4v7h-7',
};

export default function WorkspaceIcon(props: {
  name: keyof typeof paths;
  size?: number;
}) {
  return (
    <svg
      width={props.size ?? 17}
      height={props.size ?? 17}
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      stroke-width="1.75"
      stroke-linecap="round"
      stroke-linejoin="round"
      aria-hidden="true"
    >
      <path d={paths[props.name]} />
    </svg>
  );
}

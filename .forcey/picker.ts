// Dev-only element picker for the Forcey Magic editor (plans/08 in the platform monorepo).
// Driven by .forcey/dev-agent.ts: when the editor turns the picker on, hovering outlines the
// nearest element the user's own code rendered, and a click reports where that element's JSX
// lives. Nothing here edits anything; the editor decides what to do with the location.
//
// The overlay is drawn inside this frame, where coordinates are native and scrolling is free,
// with `pointer-events: none` so it never swallows its own hover target.

const SOURCE_ATTRIBUTE = 'data-forcey-id';
const OVERLAY_ATTRIBUTE = 'data-forcey-overlay';
// Shared by the whole app: shadcn primitives and the kit's wrappers (Reveal, Enter, Photo's frame).
// Selecting one means its call site or the content inside it, not button.tsx or reveal.tsx.
const SHARED_SOURCE_PREFIXES = ['src/components/ui/', 'src/components/kit/'];
// Interactions swallowed in the capture phase while picking, so clicking a link selects it
// instead of navigating the preview away.
const BLOCKED_EVENTS = [
  'click',
  'mousedown',
  'mouseup',
  'pointerdown',
  'pointerup',
  'auxclick',
  'submit'
];
const MAX_CLASSES = 40;
// The computed properties the editor's panel shows, grouped there by kind.
const TRACKED_STYLES = [
  'display',
  'position',
  'width',
  'height',
  'margin-top',
  'margin-right',
  'margin-bottom',
  'margin-left',
  'padding-top',
  'padding-right',
  'padding-bottom',
  'padding-left',
  'gap',
  'flex-direction',
  'justify-content',
  'align-items',
  'color',
  'background-color',
  'border-top-width',
  'border-top-color',
  'border-top-left-radius',
  'opacity',
  'font-family',
  'font-size',
  'font-weight',
  'line-height',
  'letter-spacing',
  'text-align'
] as const;

export type PickerSource = { file: string; line: number; column: number };

export type PickerSelection = {
  source: PickerSource;
  tag: string;
  classes: string[];
  computed: Record<string, string>;
  // The element's own text when it holds nothing but text; null when it has child elements.
  text: string | null;
  rect: { top: number; left: number; width: number; height: number };
  // How many nodes on the page come from this one JSX location (a .map() renders many).
  instances: number;
  // Which of those this one is, in document order.
  index: number;
};

// Text is editable only where the DOM shows a single run of text; the editor still checks the
// source, since `{title}` renders as text too.
const ownText = (node: Element): string | null => {
  if (node.childNodes.length === 0) return null;
  for (const child of node.childNodes) if (child.nodeType !== Node.TEXT_NODE) return null;
  return node.textContent;
};

export const parseSource = (id: string): PickerSource | null => {
  const match = /^(.+):(\d+):(\d+)$/.exec(id);
  if (!match) return null;
  return { file: match[1]!, line: Number(match[2]), column: Number(match[3]) };
};

// Walks up from whatever was hit to the nearest element the user's own feature code rendered.
const nearestMapped = (start: EventTarget | null): Element | null => {
  let node = start instanceof Element ? start : null;
  while (node) {
    if (node.hasAttribute(OVERLAY_ATTRIBUTE)) return null;
    const id = node.getAttribute(SOURCE_ATTRIBUTE);
    if (id && !SHARED_SOURCE_PREFIXES.some((prefix) => id.startsWith(prefix))) return node;
    node = node.parentElement;
  }
  return null;
};

export const createPicker = (callbacks: {
  onSelect: (selection: PickerSelection) => void;
  onCancel: () => void;
}) => {
  let overlay: HTMLDivElement | null = null;
  let label: HTMLSpanElement | null = null;
  let cursorStyle: HTMLStyleElement | null = null;
  let hovered: Element | null = null;
  let frame = 0;

  const draw = () => {
    frame = 0;
    if (!overlay || !label) return;
    if (!hovered || !hovered.isConnected) {
      overlay.style.display = 'none';
      return;
    }
    const rect = hovered.getBoundingClientRect();
    overlay.style.display = 'block';
    overlay.style.transform = `translate(${rect.left}px, ${rect.top}px)`;
    overlay.style.width = `${rect.width}px`;
    overlay.style.height = `${rect.height}px`;
    const source = parseSource(hovered.getAttribute(SOURCE_ATTRIBUTE) ?? '');
    label.textContent = source ? `${source.file.split('/').pop()}:${source.line}` : '';
    // Keep the label on screen when the element sits at the top edge.
    label.style.top = rect.top < 24 ? '100%' : '-22px';
  };
  const schedule = () => {
    if (!frame) frame = requestAnimationFrame(draw);
  };

  // The picked element keeps an outline after picking ends, so the person can see what the panel
  // edits. It is found again by id and index, since a hot update may replace the node.
  let selected: { id: string; index: number } | null = null;
  let selectedBox: HTMLDivElement | null = null;
  let selectedFrame = 0;
  // Content, styles or size changing anywhere (a hot update, a late image) can move the element.
  let selectedWatchers: { disconnect: () => void }[] = [];

  const drawSelected = () => {
    selectedFrame = 0;
    if (!selected || !selectedBox) return;
    const node = document.querySelectorAll(`[${SOURCE_ATTRIBUTE}="${CSS.escape(selected.id)}"]`)[
      selected.index
    ];
    if (!node) {
      selectedBox.style.display = 'none';
      return;
    }
    const rect = node.getBoundingClientRect();
    selectedBox.style.display = 'block';
    selectedBox.style.transform = `translate(${rect.left}px, ${rect.top}px)`;
    selectedBox.style.width = `${rect.width}px`;
    selectedBox.style.height = `${rect.height}px`;
  };
  const scheduleSelected = () => {
    if (!selectedFrame) selectedFrame = requestAnimationFrame(drawSelected);
  };

  const showSelected = (id: string, index: number) => {
    selected = { id, index };
    if (!selectedBox) {
      selectedBox = document.createElement('div');
      selectedBox.setAttribute(OVERLAY_ATTRIBUTE, '');
      selectedBox.style.cssText =
        'position:fixed;top:0;left:0;z-index:2147483646;display:none;pointer-events:none;' +
        'box-sizing:border-box;border:2px solid #2563eb;border-radius:2px;';
      document.body.appendChild(selectedBox);
      window.addEventListener('scroll', scheduleSelected, true);
      window.addEventListener('resize', scheduleSelected);
      const mutations = new MutationObserver((records) => {
        if (records.some((r) => !(r.target as Element).hasAttribute?.(OVERLAY_ATTRIBUTE)))
          scheduleSelected();
      });
      mutations.observe(document.documentElement, {
        subtree: true,
        childList: true,
        attributes: true,
        characterData: true
      });
      const sizes = new ResizeObserver(scheduleSelected);
      sizes.observe(document.body);
      // A stylesheet swapped by a hot update changes layout without a mutation of its own.
      document.addEventListener('load', scheduleSelected, true);
      selectedWatchers = [
        mutations,
        sizes,
        { disconnect: () => document.removeEventListener('load', scheduleSelected, true) }
      ];
    }
    scheduleSelected();
  };

  const clearSelected = () => {
    selected = null;
    if (!selectedBox) return;
    window.removeEventListener('scroll', scheduleSelected, true);
    window.removeEventListener('resize', scheduleSelected);
    for (const watcher of selectedWatchers) watcher.disconnect();
    selectedWatchers = [];
    if (selectedFrame) cancelAnimationFrame(selectedFrame);
    selectedFrame = 0;
    selectedBox.remove();
    selectedBox = null;
  };

  const onMove = (event: MouseEvent) => {
    const next = nearestMapped(event.target);
    if (next === hovered) return;
    hovered = next;
    schedule();
  };

  const onBlocked = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type !== 'click') return;
    const node = nearestMapped(event.target);
    const id = node?.getAttribute(SOURCE_ATTRIBUTE);
    const source = id ? parseSource(id) : null;
    if (!node || !id || !source) return;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const instances = [...document.querySelectorAll(`[${SOURCE_ATTRIBUTE}="${CSS.escape(id)}"]`)];
    const index = Math.max(instances.indexOf(node), 0);
    showSelected(id, index);
    callbacks.onSelect({
      source,
      tag: node.tagName.toLowerCase(),
      text: ownText(node),
      classes: [...node.classList].slice(0, MAX_CLASSES),
      computed: Object.fromEntries(
        TRACKED_STYLES.map((name) => [name, style.getPropertyValue(name)])
      ),
      rect: { top: rect.top, left: rect.left, width: rect.width, height: rect.height },
      instances: instances.length,
      index
    });
  };

  const onKey = (event: KeyboardEvent) => {
    if (event.key !== 'Escape') return;
    event.preventDefault();
    callbacks.onCancel();
  };

  const enable = () => {
    if (overlay) return;
    cursorStyle = document.createElement('style');
    cursorStyle.setAttribute(OVERLAY_ATTRIBUTE, '');
    cursorStyle.textContent = '* { cursor: crosshair !important; }';
    document.head.appendChild(cursorStyle);

    overlay = document.createElement('div');
    overlay.setAttribute(OVERLAY_ATTRIBUTE, '');
    overlay.style.cssText =
      'position:fixed;top:0;left:0;z-index:2147483647;display:none;pointer-events:none;' +
      'box-sizing:border-box;border:2px solid #2563eb;background:rgba(37,99,235,0.12);' +
      'border-radius:2px;';
    label = document.createElement('span');
    label.style.cssText =
      'position:absolute;left:-2px;padding:2px 6px;font:600 11px/16px ui-monospace,monospace;' +
      'color:#fff;background:#2563eb;border-radius:3px;white-space:nowrap;';
    overlay.appendChild(label);
    document.body.appendChild(overlay);

    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('keydown', onKey, true);
    for (const type of BLOCKED_EVENTS) document.addEventListener(type, onBlocked, true);
    window.addEventListener('scroll', schedule, true);
    window.addEventListener('resize', schedule);
  };

  const disable = () => {
    if (!overlay) return;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('keydown', onKey, true);
    for (const type of BLOCKED_EVENTS) document.removeEventListener(type, onBlocked, true);
    window.removeEventListener('scroll', schedule, true);
    window.removeEventListener('resize', schedule);
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    overlay.remove();
    cursorStyle?.remove();
    overlay = null;
    label = null;
    cursorStyle = null;
    hovered = null;
  };

  // Optimistic styling (plans/08 step 6): the editor sends the CSS a pending class edit will
  // produce, and it is applied as inline style on every node rendered from that source
  // location, so the user sees the change before the file is written and Vite has recompiled.
  // Inline styles are removed again when HMR delivers the real classes (or the edit fails).
  const previewed = new Map<HTMLElement, Map<string, string>>();

  const previewStyle = (id: string, styles: Record<string, string>) => {
    for (const node of document.querySelectorAll<HTMLElement>(
      `[${SOURCE_ATTRIBUTE}="${CSS.escape(id)}"]`
    )) {
      const originals = previewed.get(node) ?? new Map<string, string>();
      for (const [property, value] of Object.entries(styles)) {
        if (!originals.has(property))
          originals.set(property, node.style.getPropertyValue(property));
        node.style.setProperty(property, value);
      }
      previewed.set(node, originals);
    }
  };

  const clearPreview = () => {
    for (const [node, originals] of previewed) {
      for (const [property, original] of originals) {
        if (original) node.style.setProperty(property, original);
        else node.style.removeProperty(property);
      }
    }
    previewed.clear();
    // A hot update may have moved or resized the picked element.
    scheduleSelected();
  };

  return { enable, disable, previewStyle, clearPreview, showSelected, clearSelected };
};

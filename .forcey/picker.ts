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
  // The component call site that rendered this element when it was written inside a component
  // (`<FeatureCard title="Fast" />` for an <h3> in feature-card.tsx); null in a route's own JSX.
  owner: { source: PickerSource; name: string } | null;
  // src, alt and href as rendered (not resolved to absolute URLs), for the editor's fields.
  attributes: Record<string, string>;
};

const EDITABLE_ATTRIBUTES = ['src', 'alt', 'href'];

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

type Fiber = {
  type: unknown;
  memoizedProps?: Record<string, unknown> | null;
  return: Fiber | null;
  _debugOwner?: Fiber | null;
};

const fiberOf = (node: Element): Fiber | null => {
  const key = Object.keys(node).find((name) => name.startsWith('__reactFiber$'));
  return key ? ((node as unknown as Record<string, Fiber>)[key] ?? null) : null;
};

const componentName = (type: unknown): string => {
  if (typeof type === 'function') {
    const named = type as { displayName?: string; name?: string };
    return named.displayName || named.name || 'Component';
  }
  if (type && typeof type === 'object') {
    const wrapped = type as { displayName?: string; render?: unknown; type?: unknown };
    return wrapped.displayName || componentName(wrapped.render ?? wrapped.type);
  }
  return 'Component';
};

// The tagger stamps the call site on a component's props even when the component never passes
// them to the DOM, so the component that created this element still knows where it was used.
const ownerOf = (node: Element, id: string): PickerSelection['owner'] => {
  const fiber = fiberOf(node);
  let owner = fiber?._debugOwner ?? null;
  if (!owner) {
    owner = fiber?.return ?? null;
    while (owner && typeof owner.type === 'string') owner = owner.return;
  }
  const ownerId = owner?.memoizedProps?.[SOURCE_ATTRIBUTE];
  if (typeof ownerId !== 'string' || ownerId === id) return null;
  if (SHARED_SOURCE_PREFIXES.some((prefix) => ownerId.startsWith(prefix))) return null;
  const source = parseSource(ownerId);
  return source ? { source, name: componentName(owner!.type) } : null;
};

const MEDIA = 'img,svg,video,canvas,picture,iframe,input,textarea,select,button';

// A layer with nothing of its own to edit, laid over content: a gradient, a grain, a scrim.
const isDecorative = (node: Element): boolean => {
  const position = getComputedStyle(node).position;
  if (position !== 'absolute' && position !== 'fixed') return false;
  if ((node.textContent ?? '').trim() !== '') return false;
  return !node.matches(MEDIA) && !node.querySelector(MEDIA);
};

// Every element the person's code rendered under a point, nearest first, without repeats.
const mappedStackAt = (x: number, y: number): Element[] => {
  const found: Element[] = [];
  for (const hit of document.elementsFromPoint(x, y)) {
    const node = nearestMapped(hit);
    if (node && !found.includes(node)) found.push(node);
  }
  return found;
};

// What a click at a point means: the nearest element, unless it is a decorative layer over
// something real, which is what the person meant.
const pickAt = (x: number, y: number, target: EventTarget | null): Element | null => {
  const direct = nearestMapped(target);
  if (!direct || !isDecorative(direct)) return direct;
  return mappedStackAt(x, y).find((node) => !isDecorative(node)) ?? direct;
};

export const createPicker = (callbacks: {
  onSelect: (selection: PickerSelection) => void;
  onCancel: () => void;
  // Text typed into the picked element in place, to be written to the source by the editor.
  onTextCommit: (edit: { text: string; original: string }) => void;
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
    const next = pickAt(event.clientX, event.clientY, event.target);
    if (next === hovered) return;
    hovered = next;
    schedule();
  };

  let selectedNode: Element | null = null;

  const select = (node: Element) => {
    const id = node.getAttribute(SOURCE_ATTRIBUTE);
    const source = id ? parseSource(id) : null;
    if (!id || !source) return;
    const rect = node.getBoundingClientRect();
    const style = getComputedStyle(node);
    const instances = [...document.querySelectorAll(`[${SOURCE_ATTRIBUTE}="${CSS.escape(id)}"]`)];
    const index = Math.max(instances.indexOf(node), 0);
    finishEditing(true);
    selectedNode = node;
    listenToSelected(true);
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
      index,
      owner: ownerOf(node, id),
      attributes: Object.fromEntries(
        EDITABLE_ATTRIBUTES.flatMap((name) => {
          const value = node.getAttribute(name);
          return value === null ? [] : [[name, value]];
        })
      )
    });
  };

  // Editing the picked element's text in place, started by a double-click on it. Only an element
  // holding one text node: that node is React's, and it is always put back in place (with the
  // typed or the original text), so React's later updates still reach what is on screen.
  type InPlace = { node: HTMLElement; text: Text; original: string };
  let editing: (InPlace & { stop: () => void }) | null = null;
  // The last edit sent to the editor, which may still refuse it.
  let committed: InPlace | null = null;

  const singleTextNode = (node: Element): Text | null =>
    node.childNodes.length === 1 && node.firstChild instanceof Text ? node.firstChild : null;

  const putText = ({ node, text }: InPlace, value: string) => {
    text.data = value;
    if (node.firstChild !== text || node.childNodes.length !== 1) node.replaceChildren(text);
  };

  const finishEditing = (commit: boolean) => {
    if (!editing) return;
    const { stop, ...edit } = editing;
    editing = null;
    stop();
    edit.node.removeAttribute('contenteditable');
    const typed = (edit.node.textContent ?? '').replace(/\s+/g, ' ').trim();
    if (!commit || typed === '' || typed === edit.original.replace(/\s+/g, ' ').trim()) {
      putText(edit, edit.original);
      return;
    }
    putText(edit, typed);
    committed = edit;
    callbacks.onTextCommit({ text: typed, original: edit.original });
  };

  const startEditing = (node: HTMLElement, text: Text) => {
    const original = text.data;
    node.setAttribute('contenteditable', 'plaintext-only');
    const onKeyDown = (event: KeyboardEvent) => {
      // The app's own shortcuts never see keys typed into the text.
      event.stopPropagation();
      if (event.key === 'Enter' && !event.shiftKey) {
        event.preventDefault();
        finishEditing(true);
      } else if (event.key === 'Escape') {
        event.preventDefault();
        finishEditing(false);
      }
    };
    const onBlur = () => finishEditing(true);
    node.addEventListener('keydown', onKeyDown);
    node.addEventListener('blur', onBlur);
    editing = {
      node,
      text,
      original,
      stop: () => {
        node.removeEventListener('keydown', onKeyDown);
        node.removeEventListener('blur', onBlur);
      }
    };
    node.focus();
    const range = document.createRange();
    range.selectNodeContents(node);
    const current = getSelection();
    current?.removeAllRanges();
    current?.addRange(range);
  };

  // The editor could not write the text: the element that was edited shows the source's text again,
  // whatever is picked now.
  const revertText = (original: string) => {
    if (!committed || committed.original !== original || !committed.node.isConnected) return;
    putText(committed, original);
    committed = null;
  };

  // While something is picked it is what the person is editing: clicks on it never reach the
  // app, so a double-click to edit a link's text cannot follow the link, picking on or off.
  const onSelectedPointer = (event: Event) => {
    if (overlay || !selectedNode) return;
    const target = event.target instanceof Node ? event.target : null;
    if (!target || !selectedNode.contains(target)) return;
    if (editing) {
      // Clicking inside the text places the caret; it never follows the link it is in.
      if (event.type === 'click') event.preventDefault();
      return;
    }
    event.preventDefault();
    event.stopImmediatePropagation();
  };

  const onSelectedDoubleClick = (event: MouseEvent) => {
    const node = selectedNode;
    const target = event.target instanceof Node ? event.target : null;
    if (!node || !target || !node.contains(target) || editing) return;
    const text = node instanceof HTMLElement ? singleTextNode(node) : null;
    if (!(node instanceof HTMLElement) || !text) return;
    event.preventDefault();
    event.stopImmediatePropagation();
    startEditing(node, text);
  };

  let listeningToSelected = false;
  const listenToSelected = (on: boolean) => {
    if (on === listeningToSelected) return;
    listeningToSelected = on;
    const method = on ? 'addEventListener' : 'removeEventListener';
    for (const type of BLOCKED_EVENTS) document[method](type, onSelectedPointer, true);
    document[method]('dblclick', onSelectedDoubleClick as EventListener, true);
  };

  const onBlocked = (event: Event) => {
    event.preventDefault();
    event.stopImmediatePropagation();
    if (event.type !== 'click') return;
    const click = event as MouseEvent;
    // Alt-click goes one layer deeper under the pointer each time: what sits under a card, a
    // section under its background.
    if (click.altKey) {
      const stack = mappedStackAt(click.clientX, click.clientY);
      const at = selectedNode ? stack.indexOf(selectedNode) : -1;
      const next = stack[at + 1] ?? stack[0];
      if (next) select(next);
      return;
    }
    const node = pickAt(click.clientX, click.clientY, event.target);
    if (node) select(node);
  };

  // The nearest element of the person's own code around the picked one.
  const selectParent = () => {
    // After a reload or a hot update the node is found again from what the editor still shows.
    const node = selectedNode?.isConnected
      ? selectedNode
      : selected
        ? document.querySelectorAll(`[${SOURCE_ATTRIBUTE}="${CSS.escape(selected.id)}"]`)[
            selected.index
          ]
        : null;
    const parent = node ? nearestMapped(node.parentElement) : null;
    if (parent) select(parent);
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

  // With an index only that instance is styled: an edit to one component instance.
  const previewStyle = (id: string, styles: Record<string, string>, index?: number) => {
    const nodes = [
      ...document.querySelectorAll<HTMLElement>(`[${SOURCE_ATTRIBUTE}="${CSS.escape(id)}"]`)
    ];
    for (const node of index === undefined ? nodes : nodes.slice(index, index + 1)) {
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

  return {
    enable,
    disable,
    previewStyle,
    clearPreview,
    // The editor's selection, shown again after a reload or an undo: picked as fully as a click.
    showSelected: (id: string, index: number) => {
      const node = document.querySelectorAll(`[${SOURCE_ATTRIBUTE}="${CSS.escape(id)}"]`)[index];
      if (node !== selectedNode) finishEditing(false);
      selectedNode = node ?? null;
      listenToSelected(!!node);
      showSelected(id, index);
    },
    // A selection closed while its text is being typed (a run started, the file changed) keeps
    // what the source says, not what was typed.
    clearSelected: () => {
      finishEditing(false);
      selectedNode = null;
      listenToSelected(false);
      clearSelected();
    },
    selectParent,
    revertText
  };
};

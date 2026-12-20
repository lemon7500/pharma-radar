import { createContext, useEffect, useLayoutEffect, useRef, useState, type MouseEvent } from "react";
import { useLocation, useNavigate, useNavigation, useNavigationType } from "react-router";

const titleLink = ".library-results .research-record h3 a";
type Visit = Pick<ReturnType<typeof useLocation>, "key" | "pathname" | "search" | "hash">;
type Opening = { list: Visit; item: string; detailKey?: string };

// Only same-tab title navigations qualify. Pointer visits never arm keyboard focus.
function titleFromList(event: MouseEvent<HTMLElement>, location: Visit) {
  if (location.pathname !== "/all" || location.hash || event.button !== 0 ||
    event.defaultPrevented || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return null;
  const link = event.target instanceof Element ? event.target.closest<HTMLAnchorElement>(titleLink) : null;
  if (!link || link.target || link.hasAttribute("download") ||
    !/^\/items\/[a-zA-Z0-9_-]+$/.test(link.getAttribute("href") ?? "")) return null;
  return link;
}

type Anchor = { top: number; width: number; height: number; y: number };
type ReturnVisit = Opening & { keyboard: boolean; anchor?: Anchor };

// Keep a visual anchor only while fonts are settling. A stable page uses
// the router's pixel restoration, including any scrolling before navigation.
export function openingFromList(event: MouseEvent<HTMLElement>, location: Visit): ReturnVisit | null {
  const link = titleFromList(event, location);
  if (!link) return null;
  const keyboard = event.detail === 0 && link.ownerDocument.activeElement === link;
  const view = link.ownerDocument.defaultView;
  const visit: ReturnVisit = { list: location, item: link.pathname, keyboard };
  if (view && link.ownerDocument.fonts?.status === "loading") {
    const { top, bottom } = link.getBoundingClientRect();
    if (bottom > 0 && top < view.innerHeight) {
      visit.anchor = { top, width: view.innerWidth, height: view.innerHeight, y: view.scrollY };
    }
  }
  return keyboard || visit.anchor ? visit : null;
}

export function anchorCorrection(anchor: Anchor, current: Anchor, settling = false) {
  if (anchor.width !== current.width || anchor.height !== current.height) return 0;
  const shift = current.top - anchor.top;
  const moved = current.y - anchor.y;
  // A late font swap can move both the document and the native scroll anchor.
  // Only finish a partial correction in the same direction, after excluding user input.
  if (Math.abs(moved) > 1 && (!settling || moved * shift <= 0)) return 0;
  return Math.abs(shift) > 2 && Math.abs(shift + moved) < anchor.height / 2 ? shift : 0;
}

function restoreAnchor(item: string, anchor: Anchor) {
  const link = Array.from(document.querySelectorAll<HTMLAnchorElement>(titleLink)).find(a => a.pathname === item);
  if (!link || Math.abs(anchor.y - scrollY) > 1) return;
  let expected = anchor;
  function correct(settling = false) {
    if (!link?.isConnected || link.closest('[aria-busy="true"], [inert]')) return;
    const shift = anchorCorrection(expected, {
      top: link.getBoundingClientRect().top, width: innerWidth, height: innerHeight, y: scrollY,
    }, settling);
    if (shift) {
      window.scrollBy({ top: shift, behavior: "instant" });
      expected = { ...anchor, y: scrollY };
    }
  }

  correct();
  if (document.fonts?.status !== "loading") return;
  const guard = new AbortController();
  const stop = () => { guard.abort(); clearTimeout(timer); };
  const timer = setTimeout(stop, 3000);
  for (const name of ["wheel", "touchstart", "pointerdown", "keydown", "resize", "pagehide"]) {
    window.addEventListener(name, stop, { capture: true, passive: true, signal: guard.signal });
  }
  void document.fonts.ready.then(() => {
    if (!guard.signal.aborted) correct(true);
    stop();
  }, stop);
  return stop;
}

export function followOpening(open: Opening, next: Visit, pop: boolean): "keep" | "restore" | "forget" {
  if (next.hash) return "forget";
  if (next.pathname === open.item && !next.search) {
    if (!open.detailKey && !pop) open.detailKey = next.key;
    return open.detailKey === next.key ? "keep" : "forget";
  }
  if (!open.detailKey) return "forget";
  if (next.pathname === "/feedback" && next.search === "?item=" + open.item.slice(7)) return "keep";
  return pop && next.key === open.list.key && next.pathname === open.list.pathname &&
    next.search === open.list.search ? "restore" : "forget";
}

export function focusVisibleTitle(item: string, doc: Document) {
  if (doc.activeElement !== doc.body) return;
  const link = Array.from(doc.querySelectorAll<HTMLAnchorElement>(titleLink)).find(a => a.pathname === item);
  if (!link || link.closest('[aria-busy="true"], [inert]')) return;
  // A wrapped title can remain visible below a clipped or covered first line.
  for (const rect of link.getClientRects()) {
    if (rect.width <= 0 || rect.height <= 0) continue;
    if (link.contains(doc.elementFromPoint(rect.left + rect.width / 2, rect.top + rect.height / 2))) {
      link.focus({ preventScroll: true });
      return;
    }
  }
}

// Keep disclosure state in the mounted shell only. Restore the layout before
// ScrollRestoration applies the history entry's saved pixel offset.
type PanelState = { wide: boolean; filters: boolean; dates: boolean; expanded: Set<string> };
export function libraryPanels(page: HTMLElement, wide: boolean) {
  const filters = page.querySelector<HTMLDetailsElement>(".facet-disclosure");
  const dates = page.querySelector<HTMLDetailsElement>(".library-date-panel");
  if (!filters || !dates) return;
  // Hold the nodes for this entry, even when the next page reuses the list.
  const records = new Map<string, HTMLDetailsElement>();
  for (const row of page.querySelectorAll<HTMLElement>(".research-record[data-item-id]")) {
    const info = row.querySelector<HTMLDetailsElement>(".record-information");
    if (row.dataset.itemId && info) records.set(row.dataset.itemId, info);
  }
  return {
    read(): PanelState {
      const expanded = new Set<string>();
      for (const [id, info] of records) if (info.open) expanded.add(id);
      return { wide, filters: filters.open, dates: dates.open, expanded };
    },
    restore(state: PanelState) {
      filters.open = wide === state.wide ? state.filters : wide;
      dates.open = state.dates;
      for (const [id, info] of records) info.open = state.expanded.has(id);
    },
  };
}

function useLibraryLayout(visit: Visit, pop: boolean) {
  const saved = useRef(new Map<string, PanelState>());
  const { pathname, key, hash } = visit;
  useLayoutEffect(() => {
    if (pathname !== "/all" || hash) return;
    const page = document.querySelector<HTMLElement>(".library-page");
    const media = window.matchMedia("(min-width: 961px)");
    const panels = page && libraryPanels(page, media.matches);
    if (!panels) return;
    const history = saved.current;
    const previous = history.get(key);
    if (pop && previous) panels.restore(previous);
    return () => {
      history.delete(key);
      history.set(key, { ...panels.read(), wide: media.matches });
      if (history.size > 16) history.delete(history.keys().next().value!);
    };
  }, [pathname, key, hash, pop]);
}

// The site shell survives article and feedback navigation.
export function useLibraryReturnFocus() {
  const location = useLocation();
  const action = useNavigationType();
  useLibraryLayout(location, action === "POP");
  const pending = useRef<ReturnVisit | null>(null);
  useEffect(() => {
    const open = pending.current;
    if (!open) return;
    const step = followOpening(open, location, action === "POP");
    if (step === "keep") return;
    pending.current = null;
    if (step === "restore") {
      const cancel = open.anchor && restoreAnchor(open.item, open.anchor);
      if (open.keyboard) focusVisibleTitle(open.item, document);
      return cancel;
    }
  }, [location, action]);

  return (event: MouseEvent<HTMLElement>) => {
    if (location.pathname === "/all") pending.current = openingFromList(event, location);
  };
}

// The router only records a topic URL after its loader settles. Keep a same-tab
// handoff in the site shell so it survives switching page routes and 503s.
type Handoff = { key: string; library: string };
export const TopicHandoff = createContext<{
  waiting: boolean;
  open: (event: MouseEvent<HTMLAnchorElement>, library: string) => void;
  cancel: () => void;
} | null>(null);

export function handoffStep(key: string, pending: string | undefined, current: string) {
  if (pending !== undefined) return key === pending ? "wait" : "cancel";
  return key === current ? "open" : "cancel";
}

type Activation = Pick<MouseEvent, "defaultPrevented" | "button" | "altKey" | "ctrlKey" | "metaKey" | "shiftKey"> & {
  currentTarget: Pick<HTMLAnchorElement, "target" | "hasAttribute">;
};
export function ordinaryVisit(event: Activation) {
  return !event.defaultPrevented && event.button === 0 && !event.altKey && !event.ctrlKey &&
    !event.metaKey && !event.shiftKey && !event.currentTarget.target && !event.currentTarget.hasAttribute("download");
}

export function useTopicHandoff() {
  const { key } = useLocation();
  const navigation = useNavigation();
  const pending = navigation.location?.key;
  const navigate = useNavigate();
  const [request, setRequest] = useState<Handoff | null>(null);

  useEffect(() => {
    if (!request) return;
    const step = handoffStep(request.key, pending, key);
    if (step === "wait") return;
    setRequest(null);
    if (step === "open") void navigate(request.library);
  }, [key, pending, request, navigate]);

  return {
    waiting: !!request && request.key === pending,
    open(event: MouseEvent<HTMLAnchorElement>, library: string) {
      if (!pending || !ordinaryVisit(event)) return;
      event.preventDefault();
      setRequest({ key: pending, library });
    },
    cancel() { setRequest(null); },
  };
}

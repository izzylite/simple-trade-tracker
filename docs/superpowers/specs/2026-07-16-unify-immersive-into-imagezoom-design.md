# Unify Immersive Mode into ImageZoomDialog

**Date:** 2026-07-16
**Status:** Approved — ready for implementation plan

## Problem

There are two overlapping full-screen image viewers in the trade-viewing flow:

1. **`ImageZoomDialog`** — a mature, reusable full-screen viewer with zoom (wheel +
   buttons, 1×–3×), pan/drag, reset, keyboard nav, image counter, and prev/next
   across a flat list of image URLs. Used by ~10 call sites (trade detail, shared
   trade view, form dialog, Orion chat, notes, performance charts).
2. **Immersive Mode** — a bespoke overlay living entirely inside
   `TradeGalleryDialog.tsx` (~300 lines). It browses the *current trade's* images
   AND crosses trade boundaries (next/prev trade) as you page past the first/last
   image. It has a date/name header, a dual counter (image + trade), a bottom
   thumbnail strip, but **no zoom/pan** — strictly worse than the zoom dialog on
   the one axis that matters for reading a chart.

Immersive is redundant. The zoom dialog already does everything immersive does and
better, except it can't cross trade boundaries. The fix: teach `ImageZoomDialog`
to navigate across multiple trades' images, then delete immersive mode. One
immersive feature instead of two.

## Approved decisions

- **Entry points:** BOTH the header Slideshow button (old immersive trigger) AND
  clicking any image in the trade detail open the same multi-trade zoom. Image
  click starts at that image; the button starts at the current trade's first image.
- **Gallery sync:** Yes. Crossing a trade boundary inside the zoom fires an
  `onTradeChange` callback that moves the gallery's current trade, so closing the
  zoom leaves the user on the trade they browsed to (matches old immersive).
- **Thumbnail strip:** Ported. Shown only in multi-trade mode when the current
  trade has 2+ images. Horizontal scroll on phones.
- **Lazy loading:** Zoom navigates the currently-loaded trade list only. In
  fetch-mode galleries, navigation stops at the last loaded trade; the zoom dialog
  is NOT coupled to the gallery's load-more. The gallery keeps lazy-loading as it
  paged before.

## Wiring reality (corrected 2026-07-16 during planning)

Two facts discovered while planning override the first-draft wiring below:

1. **The gallery is mounted at 9 sites**, not one: `GlobalTradeViewer`,
   `NoteMetaPanel`, `SharedNotePage`, `EconomicEventsPage` (via
   `useEventPageTradeOps`), `NotesBottomSheet`, `NoteViewPanel`,
   `NoteViewerContent`, `useTradeLinkInsertion`, `TaskResultCard`. Each renders
   its own sibling `ImageZoomDialog` fed by its own local zoom state.
2. **`TradeGalleryDialog`'s `setZoomedImage` prop is vestigial** — declared and
   destructured but never referenced in the component body. In-gallery image
   clicks actually flow through `tradeOperations.onZoomImage`. And immersive mode
   was **fully self-contained** inside the gallery (its own state + overlay),
   which is why it worked at every mount regardless of zoom wiring.

**Consequence:** the multi-trade zoom is rendered **self-contained inside the
gallery** — the gallery owns a local `multiZoomProp` state and renders its own
`ImageZoomDialog`. This mirrors how immersive worked, works at all 9 mounts, and
touches **zero** mount sites, the `TradeViewerContext`, or the `setZoomedImage`
prop contract.

## Chosen approach: flatten internally

`ImageZoomProp` gains an optional `tradeGroups` array. When present, the dialog
flattens all groups into one ordered list of images, each tagged with its
`tradeIndex`. Navigation stays a **single flat index** — exactly the model the
dialog already uses for flat mode. Trade boundaries fall out of the flattened
data rather than being tracked as separate state.

The pure flatten/index math lives in a new sibling `imageZoom/zoomModel.ts`
(also the new home of the `ImageZoomProp` type, re-exported from
`ImageZoomDialog.tsx` so the ~15 existing type importers are unaffected and no
`ImageZoomDialog ⇄ zoomModel` import cycle forms).

Rejected alternatives:
- **Two-level state (tradeIndex + imageIndex)** — this is how immersive is written
  today; it duplicates boundary logic and adds state transitions for no UX gain.
- **Keep the dialog single-trade, swap the prop at boundaries from the parent** —
  re-splits immersive logic across components (the thing we're deleting) and is
  impossible cleanly in fetch-mode where the gallery, not `GlobalTradeViewer`,
  owns the trade list.

## Component design

### `ImageZoomDialog.tsx` — API

```ts
export interface ZoomTradeGroup {
  tradeId: string;
  label: string;                          // e.g. "Jan 3, 2026 — EURUSD long"
  images: { url: string; caption?: string }[];
}

export interface ImageZoomProp {
  selectetdImageIndex: number;            // existing typo KEPT — see rename note below
  allImages: string[];                    // legacy flat mode — unchanged for all existing callers
  useSolidBackground?: boolean;
  // Multi-trade mode. When present and non-empty, overrides `allImages`.
  tradeGroups?: ZoomTradeGroup[];
  initialTradeIndex?: number;             // which group `selectetdImageIndex` indexes into
  onTradeChange?: (tradeId: string, tradeIndex: number) => void;
}
```

**Rename decision reversed:** the first draft renamed `selectetdImageIndex →
selectedImageIndex`. Since the corrected wiring touches no mount sites, that
rename would be pure cosmetic churn across ~13 files carrying real (if small)
risk. **Keep the existing typo.** New code references `selectetdImageIndex` for
consistency with all existing callers.

### `ImageZoomDialog.tsx` — internals

- On open / prop change, build a flat array:
  `{ url: string; caption?: string; tradeIndex: number; tradeId: string }[]`.
  - Flat mode: `allImages` → one implicit group, all `tradeIndex = 0`.
  - Multi-trade mode: concatenate `tradeGroups[*].images` in order.
- Keep a single `currentIndex` (flat) in state. Compute the initial flat index
  from `initialTradeIndex` + `selectetdImageIndex` (multi) or `selectetdImageIndex`
  (flat).
- **Fix the existing state-sync bug:** the current file calls `setImageData(...)`
  during render (lines 42–44). Replace the derived-state pattern with a
  `useEffect` that resets `currentIndex` when the incoming prop identity changes.
  No `setState` during render.
- Wheel/button zoom, pan/drag bounds, reset — unchanged.
- Prev/next (buttons + Arrow keys) move `currentIndex` across the **whole flat
  sequence**, wrapping the same way flat mode wraps today.
- After a move, if the new image's `tradeIndex` differs from the previous one,
  call `onTradeChange(tradeId, tradeIndex)`.
- Reset zoom/pan on every image change (already happens via the reset effect).

### `ImageZoomDialog.tsx` — multi-trade chrome (only when `tradeGroups` present)

- **Top-left overlay:** current group's `label` (calendar icon + date + name).
- **Counter chip:** `Image i/n · Trade k/m` where `i/n` is position within the
  current trade's images and `k/m` is trade position. In flat mode the existing
  plain `i / n` counter is kept.
- **Bottom thumbnail strip:** ported from immersive. Renders the *current trade's*
  images when that trade has 2+; clicking a thumb jumps `currentIndex` to that
  image within the current group. Horizontal scroll + left-align on phones,
  centered static strip on `sm+` (matches immersive).
- Dialog shell, `useSolidBackground`, phone `fullScreen` behavior — unchanged.

### Size guard

If `ImageZoomDialog.tsx` approaches the 500-line limit, extract the multi-trade
header + thumbnail strip into a sibling `imageZoom/ZoomTradeChrome.tsx`. Zoom/pan
logic stays in the main file. Decide during implementation based on actual line
count.

## Wiring

**No `TradeViewerContext` change, no mount-site change, no `setZoomedImage`
contract change.** The gallery renders its own `ImageZoomDialog`.

### `TradeGalleryDialog.tsx`

- **Delete:** immersive state (`immersiveMode`, `immersiveImageIndex`), the
  `currentImages` memo, the reset-index effect keyed on it, the immersive keyboard
  branch, the immersive overlay JSX (~lines 1343–1608), and the now-unused
  `Button` import.
- **Add local state** `const [multiZoomProp, setMultiZoomProp] = useState<ImageZoomProp | null>(null)`
  and render `<ImageZoomDialog open={!!multiZoomProp} imageProp={multiZoomProp}
  onClose={() => setMultiZoomProp(null)} zIndex={Z_INDEX.DIALOG_POPUP + 10} />`
  when set (self-contained, mirrors where immersive's overlay was mounted).
- **Build groups** from `effectiveTrades`, memoized: for each trade with ≥1
  non-pending image → `{ tradeId, label: "<date> — <name>", images: [{url, caption}] }`;
  trades with zero images are omitted from the group list. `onTradeChange` maps
  back by `tradeId` → `effectiveTrades` index (so omitted trades don't break the
  mapping).
- **Keep** the Slideshow header button and its phone overflow `MenuItem`; repoint
  their `onClick` to open the multi-trade zoom (retitle tooltip/label to "Browse
  trade images"). Visibility rule unchanged (`currentTrade?.images?.length > 0`).
- **Button entry:** open with `initialTradeIndex` = current trade's position in the
  group list, `selectetdImageIndex = 0`.
- **Image-click entry:** override `onZoomImage` in the `tradeOperations` passed to
  `TradeDetailExpanded` so an in-gallery image click builds the same multi-trade
  prop, with `initialTradeIndex` = current trade's group index and
  `selectetdImageIndex` = the clicked image's index (the `initialIndex` arg
  `TradeDetailExpanded` already passes, computed against the current trade's
  non-pending images — same filter/order as the group builder, so indices align).
- **`onTradeChange`:** `(tradeId) => { const i = effectiveTrades.findIndex(t => t.id === tradeId); if (i >= 0) setCurrentIndex(i); }`.

### Keyboard

The gallery owns Arrow-key handling via a `window` `keydown` listener (bubble
phase). `ImageZoomDialog` registers its own `window` listener in the **capture**
phase and calls `stopPropagation()`, so while the zoom is open the gallery's
bubble-phase handler never fires. This is the **already-proven** behavior today:
clicking a gallery image opens the (flat) zoom and arrows navigate the zoom, not
the gallery. No gallery keyboard change needed; verify empirically.

## Out of scope / untouched

`SharedTradeView`, `TradeFormDialog`, Orion chat, notes viewers,
`PerformanceCharts`, `EconomicEventsPage`, `SharedNotePage`, `TaskResultCard`,
`TradeViewerContext`, and all 9 gallery mount sites. **Nothing outside
`ImageZoomDialog.tsx`, the new `imageZoom/zoomModel.ts`, and
`TradeGalleryDialog.tsx` changes.** No rename, so existing `ImageZoomProp`
importers are untouched.

## Testing / verification

- `zoomModel.ts` pure helpers: Jest unit tests (flat + multi flatten, initial
  index clamping, group offsets, `isMultiTrade`).
- `tsc` clean; `npm run build` succeeds.
- Manual (via `/run` or dev server):
  1. Gallery → Slideshow button → zoom opens at current trade's first image;
     arrow past last image crosses into next trade; counter shows `Trade k/m`;
     zoom/pan works; closing lands the gallery on the browsed-to trade.
  2. Gallery → click an image → zoom opens at that image in multi-trade mode.
  3. Thumbnail strip appears only when current trade has 2+ images; clicking a
     thumb jumps within the trade.
  4. A flat-mode caller (e.g. Orion chart, shared trade) still opens a plain
     single-list zoom with the counter `i / n` and no trade chrome.
  5. Phone (≤600px): full-screen zoom, horizontal thumbnail scroll, no overflow.

## Risks

- **Two `ImageZoomDialog` instances at a mount** — the mount's sibling zoom (fed
  by its own `onZoomImage`) plus the gallery's own. Only one is ever open at a
  time; the gallery overrides `onZoomImage` locally so in-gallery clicks open the
  gallery's instance. No conflict, but confirm the gallery's zoom stacks above the
  gallery Dialog — hence the explicit `zIndex={Z_INDEX.DIALOG_POPUP + 10}` (matches
  immersive's old z-index; clears the gallery's action menu at `+1`).
- **Groups rebuild identity** — passing a fresh `tradeGroups` array each render
  would thrash the dialog's reset effect. Memoize `zoomGroups` in the gallery, and
  set `multiZoomProp` only on an explicit open action (button / image click), not
  on every render — so the prop identity is stable while the zoom is open.
- **Keyboard double-handling** while zoom is open over the gallery — addressed in
  the Keyboard section; verify empirically.

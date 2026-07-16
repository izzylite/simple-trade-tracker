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

## Chosen approach: flatten internally

`ImageZoomProp` gains an optional `tradeGroups` array. When present, the dialog
flattens all groups into one ordered list of images, each tagged with its
`tradeIndex`. Navigation stays a **single flat index** — exactly the model the
dialog already uses for flat mode. Trade boundaries fall out of the flattened
data rather than being tracked as separate state.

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
  selectedImageIndex: number;             // renamed from `selectetdImageIndex`
  allImages: string[];                    // legacy flat mode — unchanged for all existing callers
  useSolidBackground?: boolean;
  // Multi-trade mode. When present and non-empty, overrides `allImages`.
  tradeGroups?: ZoomTradeGroup[];
  initialTradeIndex?: number;             // which group `selectedImageIndex` indexes into
  onTradeChange?: (tradeId: string, tradeIndex: number) => void;
}
```

### `ImageZoomDialog.tsx` — internals

- On open / prop change, build a flat array:
  `{ url: string; caption?: string; tradeIndex: number; tradeId: string }[]`.
  - Flat mode: `allImages` → one implicit group, all `tradeIndex = 0`.
  - Multi-trade mode: concatenate `tradeGroups[*].images` in order.
- Keep a single `currentIndex` (flat) in state. Compute the initial flat index
  from `initialTradeIndex` + `selectedImageIndex` (multi) or `selectedImageIndex`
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

### `TradeViewerContext.tsx`

- Add `openZoomProp(prop: ImageZoomProp)` that writes the same `zoomedImages`
  state the existing flat `openImageZoom` writes. Keep `openImageZoom` for the
  legacy flat callers.
- The single `ImageZoomDialog` instance in `GlobalTradeViewer` renders whichever
  shape was set — no second dialog instance.

### `TradeGalleryDialog.tsx`

- **Delete:** immersive state (`immersiveMode`, `immersiveImageIndex`), the
  `currentImages` memo if now unused elsewhere, the immersive keyboard branch, the
  immersive overlay JSX (~lines 1343–1608), and the two immersive menu/button
  bodies' immersive-specific handlers.
- **Keep** the Slideshow header button and its phone overflow `MenuItem`, but
  repoint their `onClick` to open the multi-trade zoom (retitle tooltip/label to
  "Browse trade images"). Only shown when the current trade has ≥1 non-pending
  image (unchanged visibility rule).
- **Build groups** from `effectiveTrades`: for each trade, non-pending images →
  `{ tradeId, label: "<date> — <name>", images }`. Skip trades with zero images
  *for the flattened sequence* but keep the trade→flat mapping so `onTradeChange`
  can map back to `setCurrentIndex`.
- **Button entry:** open zoom with `initialTradeIndex` = current trade's position
  in the group list, `selectedImageIndex = 0`.
- **Image-click entry:** intercept `TradeDetailExpanded`'s zoom callback
  (`setZoomedImage`, wired through `onZoomImage`) so that inside the gallery it
  opens the multi-trade zoom starting at the clicked image's group + index,
  instead of the current flat single-trade zoom.
- **`onTradeChange`:** `(tradeId) => setCurrentIndex(effectiveTrades.findIndex(t => t.id === tradeId))`.
- The gallery's `setZoomedImage` prop type widens from
  `(url, allImages?, initialIndex?) => void` to also accept a full `ImageZoomProp`
  (either add an overload or a second `openZoomProp` prop). Prefer passing
  `openZoomProp` down explicitly for the multi-trade path and leaving
  `setZoomedImage` for any remaining flat needs.

### Keyboard

The gallery currently owns Arrow-key handling and had a special immersive branch.
After removal: the gallery keeps its own Arrow keys for paging trades / scrolling
when the zoom is closed. When the zoom dialog is open it owns Arrow keys (capture
phase, as it does today) and the gallery's handler must not double-fire. Confirm
the zoom dialog's `stopPropagation` + capture already prevents the gallery handler
from also running while zoom is open; if not, gate the gallery handler on the zoom
being closed.

## Out of scope / untouched (flat mode only)

`SharedTradeView`, `TradeFormDialog`, Orion chat (`ChatMessage`,
`HtmlMessageRenderer`, `TaskResultCard`), notes viewers, `PerformanceCharts`,
`EconomicEventsPage`, `SharedNotePage`. These only touch the mechanical rename
`selectetdImageIndex → selectedImageIndex` and must keep compiling (verified by
`tsc`). No multi-trade behavior added to them.

## Testing / verification

- `tsc` clean across all `ImageZoomProp` consumers after the rename.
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
- Existing `tagColors`/other unrelated coverage thresholds unaffected.

## Risks

- **`selectetdImageIndex` rename churn** — touches ~10 files. Mechanical; `tsc`
  catches misses. Could keep the typo to reduce churn, but the spec renames it
  since we're already editing the interface (low-risk, one pass).
- **Keyboard double-handling** while zoom is open over the gallery — addressed in
  the Keyboard section; verify empirically.
- **Groups rebuild identity** — passing a fresh `tradeGroups` array each render
  could thrash the reset effect. Memoize the groups in the gallery and key the
  reset effect on a stable identity (e.g. `open` + `initialTradeIndex` +
  `selectedImageIndex`), not array reference.

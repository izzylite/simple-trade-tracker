/**
 * Pure data model for ImageZoomDialog. Flattens either the legacy flat
 * `allImages` list or the multi-trade `tradeGroups` into one ordered list
 * keyed by a single flat index. Trade boundaries are derived from the
 * flattened data, not tracked as separate state.
 *
 * This is the ONLY unit-tested piece; the dialog/gallery are verified by
 * tsc + manual. `ImageZoomProp` lives here (re-exported from
 * ImageZoomDialog.tsx) so the type + its helpers share a module without an
 * ImageZoomDialog <-> zoomModel import cycle.
 */

export interface ZoomTradeGroup {
  tradeId: string;
  label: string;
  images: { url: string; caption?: string }[];
}

export interface ImageZoomProp {
  selectetdImageIndex: number;
  allImages: string[];
  /** Optional: use solid background for AI charts. */
  useSolidBackground?: boolean;
  /** Multi-trade mode. When present and non-empty, overrides `allImages`. */
  tradeGroups?: ZoomTradeGroup[];
  /** Which group `selectetdImageIndex` indexes into (multi-trade mode). */
  initialTradeIndex?: number;
  /** Fired when navigation crosses into a different trade group. */
  onTradeChange?: (tradeId: string, tradeIndex: number) => void;
}

export interface FlatZoomImage {
  url: string;
  caption?: string;
  tradeIndex: number;
  tradeId: string;
}

const clamp = (n: number, min: number, max: number): number =>
  Math.min(Math.max(n, min), max);

export const isMultiTrade = (p: ImageZoomProp): boolean =>
  Array.isArray(p.tradeGroups) && p.tradeGroups.length > 0;

export function flattenZoomInput(p: ImageZoomProp): FlatZoomImage[] {
  if (isMultiTrade(p)) {
    const out: FlatZoomImage[] = [];
    p.tradeGroups!.forEach((group, tradeIndex) => {
      group.images.forEach((img) => {
        out.push({
          url: img.url,
          caption: img.caption,
          tradeIndex,
          tradeId: group.tradeId,
        });
      });
    });
    return out;
  }
  return p.allImages.map((url) => ({
    url,
    caption: undefined,
    tradeIndex: 0,
    tradeId: '',
  }));
}

/** Flat start index of each group (multi mode). Flat mode => [0]. */
export function groupOffsets(p: ImageZoomProp): number[] {
  if (!isMultiTrade(p)) return [0];
  const offsets: number[] = [];
  let running = 0;
  p.tradeGroups!.forEach((group) => {
    offsets.push(running);
    running += group.images.length;
  });
  return offsets;
}

export function initialFlatIndex(p: ImageZoomProp): number {
  const total = flattenZoomInput(p).length;
  if (total === 0) return 0;

  if (isMultiTrade(p)) {
    const groups = p.tradeGroups!;
    const tradeIndex = clamp(p.initialTradeIndex ?? 0, 0, groups.length - 1);
    const offset = groupOffsets(p)[tradeIndex];
    const countInGroup = groups[tradeIndex].images.length;
    const localIndex = clamp(p.selectetdImageIndex ?? 0, 0, Math.max(0, countInGroup - 1));
    return clamp(offset + localIndex, 0, total - 1);
  }

  return clamp(p.selectetdImageIndex ?? 0, 0, total - 1);
}

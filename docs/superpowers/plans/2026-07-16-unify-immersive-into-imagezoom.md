# Unify Immersive Mode into ImageZoomDialog — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Delete the bespoke Immersive Mode overlay from `TradeGalleryDialog` and give `ImageZoomDialog` the ability to navigate across multiple trades' images, so there is one immersive image viewer instead of two.

**Architecture:** `ImageZoomProp` gains an optional `tradeGroups` array. The dialog flattens either the legacy flat `allImages` list or the multi-trade `tradeGroups` into a single ordered list keyed by a flat `currentIndex`; trade boundaries fall out of the flattened data. Pure flatten/index math lives in a new tested `imageZoom/zoomModel.ts`. The gallery renders its **own** `ImageZoomDialog` instance (self-contained, exactly where immersive's overlay lived) — so no mount site, context, or prop contract outside these three files changes.

**Tech Stack:** React 18, TypeScript (strict), MUI v7, Jest + React Testing Library (CRA/babel — tests are NOT type-checked), `date-fns`.

## Global Constraints

- TypeScript strict mode — no `any` leaks, no `setState` during render.
- Files max 500 lines; functions max ~50 lines; line length max 100 chars.
- **Keep the existing field name `selectetdImageIndex`** (typo). Do NOT rename it — no mount-site churn.
- Absolute imports from `src/` for cross-pillar; relative within a pillar.
- New helper lives in the calendar pillar; import it relatively from `ImageZoomDialog.tsx`.
- Elevation/design tokens: reuse existing `theme.palette.custom.radius.*`, `scrollbarStyles`, `TNUM`; do not invent shadows or inline hexes beyond the white-on-dark overlay tones already used by immersive (`alpha('#fff', x)`).
- Verify each task with `npx tsc --noEmit` before committing; final task also runs `npm run build`.
- `build/` and `coverage/` are committed artifacts that get dirtied by build/test — do NOT stage them in task commits (stage only the source files listed).

---

### Task 1: Pure zoom model — types + flatten/index helpers (TDD)

Create the pure, side-effect-free model the dialog will consume. This is the only unit-testable logic; the dialog and gallery are verified by `tsc`/build/manual.

**Files:**
- Create: `src/features/calendar/components/imageZoom/zoomModel.ts`
- Test: `src/features/calendar/components/imageZoom/__tests__/zoomModel.test.ts`

**Interfaces:**
- Produces:
  - `interface ZoomTradeGroup { tradeId: string; label: string; images: { url: string; caption?: string }[] }`
  - `interface ImageZoomProp { selectetdImageIndex: number; allImages: string[]; useSolidBackground?: boolean; tradeGroups?: ZoomTradeGroup[]; initialTradeIndex?: number; onTradeChange?: (tradeId: string, tradeIndex: number) => void }`
  - `interface FlatZoomImage { url: string; caption?: string; tradeIndex: number; tradeId: string }`
  - `isMultiTrade(p: ImageZoomProp): boolean`
  - `flattenZoomInput(p: ImageZoomProp): FlatZoomImage[]`
  - `groupOffsets(p: ImageZoomProp): number[]`
  - `initialFlatIndex(p: ImageZoomProp): number`

- [ ] **Step 1: Write the failing tests**

Create `src/features/calendar/components/imageZoom/__tests__/zoomModel.test.ts`:

```ts
import {
  ImageZoomProp,
  isMultiTrade,
  flattenZoomInput,
  groupOffsets,
  initialFlatIndex,
} from '../zoomModel';

const flat: ImageZoomProp = {
  selectetdImageIndex: 1,
  allImages: ['a.png', 'b.png', 'c.png'],
};

const multi: ImageZoomProp = {
  selectetdImageIndex: 0,
  allImages: [],
  tradeGroups: [
    { tradeId: 't1', label: 'Trade 1', images: [{ url: 'a1' }, { url: 'a2', caption: 'cap' }] },
    { tradeId: 't2', label: 'Trade 2', images: [{ url: 'b1' }] },
  ],
  initialTradeIndex: 1,
};

describe('zoomModel', () => {
  it('isMultiTrade is false in flat mode, true when tradeGroups present', () => {
    expect(isMultiTrade(flat)).toBe(false);
    expect(isMultiTrade(multi)).toBe(true);
    expect(isMultiTrade({ ...flat, tradeGroups: [] })).toBe(false);
  });

  it('flattens flat mode into one implicit group with tradeIndex 0', () => {
    const list = flattenZoomInput(flat);
    expect(list).toHaveLength(3);
    expect(list[0]).toEqual({ url: 'a.png', caption: undefined, tradeIndex: 0, tradeId: '' });
    expect(list[2].url).toBe('c.png');
  });

  it('flattens multi mode preserving order, tradeIndex, tradeId, caption', () => {
    const list = flattenZoomInput(multi);
    expect(list).toHaveLength(3);
    expect(list[0]).toEqual({ url: 'a1', caption: undefined, tradeIndex: 0, tradeId: 't1' });
    expect(list[1]).toEqual({ url: 'a2', caption: 'cap', tradeIndex: 0, tradeId: 't1' });
    expect(list[2]).toEqual({ url: 'b1', caption: undefined, tradeIndex: 1, tradeId: 't2' });
  });

  it('groupOffsets gives the flat start index of each group', () => {
    expect(groupOffsets(flat)).toEqual([0]);
    expect(groupOffsets(multi)).toEqual([0, 2]);
  });

  it('initialFlatIndex clamps flat selectetdImageIndex into range', () => {
    expect(initialFlatIndex(flat)).toBe(1);
    expect(initialFlatIndex({ ...flat, selectetdImageIndex: 99 })).toBe(2);
    expect(initialFlatIndex({ ...flat, selectetdImageIndex: -3 })).toBe(0);
    expect(initialFlatIndex({ selectetdImageIndex: 0, allImages: [] })).toBe(0);
  });

  it('initialFlatIndex maps initialTradeIndex + selectetdImageIndex in multi mode', () => {
    // group 1 starts at flat offset 2, selectetdImageIndex 0 => 2
    expect(initialFlatIndex(multi)).toBe(2);
    // group 0, image 1 => 1
    expect(initialFlatIndex({ ...multi, initialTradeIndex: 0, selectetdImageIndex: 1 })).toBe(1);
    // out-of-range image index clamps within the group
    expect(initialFlatIndex({ ...multi, initialTradeIndex: 0, selectetdImageIndex: 9 })).toBe(1);
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx jest src/features/calendar/components/imageZoom/__tests__/zoomModel.test.ts`
Expected: FAIL — `Cannot find module '../zoomModel'`.

- [ ] **Step 3: Implement `zoomModel.ts`**

Create `src/features/calendar/components/imageZoom/zoomModel.ts`:

```ts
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
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `npx jest src/features/calendar/components/imageZoom/__tests__/zoomModel.test.ts`
Expected: PASS — all 6 tests green.

- [ ] **Step 5: Typecheck**

Run: `npx tsc --noEmit`
Expected: no new errors (pre-existing errors, if any, unchanged).

- [ ] **Step 6: Commit**

```bash
git add src/features/calendar/components/imageZoom/zoomModel.ts src/features/calendar/components/imageZoom/__tests__/zoomModel.test.ts
git commit -m "feat(calendar): pure zoom model for multi-trade ImageZoomDialog"
```

---

### Task 2: Rewrite `ImageZoomDialog` to consume the flat model + multi-trade chrome

Replace the derived-state / render-time `setState` bug with a clean flat-index model, add the multi-trade header/counter/thumbnail chrome, fire `onTradeChange` on boundary crossings, and add a `zIndex` override prop. Re-export the types from the dialog so existing importers are untouched.

**Files:**
- Modify (rewrite): `src/features/calendar/components/ImageZoomDialog.tsx`

**Interfaces:**
- Consumes: `zoomModel.ts` — `ImageZoomProp`, `ZoomTradeGroup`, `FlatZoomImage`, `isMultiTrade`, `flattenZoomInput`, `groupOffsets`, `initialFlatIndex` (from Task 1).
- Produces (unchanged public surface for importers):
  - default export `ImageZoomDialog`
  - `export type { ImageZoomProp, ZoomTradeGroup } from './imageZoom/zoomModel'`
  - Props: `{ open: boolean; onClose: () => void; imageProp: ImageZoomProp; zIndex?: number }`

- [ ] **Step 1: Replace the file contents**

Overwrite `src/features/calendar/components/ImageZoomDialog.tsx` with:

```tsx
import React, { useState, useRef, useEffect, useCallback, useMemo } from 'react';
import {
  Dialog,
  Box,
  IconButton,
  Chip,
  Typography,
  useTheme,
  alpha,
} from '@mui/material';
import {
  Close as CloseIcon,
  ZoomIn as ZoomInIcon,
  RestartAlt as RestartAltIcon,
  ArrowBackIos as ArrowBackIcon,
  ArrowForwardIos as ArrowForwardIcon,
  CalendarToday as CalendarIcon,
} from '@mui/icons-material';
import { scrollbarStyles } from 'styles/scrollbarStyles';
import { Z_INDEX } from 'styles/zIndex';
import { TNUM } from 'styles/designTokens';
import { useFullScreenDialog } from 'components/common/useFullScreenDialog';
import {
  ImageZoomProp,
  isMultiTrade,
  flattenZoomInput,
  groupOffsets,
  initialFlatIndex,
} from './imageZoom/zoomModel';

export type { ImageZoomProp, ZoomTradeGroup, FlatZoomImage } from './imageZoom/zoomModel';

interface ImageZoomDialogProps {
  open: boolean;
  onClose: () => void;
  imageProp: ImageZoomProp;
  /** Override stacking context — e.g. when rendered inside another dialog. */
  zIndex?: number;
}

const ImageZoomDialog: React.FC<ImageZoomDialogProps> = ({
  open,
  onClose,
  imageProp,
  zIndex,
}) => {
  const theme = useTheme();
  const { fullScreen, fullScreenPaperSx } = useFullScreenDialog();

  const multi = isMultiTrade(imageProp);
  const flat = useMemo(() => flattenZoomInput(imageProp), [imageProp]);
  const offsets = useMemo(() => groupOffsets(imageProp), [imageProp]);

  const [currentIndex, setCurrentIndex] = useState(() => initialFlatIndex(imageProp));
  const prevTradeIndexRef = useRef<number>(
    flat[initialFlatIndex(imageProp)]?.tradeIndex ?? 0
  );

  const [scale, setScale] = useState(1);
  const [position, setPosition] = useState({ x: 0, y: 0 });
  const [isDragging, setIsDragging] = useState(false);
  const [dragStart, setDragStart] = useState({ x: 0, y: 0 });
  const imageRef = useRef<HTMLImageElement>(null);
  const containerRef = useRef<HTMLDivElement>(null);

  const resetZoom = useCallback(() => {
    setScale(1);
    setPosition({ x: 0, y: 0 });
  }, []);

  // Reset the flat index when a NEW prop is supplied (dialog re-opened with
  // different images). Keyed on prop identity — callers hold the prop in
  // state, so this only fires on an actual open/change, not every render.
  useEffect(() => {
    const idx = initialFlatIndex(imageProp);
    setCurrentIndex(idx);
    prevTradeIndexRef.current = flat[idx]?.tradeIndex ?? 0;
  }, [imageProp, flat]);

  // Reset zoom/pan whenever the shown image changes.
  useEffect(() => {
    resetZoom();
  }, [currentIndex, resetZoom]);

  const current = flat[currentIndex];
  const currentImageUrl = current?.url;

  // Auto-detect QuickChart (AI-generated) charts to force a solid backdrop.
  const isAIChart = currentImageUrl?.includes('quickchart.io');
  const useSolidBackground = imageProp?.useSolidBackground ?? isAIChart;

  const goTo = useCallback(
    (nextIndex: number) => {
      if (flat.length === 0) return;
      const wrapped = ((nextIndex % flat.length) + flat.length) % flat.length;
      setCurrentIndex(wrapped);
      const nextTradeIndex = flat[wrapped]?.tradeIndex ?? 0;
      if (nextTradeIndex !== prevTradeIndexRef.current) {
        prevTradeIndexRef.current = nextTradeIndex;
        imageProp.onTradeChange?.(flat[wrapped].tradeId, nextTradeIndex);
      }
    },
    [flat, imageProp]
  );

  const navigateNext = useCallback(() => {
    if (flat.length > 1) goTo(currentIndex + 1);
  }, [goTo, currentIndex, flat.length]);

  const navigatePrevious = useCallback(() => {
    if (flat.length > 1) goTo(currentIndex - 1);
  }, [goTo, currentIndex, flat.length]);

  const handleWheel = (e: React.WheelEvent) => {
    e.preventDefault();
    const newScale = e.deltaY > 0
      ? Math.max(1, scale - 0.1)
      : Math.min(3, scale + 0.1);
    setScale(newScale);
  };

  const handleMouseDown = (e: React.MouseEvent) => {
    if (scale > 1) {
      e.preventDefault();
      setIsDragging(true);
      setDragStart({ x: e.clientX - position.x, y: e.clientY - position.y });
    }
  };

  const handleMouseMove = (e: React.MouseEvent) => {
    if (!isDragging || scale <= 1) return;
    e.preventDefault();
    const newX = e.clientX - dragStart.x;
    const newY = e.clientY - dragStart.y;
    if (imageRef.current) {
      const imageRect = imageRef.current.getBoundingClientRect();
      const maxX = (imageRect.width * (scale - 1)) / 2;
      const maxY = (imageRect.height * (scale - 1)) / 2;
      setPosition({
        x: Math.min(Math.max(-maxX, newX), maxX),
        y: Math.min(Math.max(-maxY, newY), maxY),
      });
    }
  };

  const handleMouseUp = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  const handleMouseLeave = (e: React.MouseEvent) => {
    e.preventDefault();
    setIsDragging(false);
  };

  // Keyboard navigation (capture phase + stopPropagation so a parent dialog's
  // own arrow handler does not also fire while this zoom is open).
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!open) return;
      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        e.stopPropagation();
        navigatePrevious();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        e.stopPropagation();
        navigateNext();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        e.stopPropagation();
        onClose();
      }
    };
    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [open, navigatePrevious, navigateNext, onClose]);

  useEffect(() => {
    const handleGlobalMouseUp = () => setIsDragging(false);
    document.addEventListener('mouseup', handleGlobalMouseUp);
    return () => document.removeEventListener('mouseup', handleGlobalMouseUp);
  }, []);

  // Multi-trade derived position for the counter + thumbnail strip.
  const tradeIndex = current?.tradeIndex ?? 0;
  const currentGroup = multi ? imageProp.tradeGroups![tradeIndex] : undefined;
  const localIndex = multi ? currentIndex - (offsets[tradeIndex] ?? 0) : currentIndex;
  const localCount = currentGroup?.images.length ?? flat.length;

  const overlayChipSx = {
    backgroundColor: alpha('#fff', 0.15),
    color: '#fff',
    fontWeight: 600,
    fontSize: '0.8rem',
    fontFeatureSettings: TNUM,
    borderRadius: `${theme.palette.custom.radius.md}px`,
  };

  return (
    <Dialog
      open={open}
      onClose={onClose}
      maxWidth="md"
      fullWidth
      fullScreen={fullScreen}
      sx={{ zIndex: zIndex ?? Z_INDEX.DIALOG_POPUP }}
      PaperProps={{
        sx: {
          boxShadow: 'none',
          backgroundColor: useSolidBackground
            ? theme.palette.background.paper
            : 'transparent',
          overflow: 'hidden',
          maxWidth: '80%',
          borderRadius: useSolidBackground ? 2 : 0,
          '& .MuiDialogContent-root': { ...scrollbarStyles(theme) },
          ...fullScreenPaperSx,
        },
      }}
    >
      {flat.length > 0 && (
        <>
          {/* Multi-trade header: date + name of the current trade. */}
          {multi && currentGroup && (
            <Box
              sx={{
                position: 'absolute',
                top: 16,
                left: 16,
                display: 'flex',
                alignItems: 'center',
                gap: 1,
                px: 1.25,
                py: 0.75,
                borderRadius: `${theme.palette.custom.radius.md}px`,
                backgroundColor: 'rgba(0, 0, 0, 0.5)',
                color: '#fff',
                maxWidth: 'calc(100% - 120px)',
                zIndex: 1200,
              }}
            >
              <CalendarIcon sx={{ fontSize: 16 }} />
              <Typography
                sx={{
                  fontSize: '0.85rem',
                  fontWeight: 600,
                  whiteSpace: 'nowrap',
                  overflow: 'hidden',
                  textOverflow: 'ellipsis',
                }}
              >
                {currentGroup.label}
              </Typography>
            </Box>
          )}

          {/* Navigation buttons */}
          {flat.length > 1 && (
            <>
              <Box
                sx={{
                  position: 'absolute',
                  left: 16,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 1200,
                }}
              >
                <IconButton
                  onClick={navigatePrevious}
                  sx={{
                    color: 'white',
                    backgroundColor: 'rgba(0, 0, 0, 0.5)',
                    '&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.7)' },
                  }}
                >
                  <ArrowBackIcon />
                </IconButton>
              </Box>
              <Box
                sx={{
                  position: 'absolute',
                  right: 16,
                  top: '50%',
                  transform: 'translateY(-50%)',
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'center',
                  zIndex: 1200,
                }}
              >
                <IconButton
                  onClick={navigateNext}
                  sx={{
                    color: 'white',
                    backgroundColor: 'rgba(0, 0, 0, 0.5)',
                    '&:hover': { backgroundColor: 'rgba(0, 0, 0, 0.7)' },
                  }}
                >
                  <ArrowForwardIcon />
                </IconButton>
              </Box>
            </>
          )}

          {/* Counter chip */}
          {flat.length > 1 && (
            <Box
              sx={{
                position: 'absolute',
                bottom: multi && localCount > 1 ? 72 : 16,
                left: '50%',
                transform: 'translateX(-50%)',
                backgroundColor: 'rgba(0, 0, 0, 0.5)',
                color: 'white',
                borderRadius: 1,
                px: 1.5,
                py: 0.5,
                fontSize: '0.875rem',
                fontWeight: 500,
                fontFeatureSettings: TNUM,
                zIndex: 1200,
              }}
            >
              {multi
                ? `${localIndex + 1}/${localCount} · Trade ${tradeIndex + 1}/${imageProp.tradeGroups!.length}`
                : `${currentIndex + 1} / ${flat.length}`}
            </Box>
          )}

          <Box
            ref={containerRef}
            sx={{
              position: 'relative',
              width: '100%',
              height: { xs: '100%', sm: '80vh' },
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'center',
              overflow: 'hidden',
              cursor: scale > 1 ? 'grab' : 'default',
              backgroundColor: useSolidBackground
                ? theme.palette.background.default
                : 'transparent',
              padding: useSolidBackground ? 2 : 0,
              '&:active': { cursor: scale > 1 ? 'grabbing' : 'default' },
            }}
            onWheel={handleWheel}
            onMouseDown={handleMouseDown}
            onMouseMove={handleMouseMove}
            onMouseUp={handleMouseUp}
            onMouseLeave={handleMouseLeave}
          >
            <Box
              sx={{
                position: 'relative',
                transform: `scale(${scale}) translate(${position.x}px, ${position.y}px)`,
                transition: isDragging ? 'none' : 'transform 0.1s ease-out',
              }}
            >
              <img
                ref={imageRef}
                src={currentImageUrl}
                alt={current?.caption || `Image ${currentIndex + 1} of ${flat.length}`}
                style={{
                  maxWidth: '100%',
                  maxHeight: '100%',
                  objectFit: 'contain',
                  userSelect: 'none',
                  pointerEvents: 'none',
                }}
              />
            </Box>

            {/* Controls */}
            <Box
              sx={{
                position: 'absolute',
                top: 16,
                right: 16,
                display: 'flex',
                gap: 1,
                backgroundColor: 'rgba(0, 0, 0, 0.5)',
                borderRadius: 1,
                p: 0.5,
                zIndex: 1200,
              }}
            >
              <IconButton
                onClick={() => setScale(Math.max(1, scale - 0.1))}
                disabled={scale <= 1}
                sx={{ color: 'white', '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.1)' } }}
              >
                <ZoomInIcon sx={{ transform: 'rotate(45deg)' }} />
              </IconButton>
              <IconButton
                onClick={() => setScale(Math.min(3, scale + 0.1))}
                disabled={scale >= 3}
                sx={{ color: 'white', '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.1)' } }}
              >
                <ZoomInIcon />
              </IconButton>
              <IconButton
                onClick={resetZoom}
                disabled={scale === 1}
                sx={{ color: 'white', '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.1)' } }}
              >
                <RestartAltIcon />
              </IconButton>
              <IconButton
                onClick={onClose}
                sx={{ color: 'white', '&:hover': { backgroundColor: 'rgba(255, 255, 255, 0.1)' } }}
              >
                <CloseIcon />
              </IconButton>
            </Box>
          </Box>

          {/* Multi-trade thumbnail strip — current trade's images, 2+ only. */}
          {multi && currentGroup && localCount > 1 && (
            <Box
              sx={{
                position: 'absolute',
                bottom: 0,
                left: 0,
                right: 0,
                display: 'flex',
                justifyContent: { xs: 'flex-start', sm: 'center' },
                overflowX: { xs: 'auto', sm: 'visible' },
                gap: 1,
                px: 3,
                pt: 3,
                pb: 2,
                background: 'linear-gradient(to top, rgba(0,0,0,0.7), transparent)',
                zIndex: 1200,
                ...scrollbarStyles(theme),
              }}
            >
              {currentGroup.images.map((img, idx) => (
                <Box
                  key={`${currentGroup.tradeId}-${idx}`}
                  component="img"
                  src={img.url}
                  alt={img.caption || `Thumbnail ${idx + 1}`}
                  onClick={() => goTo((offsets[tradeIndex] ?? 0) + idx)}
                  sx={{
                    width: 56,
                    height: 40,
                    flexShrink: 0,
                    objectFit: 'cover',
                    borderRadius: `${theme.palette.custom.radius.xs}px`,
                    cursor: 'pointer',
                    border: idx === localIndex ? '2px solid #fff' : '2px solid transparent',
                    opacity: idx === localIndex ? 1 : 0.5,
                    transition: `all 0.2s ${theme.palette.custom.easing.smooth}`,
                    '&:hover': { opacity: 0.8 },
                  }}
                />
              ))}
            </Box>
          )}
        </>
      )}
    </Dialog>
  );
};

export default ImageZoomDialog;
```

- [ ] **Step 2: Typecheck**

Run: `npx tsc --noEmit`
Expected: no new errors. In particular every existing `import ... { ImageZoomProp } from '.../ImageZoomDialog'` still resolves (re-exported), and every existing caller that builds `{ selectetdImageIndex, allImages }` still matches.

- [ ] **Step 3: Run the model tests (still green)**

Run: `npx jest src/features/calendar/components/imageZoom`
Expected: PASS.

- [ ] **Step 4: Commit**

```bash
git add src/features/calendar/components/ImageZoomDialog.tsx
git commit -m "feat(calendar): ImageZoomDialog consumes flat model + multi-trade chrome"
```

---

### Task 3: Gallery — delete immersive, render self-contained multi-trade zoom

Remove the bespoke immersive overlay and wire the Slideshow button + in-gallery image clicks to open the gallery's own `ImageZoomDialog` in multi-trade mode. Crossing a trade boundary moves the gallery's current trade.

**Files:**
- Modify: `src/features/calendar/components/TradeGalleryDialog.tsx`

**Interfaces:**
- Consumes: `ImageZoomDialog` (default) + `ImageZoomProp`, `ZoomTradeGroup` (from Task 2, via `./ImageZoomDialog`).
- Existing gallery state used: `effectiveTrades: Trade[]`, `currentTrade: Trade | null`, `safeCurrentIndex`, `setCurrentIndex`, `theme`, `format` (date-fns), `Z_INDEX`.

- [ ] **Step 1: Add imports**

In `src/features/calendar/components/TradeGalleryDialog.tsx`, add to the import block (after the `TradeDetailExpanded` import on line 33):

```tsx
import ImageZoomDialog, { ImageZoomProp, ZoomTradeGroup } from './ImageZoomDialog';
```

- [ ] **Step 2: Remove the unused `Button` import**

In the `@mui/material` import block (lines 2–17), delete the `Button,` line. (`Chip`, `alpha`, `Typography`, `CalendarIcon`, `SAFE_AREA_TOP` remain — they are still used by the header. `SlideshowIcon` remains — the button stays.)

- [ ] **Step 3: Replace immersive state with multi-zoom state**

Find (lines ~479–481):

```tsx
  // Immersive mode state
  const [immersiveMode, setImmersiveMode] = useState(false);
  const [immersiveImageIndex, setImmersiveImageIndex] = useState(0);
```

Replace with:

```tsx
  // Multi-trade image zoom — the gallery renders its own ImageZoomDialog
  // (self-contained, as immersive was) so this works at every mount site.
  const [multiZoomProp, setMultiZoomProp] = useState<ImageZoomProp | null>(null);
```

- [ ] **Step 4: Delete the `currentImages` memo and its reset effect**

Find and delete (lines ~640–649):

```tsx
  // Get current trade's images for immersive mode
  const currentImages = useMemo(() => {
    if (!currentTrade?.images) return [];
    return currentTrade.images.filter(img => !img.pending);
  }, [currentTrade?.images]);

  // Reset immersive image index when trade changes
  useEffect(() => {
    setImmersiveImageIndex(0);
  }, [safeCurrentIndex]);
```

- [ ] **Step 5: Simplify the keyboard effect (drop the immersive branch)**

Find the `handleKeyDown` effect (lines ~651–706). Replace the whole effect body so it no longer references immersive. New version:

```tsx
  // Handle keyboard navigation. When the multi-trade zoom is open it owns
  // arrow/escape via its own capture-phase listener + stopPropagation, so
  // this bubble-phase handler stays dormant behind it.
  useEffect(() => {
    const handleKeyDown = (e: KeyboardEvent) => {
      if (!open) return;

      if (e.key === 'ArrowLeft') {
        e.preventDefault();
        navigatePrevious();
      } else if (e.key === 'ArrowRight') {
        e.preventDefault();
        navigateNext();
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        scrollUp();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        scrollDown();
      } else if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };

    window.addEventListener('keydown', handleKeyDown);
    return () => {
      window.removeEventListener('keydown', handleKeyDown);
    };
  }, [open, navigatePrevious, navigateNext, scrollUp, scrollDown, onClose]);
```

- [ ] **Step 6: Add the group builder + open helpers**

Immediately after the keyboard effect from Step 5 (and after `navigatePrevious`/`navigateNext`/`scrollUp`/`scrollDown` are defined earlier in the component — they are, around lines 595–638), add:

```tsx
  // Build multi-trade zoom groups from the loaded trades (non-pending images
  // only; trades with no images are omitted from the sequence).
  const zoomGroups = useMemo<ZoomTradeGroup[]>(() => {
    return effectiveTrades
      .map((t) => ({
        tradeId: t.id,
        label: `${format(new Date(t.trade_date), 'MMM d, yyyy')}${t.name ? ` — ${t.name}` : ''}`,
        images: (t.images || [])
          .filter((img) => !img.pending)
          .map((img) => ({ url: img.url, caption: img.caption })),
      }))
      .filter((g) => g.images.length > 0);
  }, [effectiveTrades]);

  const openMultiTradeZoom = useCallback(
    (selectedImageIndex: number) => {
      if (zoomGroups.length === 0) return;
      const tradeIndex = Math.max(
        0,
        zoomGroups.findIndex((g) => g.tradeId === currentTrade?.id)
      );
      setMultiZoomProp({
        selectetdImageIndex: selectedImageIndex,
        allImages: [],
        tradeGroups: zoomGroups,
        initialTradeIndex: tradeIndex,
        onTradeChange: (tradeId) => {
          const idx = effectiveTrades.findIndex((t) => t.id === tradeId);
          if (idx >= 0) setCurrentIndex(idx);
        },
      });
    },
    [zoomGroups, currentTrade?.id, effectiveTrades]
  );
```

- [ ] **Step 7: Override `onZoomImage` for in-gallery image clicks**

Find where the gallery renders `TradeDetailExpanded` (lines ~1223–1232):

```tsx
            <TradeDetailExpanded
              tradeData={currentTrade}
              isExpanded={true}
              animate={false}
              trades={trades}
              tradeOperations={{
                ...tradeOperations,
                onOpenGalleryMode: undefined
              }}
            />
```

Replace the `tradeOperations` object with one that routes image zoom through the multi-trade opener:

```tsx
            <TradeDetailExpanded
              tradeData={currentTrade}
              isExpanded={true}
              animate={false}
              trades={trades}
              tradeOperations={{
                ...tradeOperations,
                onOpenGalleryMode: undefined,
                // In-gallery image clicks open the gallery's own multi-trade
                // zoom (initialIndex is the clicked image's position within
                // the current trade's non-pending images).
                onZoomImage: (_url, _allImages, initialIndex) =>
                  openMultiTradeZoom(initialIndex ?? 0),
              }}
            />
```

- [ ] **Step 8: Repoint the Slideshow button (desktop cluster)**

Find the desktop immersive button (lines ~906–926). Replace its `Tooltip` title and `IconButton` `onClick`:

```tsx
          {/* Browse trade images — opens the multi-trade zoom viewer */}
          {!isInitialLoading && currentTrade?.images &&
            currentTrade.images.length > 0 && (
            <Tooltip
              title="Browse trade images"
              slotProps={{
                popper: { sx: { zIndex: Z_INDEX.TOOLTIP } }
              }}
            >
              <IconButton
                size="small"
                onClick={() => openMultiTradeZoom(0)}
                sx={actionBtnSx}
              >
                <SlideshowIcon sx={{ fontSize: 20 }} />
              </IconButton>
            </Tooltip>
          )}
```

- [ ] **Step 9: Repoint the Slideshow menu item (phone overflow)**

Find the phone overflow `MenuItem` (lines ~1006–1021). Replace its `onClick` + label:

```tsx
            {!isInitialLoading && currentTrade?.images &&
              currentTrade.images.length > 0 && (
              <MenuItem
                onClick={() => {
                  closeActionMenu();
                  openMultiTradeZoom(0);
                }}
                sx={{ minHeight: 44 }}
              >
                <ListItemIcon>
                  <SlideshowIcon sx={{ fontSize: 20 }} />
                </ListItemIcon>
                <ListItemText>Browse trade images</ListItemText>
              </MenuItem>
            )}
```

- [ ] **Step 10: Delete the immersive overlay JSX and render the zoom dialog**

Find the immersive overlay block (lines ~1343–1608) — the entire:

```tsx
      {/* Immersive Mode Overlay */}
      {immersiveMode && currentTrade && currentImages.length > 0 && (
        <Box
          sx={{
            position: 'fixed',
            ...
          }}
        >
          ...
        </Box>
      )}
```

Replace the whole block with:

```tsx
      {/* Multi-trade image zoom (replaces the old immersive overlay).
          Rendered here so it stacks above the gallery; zIndex clears the
          gallery's action menu (DIALOG_POPUP + 1). */}
      {multiZoomProp && (
        <ImageZoomDialog
          open={!!multiZoomProp}
          onClose={() => setMultiZoomProp(null)}
          imageProp={multiZoomProp}
          zIndex={Z_INDEX.DIALOG_POPUP + 10}
        />
      )}
```

- [ ] **Step 11: Close the zoom when the gallery closes or the trade set empties**

Find the existing "Clear panel state whenever the dialog closes" effect (lines ~505–513) and add a `setMultiZoomProp(null)` line inside the `if (!open)` block:

```tsx
  useEffect(() => {
    if (!open) {
      setViewerOpen(false);
      setViewerNote(null);
      setViewerNoteId(null);
      setViewerLoading(false);
      setEventsOpen(false);
      setMultiZoomProp(null);
    }
  }, [open]);
```

- [ ] **Step 12: Typecheck and fix any unused-symbol errors**

Run: `npx tsc --noEmit`
Expected: no errors. If `tsc` reports an unused import (e.g. `SAFE_AREA_TOP`, `alpha`, `Chip`, `CalendarIcon`, `Typography` — all should still be used by the header, but confirm), remove only the genuinely-unused ones. Do NOT remove anything still referenced.

- [ ] **Step 13: Lint the changed file**

Run: `npx eslint src/features/calendar/components/TradeGalleryDialog.tsx src/features/calendar/components/ImageZoomDialog.tsx`
Expected: no new errors (exhaustive-deps included — the `openMultiTradeZoom`/effect deps above are complete).

- [ ] **Step 14: Full build**

Run: `npm run build`
Expected: build succeeds (this is the real regression gate for the whole `ImageZoomProp` consumer graph). Note: `build/` output will change — do NOT stage `build/`.

- [ ] **Step 15: Commit**

```bash
git add src/features/calendar/components/TradeGalleryDialog.tsx
git commit -m "feat(calendar): replace immersive mode with multi-trade ImageZoomDialog"
```

---

### Task 4: Manual verification + finish

The changes are UI behavior over drag/zoom overlays — exercise them in the running app.

**Files:** none (verification only).

- [ ] **Step 1: Start the app**

Run: `npm start` (or use the `/run` skill). Open a calendar with several trades that have images.

- [ ] **Step 2: Verify the button entry + cross-trade nav**

Open a trade in the gallery → click the Slideshow ("Browse trade images") button. Expected:
- Zoom opens on the current trade's first image.
- Header shows the trade date/name; counter shows `1/N · Trade k/m`.
- Wheel/buttons zoom (1×–3×); drag pans when zoomed.
- Arrow-right past the last image of the trade crosses into the next trade; header + counter update.
- Close the zoom → the gallery is now on the trade you browsed to.

- [ ] **Step 3: Verify the image-click entry**

In the gallery trade detail, click a trade image. Expected: zoom opens at that image in multi-trade mode (same chrome as Step 2).

- [ ] **Step 4: Verify the thumbnail strip**

On a trade with 2+ images: the bottom thumbnail strip shows that trade's images; clicking a thumb jumps to it. On a trade with 1 image: no strip.

- [ ] **Step 5: Verify flat mode is unregressed**

Open a flat-mode caller (Orion chart in chat, or a shared trade view) → image zoom opens as a plain single-list viewer with `i / n` counter, no trade header/thumbnail chrome, zoom/pan working.

- [ ] **Step 6: Verify phone layout (≤600px)**

Resize to ~375px: zoom is full-screen; thumbnail strip scrolls horizontally; no horizontal page overflow; the phone overflow menu's "Browse trade images" item opens the zoom.

- [ ] **Step 7: Confirm no leftover immersive references**

Run: `git grep -n immersive -- src/`
Expected: no matches (all immersive code removed).

---

## Self-Review

**Spec coverage:**
- Flatten-internally approach → Task 1 (`zoomModel.ts`) + Task 2 (dialog consumes it). ✓
- Both entry points (button + image click) → Task 3 Steps 7–9. ✓
- Gallery sync via `onTradeChange` → Task 3 Step 6 (`onTradeChange` → `setCurrentIndex`). ✓
- Thumbnail strip ported → Task 2 Step 1 (thumbnail block). ✓
- Loaded-trades-only → `zoomGroups` built from `effectiveTrades`, no lazy-fetch coupling. ✓
- Self-contained zoom, no mount/context/contract change → Task 3 Step 10. ✓
- Keep `selectetdImageIndex` (no rename) → used verbatim in Tasks 1–3. ✓
- Fix render-time `setState` bug → Task 2 (effect-based reset, no `setImageData` in render). ✓
- `zIndex` override to stack above gallery → Task 2 prop + Task 3 Step 10. ✓
- Size guard: post-Task-2 `ImageZoomDialog.tsx` is ~430 lines (was 413) — under 500, no extraction needed. Re-check actual count after Step 1; extract chrome to `imageZoom/ZoomTradeChrome.tsx` only if it exceeds 500. ✓

**Placeholder scan:** No TBD/TODO; every code step shows full code; commands have expected output. ✓

**Type consistency:** `selectetdImageIndex` (typo kept) used consistently across all tasks. Helper names (`flattenZoomInput`, `groupOffsets`, `initialFlatIndex`, `isMultiTrade`) match between Task 1 definition and Task 2 consumption. `ZoomTradeGroup` shape (`tradeId`/`label`/`images:{url,caption?}[]`) matches between Task 1, Task 2 chrome, and Task 3 builder. `onTradeChange(tradeId, tradeIndex)` signature consistent. ✓

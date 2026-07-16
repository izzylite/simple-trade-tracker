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

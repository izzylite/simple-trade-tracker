import React, { useRef, useState, useLayoutEffect } from 'react';
import { Box, useTheme } from '@mui/material';
import Shimmer from 'components/Shimmer';

interface ThumbnailImageProps {
  url: string;
  alt: string;
  active: boolean;
  onClick: () => void;
}

const THUMB_W = 56;
const THUMB_H = 40;

/**
 * A single thumbnail in the multi-trade zoom strip. Shows a shimmer
 * placeholder while its image loads and cross-fades the image in on load,
 * so switching to a new trade animates in gracefully instead of the images
 * popping in one by one. The strip keys thumbnails by trade id, so crossing
 * into a new trade remounts these and re-triggers the shimmer; revisiting a
 * trade whose images are cached resolves instantly (the layout-effect
 * `complete` check catches images already loaded before onLoad could fire).
 */
const ThumbnailImage: React.FC<ThumbnailImageProps> = ({
  url,
  alt,
  active,
  onClick,
}) => {
  const theme = useTheme();
  const imgRef = useRef<HTMLImageElement>(null);
  const [loaded, setLoaded] = useState(false);
  const radius = `${theme.palette.custom.radius.xs}px`;

  // Cached images are already `complete` on mount and never fire onLoad in
  // React — mark them loaded before paint so the shimmer doesn't flash.
  useLayoutEffect(() => {
    if (imgRef.current?.complete && imgRef.current.naturalWidth > 0) {
      setLoaded(true);
    }
  }, [url]);

  return (
    <Box
      onClick={onClick}
      sx={{
        position: 'relative',
        width: THUMB_W,
        height: THUMB_H,
        flexShrink: 0,
        borderRadius: radius,
        overflow: 'hidden',
        cursor: 'pointer',
        border: active ? '2px solid #fff' : '2px solid transparent',
        opacity: active ? 1 : 0.5,
        transition: `all 0.2s ${theme.palette.custom.easing.smooth}`,
        '&:hover': { opacity: 0.8 },
      }}
    >
      {!loaded && (
        <Shimmer
          variant="wave"
          intensity="high"
          borderRadius={radius}
          sx={{ position: 'absolute', inset: 0 }}
        />
      )}
      <Box
        component="img"
        ref={imgRef}
        src={url}
        alt={alt}
        onLoad={() => setLoaded(true)}
        onError={() => setLoaded(true)}
        sx={{
          width: '100%',
          height: '100%',
          objectFit: 'cover',
          display: 'block',
          opacity: loaded ? 1 : 0,
          transition: `opacity 0.2s ${theme.palette.custom.easing.smooth}`,
        }}
      />
    </Box>
  );
};

export default ThumbnailImage;

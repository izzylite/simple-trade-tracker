/**
 * The replay control strip, docked above Vela's bottom bar while a replay is being set up
 * or runs: a hint while the user picks the start bar, then play/pause, step, speed, where
 * the replay stands, and exit. Presentational: the replay controller owns the state.
 */
import React from 'react';
import { Box, Button, IconButton, MenuItem, Select, Tooltip, Typography } from '@mui/material';
import PlayArrowRounded from '@mui/icons-material/PlayArrowRounded';
import PauseRounded from '@mui/icons-material/PauseRounded';
import SkipNextRounded from '@mui/icons-material/SkipNextRounded';
import CloseRounded from '@mui/icons-material/CloseRounded';
import { Z_INDEX } from 'styles/zIndex';
import { REPLAY_SPEEDS, type ReplayView } from './replayState';

export interface ReplayControlsProps {
  view: ReplayView;
  onPlay: () => void;
  onPause: () => void;
  onStep: () => void;
  onSpeed: (intervalMs: number) => void;
  onExit: () => void;
}

/** "2026-12-03 14:00 UTC": the chart's own display zone. */
/**
 * The strip lives inside the chart dialog, but MUI portals its tooltips and the speed menu
 * to <body> at their default layers, below the dialog: lift them onto the chart's layers.
 */
const TOOLTIP_SLOT_PROPS = { popper: { sx: { zIndex: Z_INDEX.CHART_VELA_TOOLTIP } } };
const SPEED_MENU_PROPS = { sx: { zIndex: Z_INDEX.CHART_VELA_MENU } };

function barTime(ms: number): string {
  return `${new Date(ms).toISOString().slice(0, 16).replace('T', ' ')} UTC`;
}

function Status({ view }: { view: ReplayView }) {
  const text =
    view.cursorTime === null
      ? 'Replaying'
      : `${barTime(view.cursorTime)} · ${view.remaining} bars left`;
  return (
    <Typography variant="caption" color="text.secondary" noWrap sx={{ minWidth: 0 }}>
      {text}
    </Typography>
  );
}

function Playback({ view, onPlay, onPause, onStep, onSpeed }: ReplayControlsProps) {
  const done = view.remaining === 0 && view.cursorTime !== null;
  return (
    <>
      <Tooltip title={view.playing ? 'Pause' : 'Play'} slotProps={TOOLTIP_SLOT_PROPS}>
        <span>
          <IconButton
            size="small"
            aria-label={view.playing ? 'Pause' : 'Play'}
            onClick={view.playing ? onPause : onPlay}
            disabled={done}
          >
            {view.playing ? (
              <PauseRounded fontSize="small" />
            ) : (
              <PlayArrowRounded fontSize="small" />
            )}
          </IconButton>
        </span>
      </Tooltip>
      <Tooltip title="Next bar" slotProps={TOOLTIP_SLOT_PROPS}>
        <span>
          <IconButton size="small" aria-label="Next bar" onClick={onStep} disabled={done}>
            <SkipNextRounded fontSize="small" />
          </IconButton>
        </span>
      </Tooltip>
      <Select
        size="small"
        variant="standard"
        disableUnderline
        value={view.intervalMs}
        onChange={(e) => onSpeed(Number(e.target.value))}
        inputProps={{ 'aria-label': 'Replay speed' }}
        MenuProps={SPEED_MENU_PROPS}
        sx={{ fontSize: 13, mx: 1 }}
      >
        {REPLAY_SPEEDS.map((s) => (
          <MenuItem key={s.intervalMs} value={s.intervalMs} dense>
            {s.label}
          </MenuItem>
        ))}
      </Select>
      <Status view={view} />
    </>
  );
}

const ReplayControls: React.FC<ReplayControlsProps> = (props) => {
  const { view, onExit } = props;
  if (view.phase === 'off') return null;
  const picking = view.phase === 'picking';
  return (
    <Box
      role="toolbar"
      aria-label="Bar replay"
      sx={{
        display: 'flex',
        alignItems: 'center',
        gap: 0.5,
        px: 1,
        minHeight: 40,
        borderTop: 1,
        borderColor: 'divider',
        bgcolor: 'background.paper',
      }}
    >
      {picking ? (
        <Typography variant="caption" color="text.secondary" noWrap sx={{ px: 0.5 }}>
          Click a bar on the chart to start the replay there
        </Typography>
      ) : (
        <Playback {...props} />
      )}
      <Box sx={{ flex: 1 }} />
      <Button
        size="small"
        color="inherit"
        startIcon={<CloseRounded fontSize="small" />}
        onClick={onExit}
        sx={{ textTransform: 'none' }}
      >
        {picking ? 'Cancel' : 'Exit replay'}
      </Button>
    </Box>
  );
};

export default ReplayControls;

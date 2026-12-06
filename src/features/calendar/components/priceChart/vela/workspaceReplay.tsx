/**
 * Bar replay wired into a ChartWorkspace: the controller bound to the workspace's
 * `replay`, the Replay actions routed to it, and the control strip docked above Vela's
 * bottom bar while a replay is being set up or runs.
 */
import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { VelaWorkspace } from '@luxalgo/vela/workspace';
import { attachReplayHandle, ensureReplayActions } from './replayAction';
import { createReplayController, type ReplayController } from './replayController';
import ReplayControls from './ReplayControls';
import type { ReplayView } from './replayState';

/** Register the Replay actions; call before constructing a workspace. */
export const prepareReplay = ensureReplayActions;

/** A replay controller for `ws`, reachable from its Replay actions until destroyed. */
export function attachReplay(
  ws: VelaWorkspace,
  onView: (view: ReplayView) => void,
): ReplayController {
  const controller = createReplayController(
    {
      replay: ws.replay,
      pickSurface: () => ws.active?.host ?? null,
      crossTime: () => ws.active?.lastCrossTime ?? null,
    },
    onView,
  );
  const detach = attachReplayHandle(ws.root, controller);
  // The actions' `when` gates were read at construction, before the controller existed.
  ws.refreshActions();
  return {
    ...controller,
    destroy: () => {
      detach();
      controller.destroy();
    },
  };
}

interface ReplayStripProps {
  ws: VelaWorkspace | null;
  controller: ReplayController | null;
  view: ReplayView;
}

/** The control strip, docked into the workspace only while replay is not off. */
export const ReplayStrip: React.FC<ReplayStripProps> = ({ ws, controller, view }) => {
  const [strip] = useState(() => document.createElement('div'));
  const docked = view.phase !== 'off' && ws !== null;
  useEffect(() => {
    if (!docked || !ws) return;
    const undock = ws.context().dockStrip(strip);
    return () => undock();
  }, [docked, ws, strip]);
  if (!docked || !controller) return null;
  return createPortal(
    <ReplayControls
      view={view}
      onPlay={controller.play}
      onPause={controller.pause}
      onStep={controller.step}
      onSpeed={controller.setSpeed}
      onExit={controller.exit}
    />,
    strip,
  );
};

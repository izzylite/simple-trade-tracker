import React from 'react';
import { fireEvent, render, screen } from '@testing-library/react';
import ReplayControls, { type ReplayControlsProps } from './ReplayControls';
import { Z_INDEX } from 'styles/zIndex';
import { REPLAY_OFF, type ReplayView } from './replayState';

const on: ReplayView = {
  ...REPLAY_OFF,
  phase: 'on',
  cursorTime: Date.UTC(2026, 11, 3, 14),
  remaining: 12,
};

function setup(view: ReplayView) {
  const props: ReplayControlsProps = {
    view,
    onPlay: jest.fn(),
    onPause: jest.fn(),
    onStep: jest.fn(),
    onSpeed: jest.fn(),
    onExit: jest.fn(),
  };
  const utils = render(<ReplayControls {...props} />);
  return { props, ...utils };
}

describe('ReplayControls', () => {
  it('renders nothing when replay is off', () => {
    const { container } = setup(REPLAY_OFF);
    expect(container).toBeEmptyDOMElement();
  });

  it('asks for a start bar while picking, with a cancel', () => {
    const { props } = setup({ ...REPLAY_OFF, phase: 'picking' });
    expect(screen.getByText(/click a bar on the chart/i)).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'Play' })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: /cancel/i }));
    expect(props.onExit).toHaveBeenCalled();
  });

  it('plays, steps and exits a paused replay, and shows where it stands', () => {
    const { props } = setup(on);
    expect(screen.getByText('2026-12-03 14:00 UTC · 12 bars left')).toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: 'Play' }));
    fireEvent.click(screen.getByRole('button', { name: 'Next bar' }));
    fireEvent.click(screen.getByRole('button', { name: /exit replay/i }));
    expect(props.onPlay).toHaveBeenCalled();
    expect(props.onStep).toHaveBeenCalled();
    expect(props.onExit).toHaveBeenCalled();
  });

  it('pauses a playing replay', () => {
    const { props } = setup({ ...on, playing: true });
    fireEvent.click(screen.getByRole('button', { name: 'Pause' }));
    expect(props.onPause).toHaveBeenCalled();
  });

  it('changes speed', () => {
    const { props } = setup(on);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Replay speed' }));
    fireEvent.click(screen.getByRole('option', { name: '4x' }));
    expect(props.onSpeed).toHaveBeenCalledWith(250);
  });

  it('opens the speed menu above the chart dialog the strip lives in', () => {
    setup(on);
    fireEvent.mouseDown(screen.getByRole('combobox', { name: 'Replay speed' }));
    const menu = screen.getAllByRole('presentation')[0];
    expect(Number(window.getComputedStyle(menu).zIndex)).toBeGreaterThan(Z_INDEX.NESTED_DIALOG);
  });

  it('disables play and step once every bar is revealed', () => {
    setup({ ...on, remaining: 0 });
    expect(screen.getByRole('button', { name: 'Play' })).toBeDisabled();
    expect(screen.getByRole('button', { name: 'Next bar' })).toBeDisabled();
  });
});

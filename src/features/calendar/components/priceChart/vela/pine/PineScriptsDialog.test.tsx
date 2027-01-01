import React from 'react';
import { fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { loadPineScripts, savePineScript } from './pineLibrary';
import PineScriptsDialog from './PineScriptsDialog';
import { Z_INDEX } from 'styles/zIndex';

const EMA = '//@version=6\nindicator("EMA ribbon", overlay=true)\nplot(ta.ema(close, 20))';
const U = 'user-1';
const OK = { ok: true, error: null };

function setup(run: jest.Mock = jest.fn(async () => OK)) {
  const onClose = jest.fn();
  const onLibraryChange = jest.fn();
  render(
    <ThemeProvider theme={createAppTheme('dark')}>
      <PineScriptsDialog
        open
        onClose={onClose}
        runScript={run}
        userId={U}
        onLibraryChange={onLibraryChange}
      />
    </ThemeProvider>,
  );
  return { run, onClose, onLibraryChange };
}

const editor = () => screen.getByLabelText('Pine script source');
const paste = (source: string) => fireEvent.change(editor(), { target: { value: source } });
const footerAdd = () => screen.getByRole('button', { name: /^(save and )?add to chart$/i });

beforeEach(() => window.localStorage.clear());

describe('PineScriptsDialog', () => {
  it('runs a pasted script as Pine, saves it, and closes', async () => {
    const { run, onClose } = setup();
    paste(EMA);
    fireEvent.click(footerAdd());
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(run).toHaveBeenCalledWith(EMA);
    expect(loadPineScripts(U).map((s) => s.name)).toEqual(['EMA ribbon']);
  });

  it('shows the first line of a script error, saves nothing, and stays open', async () => {
    const run = jest.fn(async () => ({
      ok: false,
      error: new Error('line 3: undeclared identifier "foo"\n    at transpile…'),
    }));
    const { onClose } = setup(run);
    paste(EMA);
    fireEvent.click(footerAdd());
    const alert = await screen.findByRole('alert');
    expect(alert).toHaveTextContent('line 3: undeclared identifier "foo"');
    expect([loadPineScripts(U), onClose.mock.calls.length]).toEqual([[], 0]);
  });

  it('keeps Add to chart disabled until a script is pasted', () => {
    setup();
    expect(footerAdd()).toBeDisabled();
  });

  it('lists saved scripts and re-adds one with a click', async () => {
    savePineScript(U, EMA);
    const { run } = setup();
    fireEvent.click(screen.getAllByRole('button', { name: 'Add to chart' })[0]);
    await waitFor(() => expect(run).toHaveBeenCalledWith(EMA));
  });

  it('edits a saved script in place', async () => {
    const saved = savePineScript(U, EMA);
    const id = saved.ok ? saved.script.id : '';
    const { onClose } = setup();
    fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
    expect(screen.getByText('Editing: EMA ribbon')).toBeInTheDocument();
    paste('indicator("EMA ribbon v2")');
    fireEvent.click(screen.getByRole('button', { name: 'Save and add to chart' }));
    await waitFor(() => expect(onClose).toHaveBeenCalled());
    expect(loadPineScripts(U).map((s) => [s.id, s.name])).toEqual([[id, 'EMA ribbon v2']]);
  });

  it('tells the chart the library changed once a script is saved', async () => {
    const { onLibraryChange } = setup();
    paste(EMA);
    fireEvent.click(footerAdd());
    await waitFor(() => expect(onLibraryChange).toHaveBeenCalledTimes(1));
  });

  it('asks to wait while the chart is not ready', async () => {
    render(
      <ThemeProvider theme={createAppTheme('dark')}>
        <PineScriptsDialog open onClose={jest.fn()} runScript={null} userId={U} />
      </ThemeProvider>,
    );
    paste(EMA);
    fireEvent.click(footerAdd());
    expect(await screen.findByRole('alert')).toHaveTextContent('The chart is still loading');
  });

  it('deletes a saved script', () => {
    savePineScript(U, EMA);
    setup();
    fireEvent.click(screen.getByRole('button', { name: 'Delete EMA ribbon' }));
    expect(screen.queryByText('EMA ribbon')).toBeNull();
    expect(loadPineScripts(U)).toEqual([]);
  });

  it('opens above the chart dialog it is launched from (NESTED_DIALOG)', () => {
    setup();
    const root = screen.getAllByRole('presentation')[0];
    expect(Number(window.getComputedStyle(root).zIndex)).toBe(Z_INDEX.CHART_OVERLAY);
    expect(Z_INDEX.CHART_OVERLAY).toBeGreaterThan(Z_INDEX.NESTED_DIALOG_POPUP);
  });
});

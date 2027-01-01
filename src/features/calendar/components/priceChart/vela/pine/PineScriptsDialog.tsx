/**
 * The Pine panel: paste one of your TradingView indicators (or strategies) and run it on
 * the chart, or re-add / edit / delete a saved one. A script is saved only once it runs,
 * so the library never holds a script that cannot compile. Saved scripts also appear in
 * Vela's own Indicators picker (the workspace manifest). Scripts run through the workspace's
 * indicator list (workspacePineRun), so the chart remembers them like any other indicator.
 */
import React, { useCallback, useEffect, useState } from 'react';
import { Alert, Box, Stack, TextField, Typography } from '@mui/material';
import { Code as CodeIcon } from '@mui/icons-material';
import BaseDialog from 'components/common/BaseDialog';
import { EYEBROW_SX, MONO_FONT } from 'styles/designTokens';
import { Z_INDEX } from 'styles/zIndex';
import PineScriptList from './PineScriptList';
import { deletePineScript, loadPineScripts, savePineScript, type PineScript } from './pineLibrary';
import type { RunPineScript } from './workspacePineRun';

interface PineScriptsDialogProps {
  open: boolean;
  onClose: () => void;
  /** Runs a script on the chart; null while the chart is not ready. */
  runScript: RunPineScript | null;
  /** Whose saved scripts to list and save. */
  userId: string;
  /** The saved scripts changed (one saved or deleted). */
  onLibraryChange?: () => void;
}

const SUBTITLE =
  'Run your own TradingView indicators on this chart. Scripts are saved in this browser.';

const PLACEHOLDER = `//@version=6
indicator("My indicator", overlay=true)
plot(ta.ema(close, 20), color=color.orange)`;

/** First line of an engine error: PineTS errors can carry a long trace. */
const errorText = (err: unknown) =>
  (err instanceof Error ? err.message : String(err)).split('\n')[0] || 'The script failed to run.';

interface Draft {
  /** The saved script being edited; null for a new one. */
  id: string | null;
  source: string;
}

const EMPTY_DRAFT: Draft = { id: null, source: '' };

const PineScriptsDialog: React.FC<PineScriptsDialogProps> = ({
  open,
  onClose,
  runScript,
  userId,
  onLibraryChange,
}) => {
  const [scripts, setScripts] = useState<PineScript[]>([]);
  const [draft, setDraft] = useState<Draft>(EMPTY_DRAFT);
  const [running, setRunning] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setScripts(loadPineScripts(userId));
    setDraft(EMPTY_DRAFT);
    setError(null);
  }, [open, userId]);

  /** Run `source` on the chart; on success save it (as `id` when editing) and close. */
  const run = useCallback(
    async (source: string, id: string | null) => {
      if (!runScript) return setError('The chart is still loading. Try again in a moment.');
      setRunning(true);
      setError(null);
      try {
        const result = await runScript(source);
        if (!result.ok) return setError(errorText(result.error));
        const saved = savePineScript(userId, source, id);
        if (!saved.ok) return setError(`Added to the chart, but not saved: ${saved.error}`);
        onLibraryChange?.();
        onClose();
      } catch (err) {
        setError(errorText(err));
      } finally {
        setRunning(false);
      }
    },
    [runScript, onClose, userId, onLibraryChange],
  );

  const remove = (script: PineScript) => {
    if (!deletePineScript(userId, script.id)) {
      return setError('Could not update this browser’s storage.');
    }
    setScripts(loadPineScripts(userId));
    onLibraryChange?.();
    if (draft.id === script.id) setDraft(EMPTY_DRAFT);
  };

  const editing = draft.id ? scripts.find((s) => s.id === draft.id) : undefined;

  return (
    <BaseDialog
      open={open}
      onClose={onClose}
      title="Pine scripts"
      headerIcon={<CodeIcon />}
      subtitle={SUBTITLE}
      maxWidth="md"
      fullWidth
      // Opened from the chart, which sits above the app's dialog layer.
      sx={{ zIndex: Z_INDEX.CHART_OVERLAY }}
      cancelButtonText="Close"
      primaryButtonText={editing ? 'Save and add to chart' : 'Add to chart'}
      primaryButtonAction={() => run(draft.source, draft.id)}
      primaryButtonDisabled={running || !draft.source.trim()}
      isSubmitting={running}
    >
      <Stack spacing={2.5}>
        <PineScriptList
          scripts={scripts}
          busy={running}
          onAdd={(s) => run(s.source, s.id)}
          onEdit={(s) => setDraft({ id: s.id, source: s.source })}
          onDelete={remove}
        />
        <Box>
          <Typography sx={{ ...EYEBROW_SX, mb: 1 }}>
            {editing ? `Editing: ${editing.name}` : 'New script'}
          </Typography>
          <TextField
            value={draft.source}
            onChange={(e) => setDraft((d) => ({ ...d, source: e.target.value }))}
            placeholder={PLACEHOLDER}
            multiline
            minRows={10}
            maxRows={20}
            fullWidth
            spellCheck={false}
            inputProps={{ 'aria-label': 'Pine script source' }}
            sx={{ '& textarea': { fontFamily: MONO_FONT, fontSize: 13, lineHeight: 1.5 } }}
          />
          <Typography sx={{ mt: 0.75, fontSize: 12, color: 'text.secondary' }}>
            Pine Script v5 or v6: keep the //@version line. The first run downloads the script
            engine, so it can take a few seconds.
          </Typography>
        </Box>
        {error && <Alert severity="error">{error}</Alert>}
      </Stack>
    </BaseDialog>
  );
};

export default PineScriptsDialog;

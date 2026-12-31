/**
 * The saved Pine scripts in the Pine panel: one row each, newest first, with Add / Edit /
 * Delete. Rows are flat inset tiles (they sit inside the dialog: cards never nest).
 */
import React from 'react';
import { Box, Button, IconButton, Stack, Tooltip, Typography, useTheme } from '@mui/material';
import { DeleteOutline as DeleteIcon } from '@mui/icons-material';
import { EYEBROW_SX, getInsetTileSx } from 'styles/designTokens';
import type { PineScript } from './pineLibrary';

interface PineScriptListProps {
  scripts: PineScript[];
  busy: boolean;
  onAdd: (script: PineScript) => void;
  onEdit: (script: PineScript) => void;
  onDelete: (script: PineScript) => void;
}

const savedOn = (ms: number) =>
  new Date(ms).toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });

const PineScriptList: React.FC<PineScriptListProps> = ({
  scripts,
  busy,
  onAdd,
  onEdit,
  onDelete,
}) => {
  const theme = useTheme();
  if (scripts.length === 0) return null;
  return (
    <Box>
      <Typography sx={{ ...EYEBROW_SX, mb: 1 }}>Saved scripts</Typography>
      <Stack spacing={1}>
        {scripts.map((script) => (
          <Box
            key={script.id}
            sx={{
              ...getInsetTileSx(theme),
              display: 'flex',
              alignItems: 'center',
              gap: 1,
              p: 1.25,
            }}
          >
            <Box sx={{ flex: 1, minWidth: 0 }}>
              <Typography noWrap sx={{ fontSize: 14, fontWeight: 600 }}>
                {script.name}
              </Typography>
              <Typography sx={{ fontSize: 12, color: 'text.secondary' }}>
                Saved {savedOn(script.updatedAt)}
              </Typography>
            </Box>
            <Button size="small" variant="contained" disabled={busy} onClick={() => onAdd(script)}>
              Add to chart
            </Button>
            <Button size="small" disabled={busy} onClick={() => onEdit(script)}>
              Edit
            </Button>
            <Tooltip title="Delete script">
              <span>
                <IconButton
                  size="small"
                  aria-label={`Delete ${script.name}`}
                  disabled={busy}
                  onClick={() => onDelete(script)}
                >
                  <DeleteIcon fontSize="small" />
                </IconButton>
              </span>
            </Tooltip>
          </Box>
        ))}
      </Stack>
    </Box>
  );
};

export default PineScriptList;

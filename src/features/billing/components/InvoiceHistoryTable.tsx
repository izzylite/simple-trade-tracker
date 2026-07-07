import React, { useEffect, useState } from 'react';
import {
  Box,
  Chip,
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableRow,
  Typography,
} from '@mui/material';
import { supabase } from 'config/supabase';

interface ChargeRow {
  id: string;
  reference: string;
  kind: string;
  tier: string;
  amount: number;
  currency: string;
  status: 'success' | 'failed';
  created_at: string;
}

const KIND_LABELS: Record<string, string> = {
  initial: 'Subscription',
  renewal: 'Renewal',
  upgrade_proration: 'Upgrade (prorated)',
  card_update: 'Card verification',
};

/** Read-only charge history from billing_charges (user-scoped via RLS). */
export const InvoiceHistoryTable: React.FC<{ userId: string }> = ({ userId }) => {
  const [rows, setRows] = useState<ChargeRow[]>([]);
  const [loaded, setLoaded] = useState(false);

  useEffect(() => {
    let cancelled = false;
    (async () => {
      const { data } = await supabase
        .from('billing_charges')
        .select('id, reference, kind, tier, amount, currency, status, created_at')
        .eq('user_id', userId)
        .order('created_at', { ascending: false })
        .limit(24);
      if (!cancelled) {
        setRows((data as ChargeRow[]) ?? []);
        setLoaded(true);
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [userId]);

  if (!loaded) return null;
  if (rows.length === 0) {
    return (
      <Typography variant="body2" sx={{ color: 'text.secondary' }}>
        No charges yet.
      </Typography>
    );
  }

  return (
    <Box sx={{ overflowX: 'auto' }}>
      <Table size="small">
        <TableHead>
          <TableRow>
            <TableCell>Date</TableCell>
            <TableCell>Description</TableCell>
            <TableCell align="right">Amount</TableCell>
            <TableCell>Status</TableCell>
          </TableRow>
        </TableHead>
        <TableBody>
          {rows.map((r) => (
            <TableRow key={r.id}>
              <TableCell>{new Date(r.created_at).toLocaleDateString()}</TableCell>
              <TableCell>
                {KIND_LABELS[r.kind] ?? r.kind} — {r.tier}
              </TableCell>
              <TableCell align="right" sx={{ fontVariantNumeric: 'tabular-nums' }}>
                {(r.amount / 100).toLocaleString(undefined, {
                  style: 'currency',
                  currency: r.currency || 'USD',
                })}
              </TableCell>
              <TableCell>
                <Chip
                  size="small"
                  label={r.status}
                  color={r.status === 'success' ? 'default' : 'error'}
                  variant="outlined"
                />
              </TableCell>
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </Box>
  );
};

export default InvoiceHistoryTable;

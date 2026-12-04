import React from 'react';
import { render, screen } from '@testing-library/react';
import { makeTrade } from 'test-utils/makeTrade';
import TradeDetailExpanded from './TradeDetailExpanded';

// Heavy children that are irrelevant to the Entry/Exit tile (and drag in Supabase/Draft.js).
jest.mock('components/common', () => ({ TagsDisplay: () => null }));
jest.mock('components/common/RichTextEditor', () => ({ __esModule: true, default: () => null }));
jest.mock('./sharing/ShareButton', () => ({ __esModule: true, default: () => null }));
jest.mock('./priceChart/TradePriceChart', () => ({
  __esModule: true,
  default: ({ readOnly }: { readOnly?: boolean }) => (
    <div data-testid="trade-price-chart" data-read-only={String(Boolean(readOnly))} />
  ),
}));

/** Renders, then waits for the lazy price chart so it never settles outside act. */
const renderTrade = async (
  overrides: Parameters<typeof makeTrade>[0],
  showPriceChart = true
) => {
  render(
    <TradeDetailExpanded
      tradeData={makeTrade({ entry_price: 1.1, exit_price: 1.2, ...overrides })}
      isExpanded
      tradeOperations={{ calendarId: 'cal-1', isReadOnly: true }}
      showPriceChart={showPriceChart}
    />
  );
  if (showPriceChart) await screen.findByTestId('trade-price-chart');
};

describe('TradeDetailExpanded entry/exit tile', () => {
  it('shows a local HH:mm caption under each price when times exist', async () => {
    await renderTrade({
      entry_time: new Date(2026, 11, 4, 9, 42),
      exit_time: new Date(2026, 11, 4, 14, 5),
    });
    expect(screen.getByText('09:42')).toBeInTheDocument();
    expect(screen.getByText('14:05')).toBeInTheDocument();
  });

  it('shows no caption when the trade has no times', async () => {
    await renderTrade({ entry_time: null, exit_time: undefined });
    expect(screen.getByText('1.1')).toBeInTheDocument();
    expect(screen.queryByText(/^\d{2}:\d{2}$/)).not.toBeInTheDocument();
  });
});

describe('TradeDetailExpanded price chart', () => {
  it('shows the price chart by default, read-only when the trade view is', async () => {
    await renderTrade({});
    expect(screen.getByTestId('trade-price-chart')).toHaveAttribute('data-read-only', 'true');
  });

  it('leaves the chart out when showPriceChart is false', async () => {
    await renderTrade({}, false);
    expect(screen.getByText('1.1')).toBeInTheDocument();
    expect(screen.queryByTestId('trade-price-chart')).not.toBeInTheDocument();
  });
});

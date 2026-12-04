import React from 'react';
import { render } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import type { PriceLineSpec, TradeMarkerSpec } from '../../utils/priceChartOverlays';
import PriceChart from './PriceChart';

// jsdom has no canvas: stand in for the chart, its series and the markers plugin.
// CRA resets mocks before each test, so return values are wired in beforeEach.
const mockSeries = {
  setData: jest.fn(),
  applyOptions: jest.fn(),
  createPriceLine: jest.fn(),
  removePriceLine: jest.fn(),
};
const mockChart = {
  addSeries: jest.fn(),
  applyOptions: jest.fn(),
  remove: jest.fn(),
  timeScale: jest.fn(),
};
const mockMarkers = { setMarkers: jest.fn() };

jest.mock('lightweight-charts', () => ({
  createChart: jest.fn(),
  createSeriesMarkers: jest.fn(),
  CandlestickSeries: { type: 'Candlestick' },
  ColorType: { Solid: 'solid' },
  LineStyle: { Solid: 0, Dashed: 2 },
  TickMarkType: { Year: 0, Month: 1, DayOfMonth: 2, Time: 3, TimeWithSeconds: 4 },
}));

const { createChart, createSeriesMarkers } = jest.requireMock('lightweight-charts');

beforeEach(() => {
  createChart.mockReturnValue(mockChart);
  createSeriesMarkers.mockReturnValue(mockMarkers);
  mockChart.addSeries.mockReturnValue(mockSeries);
  mockChart.timeScale.mockReturnValue({ fitContent: jest.fn() });
  mockSeries.createPriceLine.mockImplementation((options: object) => ({ options }));
});

const dark = createAppTheme('dark');
const light = createAppTheme('light');

const candles = [
  { time: 1000, open: 1, high: 2, low: 0.5, close: 1.5 },
  { time: 1300, open: 1.5, high: 2, low: 1, close: 1.2 },
];

const entry: TradeMarkerSpec = {
  time: 1000, kind: 'entry', direction: 'bullish', outcome: 'loss', text: 'Entry',
};
const exit: TradeMarkerSpec = {
  time: 1300, kind: 'exit', direction: 'bullish', outcome: 'loss', text: '↓ −$25.00',
};

type Props = React.ComponentProps<typeof PriceChart>;
const defaults: Props = {
  candles, markers: [entry, exit], priceLines: [], precision: 5, height: 320, interval: '5min',
};

const renderChart = (props: Partial<Props> = {}, theme = dark) =>
  render(
    <ThemeProvider theme={theme}>
      <PriceChart {...defaults} {...props} />
    </ThemeProvider>
  );

const lastMarkers = () => mockMarkers.setMarkers.mock.calls.at(-1)![0];

describe('PriceChart lifecycle', () => {
  it('creates one auto-sized chart, loads the candles, and removes it on unmount', () => {
    const { rerender, unmount } = renderChart();
    rerender(
      <ThemeProvider theme={dark}>
        <PriceChart {...defaults} candles={[candles[0]]} />
      </ThemeProvider>
    );
    expect(createChart).toHaveBeenCalledTimes(1);
    expect(createChart.mock.calls[0][1]).toMatchObject({ autoSize: true });
    expect(mockSeries.setData).toHaveBeenLastCalledWith([candles[0]]);
    unmount();
    expect(mockChart.remove).toHaveBeenCalledTimes(1);
  });

  it('never turns the TradingView attribution off', () => {
    renderChart();
    const allOptions = [createChart.mock.calls[0][1], ...mockChart.applyOptions.mock.calls.map(
      (call: unknown[]) => call[0]
    )];
    allOptions.forEach((o) => expect(o?.layout?.attributionLogo).not.toBe(false));
  });

  it('sets the price precision on the series', () => {
    renderChart({ precision: 3 });
    expect(mockSeries.applyOptions).toHaveBeenCalledWith({
      priceFormat: { type: 'price', precision: 3, minMove: 0.001 },
    });
  });

  it('re-applies colours when the theme mode changes', () => {
    const { rerender } = renderChart();
    const gridColour = () => mockChart.applyOptions.mock.calls.at(-1)![0].grid.horzLines.color;
    expect(gridColour()).toBe(dark.palette.divider);
    rerender(
      <ThemeProvider theme={light}>
        <PriceChart {...defaults} />
      </ThemeProvider>
    );
    expect(gridColour()).toBe(light.palette.divider);
    expect(mockSeries.applyOptions).toHaveBeenLastCalledWith(
      expect.objectContaining({ downColor: light.palette.text.tertiary })
    );
  });
});

describe('PriceChart markers', () => {
  it('draws a bullish entry as a violet up arrow below the bar', () => {
    renderChart();
    expect(lastMarkers()[0]).toMatchObject({
      time: 1000, shape: 'arrowUp', position: 'belowBar', color: dark.palette.primary.main,
      text: 'Entry',
    });
  });

  it('draws a bearish entry as a down arrow above the bar, and no direction as a circle', () => {
    renderChart({ markers: [{ ...entry, direction: 'bearish' }] });
    expect(lastMarkers()[0]).toMatchObject({ shape: 'arrowDown', position: 'aboveBar' });
    renderChart({ markers: [{ ...entry, direction: null }] });
    expect(lastMarkers()[0]).toMatchObject({ shape: 'circle' });
  });

  it('colours the exit from the same sign its text shows', () => {
    renderChart();
    expect(lastMarkers()[1]).toMatchObject({
      shape: 'circle', color: dark.palette.error.main, text: '↓ −$25.00',
    });
    renderChart({ markers: [{ ...exit, outcome: 'loss', text: '↑ +$5.00' }] });
    expect(lastMarkers()[0].color).toBe(dark.palette.success.main);
    renderChart({ markers: [{ ...exit, text: '$0' }] });
    expect(lastMarkers()[0].color).toBe(dark.palette.text.secondary);
  });

  it('drops the entry marker text when an entry price line already says Entry', () => {
    renderChart({ priceLines: [{ kind: 'entry', price: 1.1, title: 'Entry' }] });
    expect(lastMarkers()[0].text).toBeUndefined();
    expect(lastMarkers()[1].text).toBe('↓ −$25.00');
  });
});

describe('PriceChart price lines', () => {
  const lines: PriceLineSpec[] = [
    { kind: 'entry', price: 1.1, title: 'Entry' },
    { kind: 'sl', price: 1.09, title: 'SL' },
    { kind: 'tp', price: 1.15, title: 'TP' },
  ];

  it('draws SL red dashed, TP green dashed and entry violet', () => {
    renderChart({ priceLines: lines });
    const created = mockSeries.createPriceLine.mock.calls.map((call) => call[0]);
    expect(created).toEqual([
      expect.objectContaining({ price: 1.1, title: 'Entry', color: dark.palette.primary.main }),
      expect.objectContaining({
        price: 1.09, title: 'SL', color: dark.palette.error.main, lineStyle: 2,
      }),
      expect.objectContaining({
        price: 1.15, title: 'TP', color: dark.palette.success.main, lineStyle: 2,
      }),
    ]);
  });

  it('removes the old lines before drawing new ones', () => {
    const { rerender } = renderChart({ priceLines: lines });
    rerender(
      <ThemeProvider theme={dark}>
        <PriceChart {...defaults} priceLines={[lines[1]]} />
      </ThemeProvider>
    );
    expect(mockSeries.removePriceLine).toHaveBeenCalledTimes(3);
    expect(mockSeries.createPriceLine).toHaveBeenCalledTimes(4);
  });

  it('autoscales to keep every price line on screen', () => {
    renderChart({ priceLines: lines });
    const call = mockSeries.applyOptions.mock.calls
      .map((c) => c[0])
      .filter((o) => 'autoscaleInfoProvider' in o)
      .at(-1);
    const candleRange = () => ({ priceRange: { minValue: 1.1, maxValue: 1.12 } });
    expect(call.autoscaleInfoProvider(candleRange)).toEqual({
      priceRange: { minValue: 1.09, maxValue: 1.15 },
    });
  });
});

describe('PriceChart time axis', () => {
  const timeVisible = () =>
    mockChart.applyOptions.mock.calls
      .map((c) => c[0])
      .filter((o) => o.timeScale && 'timeVisible' in o.timeScale)
      .at(-1).timeScale.timeVisible;

  it('shows times of day for intraday candles and dates only for daily ones', () => {
    const { rerender } = renderChart({ interval: '1h' });
    expect(timeVisible()).toBe(true);
    rerender(
      <ThemeProvider theme={dark}>
        <PriceChart {...defaults} interval="1day" />
      </ThemeProvider>
    );
    expect(timeVisible()).toBe(false);
  });
});

import React from 'react';
import { act, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import {
  ChartDialogProvider,
  useChartDialog,
  type ChartDialogContentProps,
} from '../ChartDialogContext';

jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));

const mockAuth = useAuthState as jest.MockedFunction<typeof useAuthState>;
const theme = createAppTheme('dark');
const trade = makeTrade({ tags: ['Asset:EURUSD'] });

type ContentModule = { default: React.ComponentType<ChartDialogContentProps> };

/** React.lazy content whose chunk "downloads" only when the test says so. */
function pendingLazyContent() {
  let resolve!: (module: ContentModule) => void;
  const Content = React.lazy(() => new Promise<ContentModule>((res) => { resolve = res; }));
  const Loaded: React.FC<ChartDialogContentProps> = () => <div data-testid="chart-content" />;
  return { Content, finishLoading: () => resolve({ default: Loaded }) };
}

const Opener: React.FC = () => {
  const { openChart } = useChartDialog();
  return <button onClick={() => openChart({ trade })}>open chart</button>;
};

function mount(content: React.ComponentType<ChartDialogContentProps>) {
  render(
    <ThemeProvider theme={theme}>
      <ChartDialogProvider content={content}>
        <Opener />
      </ChartDialogProvider>
    </ThemeProvider>
  );
}

const dialog = () => screen.queryByRole('dialog', { name: 'Price chart' });
const skeleton = () => screen.queryByRole('status', { name: 'Loading chart' });

beforeEach(() => {
  mockAuth.mockReturnValue({
    user: { id: 'user-1' } as ReturnType<typeof useAuthState>['user'],
    isAuthLoading: false,
  });
});

describe('ChartDialogProvider while the chart chunk loads', () => {
  it('shows nothing until a chart is requested', () => {
    mount(pendingLazyContent().Content);
    expect(dialog()).not.toBeInTheDocument();
  });

  it('opens the dialog with the skeleton on the click, with no spinner before it', () => {
    mount(pendingLazyContent().Content);
    fireEvent.click(screen.getByText('open chart'));
    expect(dialog()).toBeInTheDocument();
    expect(skeleton()).toBeInTheDocument();
    expect(screen.queryByRole('progressbar')).not.toBeInTheDocument();
  });

  it('swaps the skeleton for the chart inside the same dialog', async () => {
    const { Content, finishLoading } = pendingLazyContent();
    mount(Content);
    fireEvent.click(screen.getByText('open chart'));
    const opened = dialog();

    await act(async () => finishLoading());
    expect(await screen.findByTestId('chart-content')).toBeInTheDocument();
    expect(skeleton()).not.toBeInTheDocument();
    // The very same element: a remount would replay the opening fade.
    expect(dialog()).toBe(opened);
  });

  it('can be closed while loading, and then stays closed', async () => {
    const { Content, finishLoading } = pendingLazyContent();
    mount(Content);
    fireEvent.click(screen.getByText('open chart'));
    fireEvent.click(screen.getByRole('button', { name: 'Close chart' }));
    await waitFor(() => expect(dialog()).not.toBeInTheDocument());

    await act(async () => finishLoading());
    expect(dialog()).not.toBeInTheDocument();
  });

  it('opens nothing for a signed-out visitor', () => {
    mockAuth.mockReturnValue({ user: null, isAuthLoading: false });
    mount(pendingLazyContent().Content);
    fireEvent.click(screen.getByText('open chart'));
    expect(dialog()).not.toBeInTheDocument();
  });
});

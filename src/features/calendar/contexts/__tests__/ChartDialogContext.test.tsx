import React from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { ThemeProvider } from '@mui/material/styles';
import { createAppTheme } from 'theme';
import { useAuthState } from 'contexts/AuthStateContext';
import { makeTrade } from 'test-utils/makeTrade';
import {
  ChartDialogProvider,
  useChartDialog,
  type ChartDialogProps,
} from '../ChartDialogContext';

jest.mock('contexts/AuthStateContext', () => ({ useAuthState: jest.fn() }));

const mockAuth = useAuthState as jest.MockedFunction<typeof useAuthState>;
const theme = createAppTheme('dark');
const trade = makeTrade({ tags: ['Asset:EURUSD'] });

type DialogModule = { default: React.ComponentType<ChartDialogProps> };

/** A React.lazy dialog whose chunk "downloads" only when the test says so. */
function pendingLazyDialog() {
  let resolve!: (module: DialogModule) => void;
  const Dialog = React.lazy(() => new Promise<DialogModule>((res) => { resolve = res; }));
  const Loaded: React.FC<ChartDialogProps> = ({ open }) =>
    open ? <div role="dialog" aria-label="Price chart" /> : null;
  return { Dialog, finishLoading: () => resolve({ default: Loaded }) };
}

const Opener: React.FC = () => {
  const { openChart } = useChartDialog();
  return <button onClick={() => openChart({ trade })}>open chart</button>;
};

function mount(dialog: React.ComponentType<ChartDialogProps>) {
  render(
    <ThemeProvider theme={theme}>
      <ChartDialogProvider dialog={dialog}>
        <Opener />
      </ChartDialogProvider>
    </ThemeProvider>
  );
}

const loadingIndicator = () => screen.queryByRole('progressbar', { name: 'Loading chart' });

beforeEach(() => {
  mockAuth.mockReturnValue({
    user: { id: 'user-1' } as ReturnType<typeof useAuthState>['user'],
    isAuthLoading: false,
  });
});

describe('ChartDialogProvider while the dialog chunk loads', () => {
  it('shows nothing until a chart is requested', () => {
    mount(pendingLazyDialog().Dialog);
    expect(loadingIndicator()).not.toBeInTheDocument();
  });

  it('shows a loading indicator from the click until the dialog arrives', async () => {
    const { Dialog, finishLoading } = pendingLazyDialog();
    mount(Dialog);
    fireEvent.click(screen.getByText('open chart'));
    expect(loadingIndicator()).toBeInTheDocument();
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();

    await act(async () => finishLoading());
    expect(await screen.findByRole('dialog', { name: 'Price chart' })).toBeInTheDocument();
    expect(loadingIndicator()).not.toBeInTheDocument();
  });

  it('lets the user dismiss the indicator, and the dialog then stays closed', async () => {
    const { Dialog, finishLoading } = pendingLazyDialog();
    mount(Dialog);
    fireEvent.click(screen.getByText('open chart'));
    // eslint-disable-next-line testing-library/no-node-access
    fireEvent.click(loadingIndicator()!.parentElement!);
    expect(loadingIndicator()).not.toBeInTheDocument();

    await act(async () => finishLoading());
    expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
    expect(loadingIndicator()).not.toBeInTheDocument();
  });

  it('shows no indicator to a signed-out visitor', () => {
    mockAuth.mockReturnValue({ user: null, isAuthLoading: false });
    mount(pendingLazyDialog().Dialog);
    fireEvent.click(screen.getByText('open chart'));
    expect(loadingIndicator()).not.toBeInTheDocument();
  });
});

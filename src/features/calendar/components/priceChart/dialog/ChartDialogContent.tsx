/**
 * The chart dialog's content for one request: its state and the Vela workspace. This is the
 * lazy-loaded half of the dialog (App.tsx), and the only half that imports chart code.
 */
import React from 'react';
import type { ChartDialogContentProps } from '../../../contexts/ChartDialogContext';
import ChartDialogBody from './ChartDialogBody';
import { isTradeRequest } from './chartDialogRequest';
import { useChartDialogState } from './useChartDialogState';

const ChartDialogContent: React.FC<ChartDialogContentProps> = ({
  request,
  fullScreen,
  onEscapeGuard,
}) => (
  <ChartDialogBody
    state={useChartDialogState(request)}
    isTradeRequest={isTradeRequest(request)}
    fullScreen={fullScreen}
    onEscapeGuard={onEscapeGuard}
  />
);

export default ChartDialogContent;

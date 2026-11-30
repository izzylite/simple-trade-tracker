import React from 'react';
import { render, screen, fireEvent } from '@testing-library/react';
import DirectionField from './DirectionField';
import { createEditTradeData, createNewTradeData } from './tradeFormHelpers';
import { makeTrade } from 'test-utils/makeTrade';

describe('DirectionField', () => {
  it('selects a direction when an unselected chip is clicked', () => {
    const onChange = jest.fn();
    render(<DirectionField value="" onChange={onChange} />);
    fireEvent.click(screen.getByRole('button', { name: /bearish/i }));
    expect(onChange).toHaveBeenCalledWith('bearish');
  });

  it('clears the direction when the selected chip is clicked again', () => {
    const onChange = jest.fn();
    render(<DirectionField value="bullish" onChange={onChange} />);
    const bullish = screen.getByRole('button', { name: /bullish/i });
    expect(bullish).toHaveAttribute('aria-pressed', 'true');
    expect(screen.getByRole('button', { name: /bearish/i })).toHaveAttribute('aria-pressed', 'false');
    fireEvent.click(bullish);
    expect(onChange).toHaveBeenCalledWith('');
  });
});

describe('trade form direction mapping', () => {
  it('defaults new trades to no direction', () => {
    expect(createNewTradeData().direction).toBe('');
  });

  it('loads the stored direction when editing, and maps null to empty', () => {
    expect(createEditTradeData(makeTrade({ direction: 'bearish' })).direction).toBe('bearish');
    expect(createEditTradeData(makeTrade({ direction: null })).direction).toBe('');
  });
});

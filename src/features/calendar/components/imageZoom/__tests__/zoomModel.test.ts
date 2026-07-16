import {
  ImageZoomProp,
  isMultiTrade,
  flattenZoomInput,
  groupOffsets,
  initialFlatIndex,
} from '../zoomModel';

const flat: ImageZoomProp = {
  selectetdImageIndex: 1,
  allImages: ['a.png', 'b.png', 'c.png'],
};

const multi: ImageZoomProp = {
  selectetdImageIndex: 0,
  allImages: [],
  tradeGroups: [
    { tradeId: 't1', label: 'Trade 1', images: [{ url: 'a1' }, { url: 'a2', caption: 'cap' }] },
    { tradeId: 't2', label: 'Trade 2', images: [{ url: 'b1' }] },
  ],
  initialTradeIndex: 1,
};

describe('zoomModel', () => {
  it('isMultiTrade is false in flat mode, true when tradeGroups present', () => {
    expect(isMultiTrade(flat)).toBe(false);
    expect(isMultiTrade(multi)).toBe(true);
    expect(isMultiTrade({ ...flat, tradeGroups: [] })).toBe(false);
  });

  it('flattens flat mode into one implicit group with tradeIndex 0', () => {
    const list = flattenZoomInput(flat);
    expect(list).toHaveLength(3);
    expect(list[0]).toEqual({ url: 'a.png', caption: undefined, tradeIndex: 0, tradeId: '' });
    expect(list[2].url).toBe('c.png');
  });

  it('flattens multi mode preserving order, tradeIndex, tradeId, caption', () => {
    const list = flattenZoomInput(multi);
    expect(list).toHaveLength(3);
    expect(list[0]).toEqual({ url: 'a1', caption: undefined, tradeIndex: 0, tradeId: 't1' });
    expect(list[1]).toEqual({ url: 'a2', caption: 'cap', tradeIndex: 0, tradeId: 't1' });
    expect(list[2]).toEqual({ url: 'b1', caption: undefined, tradeIndex: 1, tradeId: 't2' });
  });

  it('groupOffsets gives the flat start index of each group', () => {
    expect(groupOffsets(flat)).toEqual([0]);
    expect(groupOffsets(multi)).toEqual([0, 2]);
  });

  it('initialFlatIndex clamps flat selectetdImageIndex into range', () => {
    expect(initialFlatIndex(flat)).toBe(1);
    expect(initialFlatIndex({ ...flat, selectetdImageIndex: 99 })).toBe(2);
    expect(initialFlatIndex({ ...flat, selectetdImageIndex: -3 })).toBe(0);
    expect(initialFlatIndex({ selectetdImageIndex: 0, allImages: [] })).toBe(0);
  });

  it('initialFlatIndex maps initialTradeIndex + selectetdImageIndex in multi mode', () => {
    // group 1 starts at flat offset 2, selectetdImageIndex 0 => 2
    expect(initialFlatIndex(multi)).toBe(2);
    // group 0, image 1 => 1
    expect(initialFlatIndex({ ...multi, initialTradeIndex: 0, selectetdImageIndex: 1 })).toBe(1);
    // out-of-range image index clamps within the group
    expect(initialFlatIndex({ ...multi, initialTradeIndex: 0, selectetdImageIndex: 9 })).toBe(1);
  });
});

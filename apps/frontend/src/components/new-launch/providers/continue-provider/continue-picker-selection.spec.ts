import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  asContinueSelectionList,
  continuePickerRoom,
  itemIsContinueSelected,
  selectAllWithinRoom,
  toggleContinueSelection,
} from './continue-picker-selection.ts';

const pages = [
  { id: 'a', name: 'PostQueen' },
  { id: 'b', name: 'Europe Esim' },
  { id: 'c', name: 'RedSim' },
];

const getValue = (item: (typeof pages)[number]) => item.id;
const isSelected = (
  item: (typeof pages)[number],
  selection: string | null
) => selection === item.id;

describe('toggleContinueSelection', () => {
  it('adds and removes pages without replacing the rest', () => {
    const afterFirst = toggleContinueSelection(
      null,
      pages[0],
      getValue,
      isSelected
    );
    assert.deepEqual(afterFirst, ['a']);

    const afterSecond = toggleContinueSelection(
      afterFirst,
      pages[2],
      getValue,
      isSelected
    );
    assert.deepEqual(afterSecond, ['a', 'c']);

    const afterRemove = toggleContinueSelection(
      afterSecond,
      pages[0],
      getValue,
      isSelected
    );
    assert.deepEqual(afterRemove, ['c']);
  });
});

describe('itemIsContinueSelected', () => {
  it('treats an array as many checked pages', () => {
    assert.equal(itemIsContinueSelected(pages[0], ['a', 'c'], isSelected), true);
    assert.equal(itemIsContinueSelected(pages[1], ['a', 'c'], isSelected), false);
  });
});

describe('asContinueSelectionList', () => {
  it('normalizes null, one value, and a list', () => {
    assert.deepEqual(asContinueSelectionList(null), []);
    assert.deepEqual(asContinueSelectionList('a'), ['a']);
    assert.deepEqual(asContinueSelectionList(['a', 'b']), ['a', 'b']);
  });
});

describe('continuePickerRoom', () => {
  it("is the plan's room less the new pages picked, and endless without a limit", () => {
    assert.equal(continuePickerRoom(3, 1), 2);
    assert.equal(continuePickerRoom(1, 1), 0);
    assert.equal(continuePickerRoom(undefined, 50), Infinity);
  });
});

describe('selectAllWithinRoom', () => {
  const options = [
    { id: 'a', connected: true },
    { id: 'b', connected: false },
    { id: 'c', connected: false },
    { id: 'd', connected: true },
    { id: 'e', connected: false },
  ];
  type Option = (typeof options)[number];
  const takesRoom = (item: Option) => !item.connected;
  const ids = (items: Option[]) => items.map((item) => item.id);

  it('picks every page that is a channel already, and new ones up to the room', () => {
    assert.deepEqual(
      ids(selectAllWithinRoom(options, takesRoom, () => false, 1)),
      ['a', 'b', 'd']
    );
  });

  it('keeps the new pages picked already within the room, before the others', () => {
    const picked = (item: Option) => item.id === 'e';
    assert.deepEqual(
      ids(selectAllWithinRoom(options, takesRoom, picked, 2)),
      ['a', 'b', 'd', 'e']
    );
  });

  it('picks only the pages that are channels when the plan has no room', () => {
    assert.deepEqual(
      ids(selectAllWithinRoom(options, takesRoom, () => false, 0)),
      ['a', 'd']
    );
  });

  it('picks everything without a limit', () => {
    assert.deepEqual(
      ids(selectAllWithinRoom(options, takesRoom, () => false, undefined)),
      ['a', 'b', 'c', 'd', 'e']
    );
  });
});

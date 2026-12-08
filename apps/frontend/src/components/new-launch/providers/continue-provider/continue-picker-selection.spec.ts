import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import {
  asContinueSelectionList,
  continuePickerCap,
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

describe('continuePickerCap', () => {
  type Option = { id: string; connected: boolean };
  const make = (connected: boolean[]): Option[] =>
    connected.map((c, i) => ({ id: `p${i}`, connected: c }));
  const cap = (
    options: Option[],
    picked: Set<string>,
    maxNew: number | undefined,
    multi: boolean
  ) =>
    continuePickerCap({
      options,
      isConnected: (item) => item.connected,
      isPicked: (item) => picked.has(item.id),
      maxNew,
      multi,
    });

  it('caps new pages once the room is used, never a page that is a channel', () => {
    const options = make([true, false, false, false]);
    const state = cap(options, new Set(['p1', 'p2']), 2, true);
    assert.equal(state.room, 0);
    assert.equal(state.showRoom, true);
    assert.deepEqual(
      options.filter((item) => state.isCapped(item)).map((item) => item.id),
      ['p3']
    );
    assert.equal(state.nothingFits, false);
  });

  it('says nothing fits only when every option is new and the room is none', () => {
    assert.equal(cap(make([false, false]), new Set(), 0, true).nothingFits, true);
    assert.equal(cap(make([true, false]), new Set(), 0, true).nothingFits, false);
    assert.equal(cap(make([false]), new Set(), undefined, false).nothingFits, false);
  });

  // The callback tells a connect link's visitor no more room than the listed
  // pages that are not channels (pagePickerLimits). Every state the screen
  // reads must be the same with the count as the plan has it and with it
  // clamped so, for every pick: the quota line, the room it shows, which
  // pages are capped, the only option, the way back and Select all.
  it('looks and acts the same with maxNew clamped to the listed pages that are not channels', () => {
    let compared = 0;
    for (let n = 1; n <= 5; n++) {
      for (let mask = 0; mask < 1 << n; mask++) {
        const options = make(
          Array.from({ length: n }, (_, i) => !!(mask & (1 << i)))
        );
        const newOptions = options.filter((item) => !item.connected).length;
        // listed pages that cannot be picked (not granted) count as listed
        for (const unpickable of [0, 1, 2]) {
          const listedNew = newOptions + unpickable;
          for (const multi of [true, false]) {
            for (let pick = 0; pick < 1 << n; pick++) {
              const picked = new Set(
                options.filter((_, i) => pick & (1 << i)).map((o) => o.id)
              );
              if (!multi && picked.size > 1) {
                continue;
              }
              for (let maxNew = 0; maxNew <= n + 3; maxNew++) {
                const clamped = Math.min(maxNew, listedNew);
                const a = cap(options, picked, maxNew, multi);
                const b = cap(options, picked, clamped, multi);
                const view = (s: typeof a) => ({
                  showRoom: s.showRoom,
                  room: s.showRoom ? s.room : null,
                  nothingFits: s.nothingFits,
                  newPicked: s.newPicked,
                  capped: options.map((item) => s.isCapped(item)),
                  alone: options.map((item) => s.fitsAlone(item)),
                });
                const all = (m: number) =>
                  selectAllWithinRoom(
                    options,
                    (item) => !item.connected,
                    (item) => picked.has(item.id),
                    m
                  ).map((item) => item.id);
                assert.deepEqual(view(b), view(a));
                assert.deepEqual(all(clamped), all(maxNew));
                compared++;
              }
            }
          }
        }
      }
    }
    assert.ok(compared > 10000);
  });
});

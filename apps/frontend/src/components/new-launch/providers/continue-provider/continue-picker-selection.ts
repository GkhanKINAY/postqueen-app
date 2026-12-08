export function asContinueSelectionList<T>(
  selection: T | T[] | null
): T[] {
  if (Array.isArray(selection)) {
    return selection;
  }
  return selection == null ? [] : [selection];
}

export function toggleContinueSelection<TItem, TSelection>(
  current: TSelection | TSelection[] | null,
  item: TItem,
  getValue: (item: TItem) => TSelection,
  isSelected: (item: TItem, selection: TSelection | null) => boolean
): TSelection[] {
  const list = asContinueSelectionList(current);
  if (list.some((value) => isSelected(item, value))) {
    return list.filter((value) => !isSelected(item, value));
  }
  return [...list, getValue(item)];
}

export function itemIsContinueSelected<TItem, TSelection>(
  item: TItem,
  selection: TSelection | TSelection[] | null,
  isSelected: (item: TItem, selection: TSelection | null) => boolean
): boolean {
  return asContinueSelectionList(selection).some((value) =>
    isSelected(item, value)
  );
}

// How many more pages that are not channels yet may be picked: the room the
// server counted for the plan (`maxNew`) less the ones picked already.
// Infinity when the plan has no limit.
export function continuePickerRoom(
  maxNew: number | undefined,
  newPicked: number
): number {
  return maxNew === undefined ? Infinity : maxNew - newPicked;
}

// "Select all" within the plan's room: every option that takes none (a page
// that is a channel already), and of the others the ones picked already
// first, then the rest in order, until the room is used. Kept in the order
// the options are shown.
export function selectAllWithinRoom<TItem>(
  items: TItem[],
  takesRoom: (item: TItem) => boolean,
  isPicked: (item: TItem) => boolean,
  maxNew: number | undefined
): TItem[] {
  if (maxNew === undefined) {
    return items;
  }
  const fitting = new Set(
    [
      ...items.filter((item) => takesRoom(item) && isPicked(item)),
      ...items.filter((item) => takesRoom(item) && !isPicked(item)),
    ].slice(0, Math.max(0, maxNew))
  );
  return items.filter((item) => !takesRoom(item) || fitting.has(item));
}

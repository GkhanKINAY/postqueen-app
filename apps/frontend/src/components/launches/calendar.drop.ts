import type { Dayjs } from 'dayjs';

/**
 * PUT `/posts/:id/date` `action` for a calendar drop / move.
 *
 * `schedule` promotes the row to QUEUE and starts Temporal. On a DRAFT that
 * is the same as clicking Publish: a now/past slot posts immediately, and a
 * provider failure emails "unknown error". Moving a draft only changes its
 * date until the composer publishes it.
 */
export function dateChangeActionForDrop(
  state?: string
): 'schedule' | 'update' {
  return state === 'DRAFT' ? 'update' : 'schedule';
}

/**
 * When a post dropped on a month cell is scheduled. A month cell has no time
 * of day, so the post goes at noon, except on today's cell once noon has
 * passed: noon is then already past, and `schedule` there publishes at once.
 * Today it keeps its own time of day when that is still ahead, else it takes
 * the next full hour.
 */
export function monthDropAt(day: Dayjs, now: Dayjs, postTime?: Dayjs): Dayjs {
  const noon = day.startOf('day').hour(12);
  if (!noon.isBefore(now)) {
    return noon;
  }
  const own =
    postTime && day.startOf('day').hour(postTime.hour()).minute(postTime.minute());
  if (own && own.isAfter(now)) {
    return own;
  }
  return now.add(1, 'hour').startOf('hour');
}

/**
 * When a post dropped on a week or day hour is scheduled. A later hour keeps
 * its own time. The current hour's cell still takes a post, but its slot
 * started up to 59 minutes ago, and `schedule` there publishes at once: like
 * `monthDropAt` on today, the post goes at the next five-minute mark instead.
 * It is never earlier than the slot, and an hour has twelve such marks, so a
 * later hour always keeps its slot time.
 */
export function hourDropAt(slot: Dayjs, now: Dayjs): Dayjs {
  const soon = now.startOf('minute').add(5 - (now.minute() % 5), 'minute');
  return slot.isBefore(soon) ? soon : slot;
}

/**
 * Whether a calendar slot's hour is already over. The current hour still
 * takes a post, as its cell shows; an earlier one does not, because `schedule`
 * there publishes at once. A drop asks with the clock at the moment it lands,
 * so a cell whose clock went stale while the calendar stayed open cannot let
 * one through.
 */
export function isPastSlot(slot: Dayjs, now: Dayjs): boolean {
  return slot.startOf('hour').isBefore(now.startOf('hour'));
}

/**
 * Whether a drop, or a save in Create Post, may offer "Just update the post
 * details" (`update`). The server refuses to move a scheduled post to a time
 * already past with `update`, since re-arming it there would publish at once;
 * a published post's date is only a record and may move anywhere. A save
 * that keeps the post's own time (`saved`, to the minute) moves nothing.
 */
export function canJustUpdateDate(
  state: string | undefined,
  target: Dayjs,
  now: Dayjs,
  saved?: Dayjs
): boolean {
  return (
    state === 'PUBLISHED' ||
    !target.isBefore(now) ||
    !!saved?.isSame(target, 'minute')
  );
}

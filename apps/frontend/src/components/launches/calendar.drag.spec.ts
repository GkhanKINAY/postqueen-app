import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import dayjs from 'dayjs';
import {
  canJustUpdateDate,
  dateChangeActionForDrop,
  isPastSlot,
  monthDropAt,
} from './calendar.drop.ts';

const calendar = readFileSync(
  fileURLToPath(new URL('./calendar.tsx', import.meta.url)),
  'utf8',
);
const context = readFileSync(
  fileURLToPath(new URL('./calendar.context.tsx', import.meta.url)),
  'utf8',
);
const moveSheet = readFileSync(
  fileURLToPath(new URL('../layout/move-post-sheet.tsx', import.meta.url)),
  'utf8',
);
const service = readFileSync(
  fileURLToPath(
    new URL(
      '../../../../../libraries/nestjs-libraries/src/database/prisma/posts/posts.service.ts',
      import.meta.url
    ),
  ),
  'utf8',
);

describe('dateChangeActionForDrop', () => {
  it('keeps a draft as a date-only update, never schedule/publish', () => {
    assert.equal(dateChangeActionForDrop('DRAFT'), 'update');
  });

  it('still reschedules queued and published cards', () => {
    assert.equal(dateChangeActionForDrop('QUEUE'), 'schedule');
    assert.equal(dateChangeActionForDrop('PUBLISHED'), 'schedule');
    assert.equal(dateChangeActionForDrop(undefined), 'schedule');
  });
});

describe('calendar drop does not publish drafts', () => {
  it('both week/month and day drop sites use the draft-safe action', () => {
    const uses = [
      ...calendar.matchAll(/dateChangeActionForDrop\(\s*post\?\.state \|\| item\.state\s*\)/g),
    ];
    assert.equal(
      uses.length,
      2,
      'week/month cell and DayHourSection both read list-rail item.state',
    );
  });

  it('never hard-codes schedule as the drop default', () => {
    assert.doesNotMatch(
      calendar,
      /let action: 'schedule' \| 'update' = 'schedule'/,
    );
  });

  it('server changeDate refuses to promote a draft even if the client sends schedule', () => {
    assert.match(
      service,
      /if \(getPostById\?\.state === 'DRAFT'\) \{\s*action = 'update';/s,
    );
  });
});

describe('every reschedule path restarts the publish job', () => {
  it('the touch Move sheet sends the same action as a drop', () => {
    // Without an action the server defaults to `update`, which refuses a
    // time already past where a drop means to schedule.
    assert.match(
      moveSheet,
      /action: dateChangeActionForDrop\(item\.state\)/,
    );
  });

  it('both drop sites opt in to republishing after the modal said so', () => {
    const optIns = [
      ...calendar.matchAll(/\.\.\.\(action === 'schedule' \? \{ republish: true \} : \{\}\)/g),
    ];
    assert.equal(optIns.length, 2, 'week/month cell and DayHourSection');
  });
});

// Fixed times on a day, read the way the calendar reads them.
const on = (time: string) => dayjs(`2026-12-08T${time}`);

describe('monthDropAt', () => {
  it('keeps noon on any day where noon is still ahead', () => {
    const day = on('23:59:59');
    assert.equal(monthDropAt(day, on('09:30:00')).format('HH:mm'), '12:00');
    assert.equal(
      monthDropAt(dayjs('2026-12-12T23:59:59'), on('18:40:00'), on('08:15:00'))
        .format('YYYY-MM-DD HH:mm'),
      '2026-12-12 12:00'
    );
  });

  it("never lands in the past on today's cell after noon", () => {
    const now = on('14:40:00');
    // The post's own time of day, when it is still ahead today.
    assert.equal(
      monthDropAt(on('23:59:59'), now, dayjs('2026-12-10T18:30:00')).format(
        'YYYY-MM-DD HH:mm'
      ),
      '2026-12-08 18:30'
    );
    // Else the next full hour.
    for (const postTime of [dayjs('2026-12-10T09:00:00'), undefined]) {
      const at = monthDropAt(on('23:59:59'), now, postTime);
      assert.equal(at.format('YYYY-MM-DD HH:mm'), '2026-12-08 15:00');
      assert.ok(at.isAfter(now));
    }
  });
});

describe('"Just update the post details" is offered only where it works', () => {
  const now = on('14:40:00');

  it('for a scheduled post only at a time still ahead', () => {
    // The current hour's slot starts in the past.
    assert.equal(canJustUpdateDate('QUEUE', on('14:00:00'), now), false);
    assert.equal(canJustUpdateDate('QUEUE', on('15:00:00'), now), true);
  });

  it('for a published post anywhere: its date is only a record', () => {
    assert.equal(canJustUpdateDate('PUBLISHED', on('14:00:00'), now), true);
  });

  it('in both drop modals, from the time the drop will send', () => {
    assert.match(calendar, /canJustUpdateDate\(post\.state, dropAt, newDayjs\(\)\) && \(/);
    assert.match(calendar, /canJustUpdateDate\(post\.state, getDate, newDayjs\(\)\) && \(/);
    assert.equal(
      [...calendar.matchAll(/resolve\('update'\)/g)].length,
      2,
      'no other modal offers update'
    );
    // The month cell sends what monthDropAt chose, not a fixed noon.
    assert.match(calendar, /\? monthDropAt\(\s*getDate,\s*newDayjs\(\),/);
    assert.doesNotMatch(calendar, /hour\(12\)\.minute\(0\)\.second\(0\)/);
  });
});


describe('a slot whose hour is over takes no post', () => {
  const now = on('14:40:00');

  it('is past from the hour before the current one, not within it', () => {
    assert.equal(isPastSlot(on('13:00:00'), now), true);
    assert.equal(isPastSlot(on('13:59:00'), now), true);
    // The current hour's cell still takes a post, as it always has.
    assert.equal(isPastSlot(on('14:00:00'), now), false);
    assert.equal(isPastSlot(on('15:00:00'), now), false);
    // A month cell is the end of its day: past only once the day is over.
    assert.equal(isPastSlot(on('23:59:59'), now), false);
    assert.equal(isPastSlot(dayjs('2026-12-07T23:59:59'), now), true);
  });

  it('week and month cells read one shared clock, not a timer of their own', () => {
    // Each cell ran its own interval whose callback closed over the first
    // count: after one tick it set the same value again, so `isBeforeNow`
    // froze, a now-past hour kept taking drops, and `schedule` published at
    // once.
    assert.doesNotMatch(calendar, /useInterval/);
    assert.doesNotMatch(calendar, /setNum\(num \+ 1\)/);
    assert.match(context, /const currentHour = useNow\('hour'\);/);
    assert.match(context, /setTimeout\(tick, 60000 - \(Date\.now\(\) % 60000\)\)/);
    // Week/month cells and the day view's hours alike.
    assert.equal(
      calendar.match(
        /const isBeforeNow = useMemo\(\s*\(\) => isPastSlot\(getDate, currentHour\),\s*\[getDate, currentHour\]\s*\);/g
      )?.length,
      2
    );
  });

  it('every drop and the touch Move ask the clock at the moment they land', () => {
    const refusals = [
      ...calendar.matchAll(
        /if \(isPastSlot\(getDate, newDayjs\(\)\)\) \{\s*toaster\.show\(t\('date_passed', 'Date passed'\), 'warning'\);\s*return;\s*\}/g
      ),
    ];
    assert.equal(refusals.length, 2, 'week/month cell and DayHourSection');
    // The touch sheet picks a minute: any minute already past is refused,
    // before the card moves or anything is sent, and the sheet stays open.
    assert.match(
      moveSheet,
      /if \(next\.isBefore\(newDayjs\(\)\.startOf\('minute'\)\)\) \{\s*toaster\.show\(t\('date_passed', 'Date passed'\), 'warning'\);\s*return false;\s*\}\s*changeDate\(item\.id, next\);/
    );
    assert.match(
      moveSheet,
      /if \(\(await onConfirm\(newDayjs\(value\)\)\) !== false\) \{\s*onClose\(\);/
    );
    assert.match(moveSheet, /min=\{newDayjs\(\)\.format\('YYYY-MM-DDTHH:mm'\)\}/);
  });
});

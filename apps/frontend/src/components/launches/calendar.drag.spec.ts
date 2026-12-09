import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import dayjs from 'dayjs';
import {
  canJustUpdateDate,
  dateChangeActionForDrop,
  hourDropAt,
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

  // A post whose date passed while it waited (overdue) is saved at the time
  // it has: that moves nothing, so nothing is re-armed or refused.
  it('for a scheduled post kept at its own time, even one that passed', () => {
    const saved = on('13:00:00');
    assert.equal(canJustUpdateDate('QUEUE', on('13:00:30'), now, saved), true);
    assert.equal(canJustUpdateDate('QUEUE', on('13:05:00'), now, saved), false);
  });

  it('in Create Post too, from the time each channel is saved with', () => {
    const composer = readFileSync(
      fileURLToPath(
        new URL('../new-launch/manage.modal.tsx', import.meta.url)
      ),
      'utf8'
    );
    assert.match(
      composer,
      /const canJustUpdate = republishing\.every\(\(p\) =>\s*canJustUpdateDate\(\s*p\.posts\?\.\[0\]\?\.state,\s*dateOf\(p\.integration\),\s*dayjs\(\),\s*dayjs\.utc\(p\.posts\?\.\[0\]\?\.publishDate\)\s*\)\s*\);/
    );
    assert.match(
      composer,
      /\{canJustUpdate && \(\s*<div className="flex-1 flex">\s*<Button[\s\S]*?resolve\('update'\);/
    );
  });

  it('in both drop modals, from the time the drop will send', () => {
    // Both offer it from the time the drop will send (dropAt), not the slot.
    assert.equal(
      calendar.match(/canJustUpdateDate\(post\.state, dropAt, newDayjs\(\)\) && \(/g)
        ?.length,
      2
    );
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
    // Week/month cell and DayHourSection, each at the drop and again once
    // the "What do you want to do?" choice is made.
    assert.equal(refusals.length, 4);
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

describe('a drop on the current hour does not publish at once', () => {
  const now = on('14:20:30');

  it('lands at the next five-minute mark, never before the slot', () => {
    assert.equal(
      hourDropAt(on('14:00:00'), now).format('YYYY-MM-DD HH:mm:ss'),
      '2026-12-08 14:25:00'
    );
    assert.equal(hourDropAt(on('14:00:00'), on('14:23:00')).format('HH:mm'), '14:25');
    // On a mark exactly: the next one, not now.
    assert.equal(hourDropAt(on('14:25:00'), on('14:25:00')).format('HH:mm'), '14:30');
    // Late in the hour it can be the next hour's start.
    assert.equal(
      hourDropAt(on('14:00:00'), on('14:57:10')).format('YYYY-MM-DD HH:mm'),
      '2026-12-08 15:00'
    );
    assert.ok(hourDropAt(on('14:00:00'), now).isAfter(now));
  });

  it('keeps a later hour at its own time', () => {
    for (const time of ['14:20:30', '14:58:00', '14:59:59']) {
      assert.equal(hourDropAt(on('15:00:00'), on(time)).format('HH:mm'), '15:00');
    }
    assert.equal(hourDropAt(on('18:00:00'), now).format('HH:mm'), '18:00');
  });

  it('is what both hour drops send, show and work out again after the choice', () => {
    // Week/month: one rule, asked before the modal and again after it.
    assert.match(
      calendar,
      /const landAt = \(\) =>\s*display === 'month'\s*\? monthDropAt\([\s\S]{0,240}?\)\s*: hourDropAt\(getDate, newDayjs\(\)\);\s*let dropAt = landAt\(\);/
    );
    assert.match(
      calendar,
      /action = whatToDo;\s*\/\/[^\n]*\n[^\n]*\n\s*if \(isPastSlot\(getDate, newDayjs\(\)\)\) \{[\s\S]{0,120}return;\s*\}\s*dropAt = landAt\(\);/
    );
    // Day: the same, with the hour rule.
    assert.match(calendar, /let dropAt = hourDropAt\(getDate, newDayjs\(\)\);/);
    assert.match(
      calendar,
      /action = whatToDo;\s*\/\/[^\n]*\n\s*if \(isPastSlot\(getDate, newDayjs\(\)\)\) \{[\s\S]{0,120}return;\s*\}\s*dropAt = hourDropAt\(getDate, newDayjs\(\)\);/
    );
    // What is moved, sent and announced is that time, in both views.
    assert.equal(calendar.match(/changeDate\(item\.id, dropAt\);/g)?.length, 2);
    assert.equal(
      calendar.match(/date: dropAt\.utc\(\)\.format\('YYYY-MM-DDTHH:mm:ss'\)/g)?.length,
      2
    );
    assert.equal(calendar.match(/formatShortWeekdayTime\(dropAt\)/g)?.length, 2);
    assert.doesNotMatch(calendar, /changeDate\(item\.id, getDate\)/);
    // The week modal names the time the post will go.
    assert.match(calendar, /\{dropAt\.format\('DD\/MM\/YYYY HH:mm'\)\}/);
  });
});

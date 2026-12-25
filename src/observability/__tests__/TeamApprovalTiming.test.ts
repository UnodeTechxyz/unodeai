import { expect, it } from 'vitest';
import { TeamApprovalTiming } from '../TeamApprovalTiming';

it('counts visible cards once, unions work and item waits, and keeps review latency separate', () => {
  const timing = new TeamApprovalTiming();
  timing.working('dev', true, 0);
  timing.working('pm', true, 100);
  timing.shownCard('one', 'task', 120);
  timing.shownCard('one', 'task', 122);
  timing.shownCard('two', 'task', 180);
  timing.shownCard('three', 'other', 200);
  timing.shownCard('unjoined', undefined, 210);
  timing.answered('one', 240);
  timing.working('dev', false, 250);
  timing.answered('two', 270);
  timing.answered('unjoined', 290);
  timing.working('pm', false, 300);
  timing.reviewed(8);
  expect(timing.read(350)).toEqual({ shown: 4, withoutItem: 1, teamWorkMs: 300, cardsPerTeamHour: 48000,
    completedWaitMs: 150, openItemWaits: 1, reviews: 1, reviewMs: 8 });
});

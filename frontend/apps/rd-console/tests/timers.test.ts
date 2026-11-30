/** The words for a timer's status (`lib/timers.ts`). */
import { describe, expect, it } from 'vitest';
import { clockSentence, notAddedYet, seatCount, seatCountSentence } from '../src/lib/timers.js';

describe('clockSentence', () => {
  it('says so when the clock has not been measured', () => {
    expect(clockSentence(undefined)).toBe('Clock not measured yet');
  });

  it('gives the error in milliseconds', () => {
    expect(clockSentence(200)).toBe('Clock known to within 0.2 ms');
    expect(clockSentence(1_540)).toBe('Clock known to within 1.5 ms');
    expect(clockSentence(25_400)).toBe('Clock known to within 25 ms');
  });

  it('never claims a perfect clock', () => {
    expect(clockSentence(0)).toBe('Clock known to within 0.1 ms');
    expect(clockSentence(12)).toBe('Clock known to within 0.1 ms');
  });
});

describe('seatCountSentence', () => {
  it('counts the seats the timer reports', () => {
    expect(seatCountSentence({ connected: true, seats: ['0', '1', '2', '3'] })).toBe('4 seats');
    expect(seatCountSentence({ connected: true, seats: ['0'] })).toBe('1 seat');
    expect(seatCountSentence({ connected: false, seats: [] })).toBe('No seats reported yet');
  });
});

describe('seatCount', () => {
  it('says one seat or many', () => {
    expect(seatCount(1)).toBe('1 seat');
    expect(seatCount(4)).toBe('4 seats');
    expect(seatCount(0)).toBe('0 seats');
  });
});

describe('notAddedYet', () => {
  it('keeps the found timers that are not added, in the order given', () => {
    const found = [
      { name: 'Gate', address: '10.0.0.5:7270', seats: 4, added: true },
      { name: 'Far Gate', address: '10.0.0.9:7270', added: false },
      { name: 'Bench', address: '10.0.0.7:7270', seats: 1, added: false }
    ];
    expect(notAddedYet(found).map((timer) => timer.name)).toEqual(['Far Gate', 'Bench']);
    expect(notAddedYet([])).toEqual([]);
  });
});

describe('the pass window on the Run page', () => {
  const on = { connected: true, pass_window: true };
  const none = { connected: true, pass_window: false };

  it('says nothing when the event sets none, whatever the timer can do', async () => {
    const { passWindowTrouble } = await import('../src/lib/timers.js');
    for (const window of [undefined, 0]) {
      expect(passWindowTrouble('Gate', none, window)).toBeUndefined();
      expect(passWindowTrouble('Gate', on, window)).toBeUndefined();
    }
  });

  it('says a timer with none does not have the event’s window in force, in seconds', async () => {
    const { passWindowTrouble } = await import('../src/lib/timers.js');
    expect(passWindowTrouble('Gate', none, 1_500_000)).toEqual({
      trouble: 'Gate has no pass window.',
      detail:
        "The event's pass window of 1.5 s is not in force on it: every crossing it reports counts by itself."
    });
    expect(passWindowTrouble('Gate', on, 1_500_000)).toBeUndefined();
  });

  it("passes on the Director's reason when the window could not be set, even with none on the event", async () => {
    const { passWindowTrouble } = await import('../src/lib/timers.js');
    const failed = { ...on, pass_window_problem: 'Could not reach Gate.' };
    for (const window of [undefined, 400_000]) {
      expect(passWindowTrouble('Gate', failed, window)).toEqual({
        trouble: 'The pass window could not be set on Gate.',
        detail: 'Could not reach Gate.'
      });
    }
  });

  it('leaves a timer that is not connected to the bigger warning', async () => {
    const { passWindowTrouble } = await import('../src/lib/timers.js');
    expect(
      passWindowTrouble('Gate', { connected: false, pass_window: false }, 400_000)
    ).toBeUndefined();
  });
});

describe('controlTrouble', () => {
  const gate = { name: 'Gate', address: '192.168.1.50:7270' };

  it('says nothing when Grid may change the timer', async () => {
    const { controlTrouble } = await import('../src/lib/timers.js');
    // A timer with no control at all, one nobody controls, and one Grid controls.
    expect(controlTrouble(gate, { connected: true })).toBeUndefined();
    expect(
      controlTrouble(gate, { connected: true, control: { holder: 'Nobody' } })
    ).toBeUndefined();
    expect(
      controlTrouble(gate, {
        connected: true,
        control: { holder: 'Grid' },
        control_name: 'GridFPV race-laptop'
      })
    ).toBeUndefined();
  });

  it('names the program that has control, the name Grid is listed under, and the timer’s page', async () => {
    const { controlTrouble } = await import('../src/lib/timers.js');
    expect(
      controlTrouble(gate, {
        connected: true,
        control: { holder: 'Other', name: 'RotorHazard pi-timer' },
        control_name: 'GridFPV race-laptop',
        manage_url: 'http://192.168.1.50:7270/'
      })
    ).toEqual({
      trouble: '“RotorHazard pi-timer” has control of Gate.',
      detail:
        "Grid still shows its settings and takes its laps, but cannot change it. To change it from here, open the timer's own page, give control to “GridFPV race-laptop”, then close the page.",
      page: 'http://192.168.1.50:7270/'
    });
  });

  it('still makes sense with no name for the program or for Grid', async () => {
    const { controlTrouble } = await import('../src/lib/timers.js');
    const said = controlTrouble(gate, {
      connected: true,
      control: { holder: 'Other', name: '  ' }
    });
    expect(said?.trouble).toBe('Another program has control of Gate.');
    expect(said?.detail).toContain('give control to Grid, then close the page.');
    // The timer named no page of its own: none is made up from its address.
    expect(said?.page).toBeUndefined();
  });

  it('leaves a timer that is not connected to the bigger warning', async () => {
    const { controlTrouble } = await import('../src/lib/timers.js');
    expect(
      controlTrouble(gate, {
        connected: false,
        control: { holder: 'Other', name: 'RotorHazard' }
      })
    ).toBeUndefined();
  });
});

describe('timerProblems', () => {
  it('says nothing for a timer with nothing wrong, or one that does not say', async () => {
    const { timerProblems } = await import('../src/lib/timers.js');
    expect(timerProblems('Gate', { connected: true })).toEqual([]);
    expect(timerProblems('Gate', { connected: true, timer_problems: [] })).toEqual([]);
  });

  it('says first when something else is on the timer’s stream, and what to do', async () => {
    const { timerProblems, OTHER_CLIENT } = await import('../src/lib/timers.js');
    const said = timerProblems('Gate', {
      connected: true,
      other_clients: 1,
      timer_problems: ['node_missing']
    });
    expect(said.map((p) => p.code)).toEqual([OTHER_CLIENT, 'node_missing']);
    expect(said[0].trouble).toBe('Something else is connected to Gate.');
    expect(said[0].detail).toMatch(/timer's own page.*Close it/);
    // None, or a timer that does not say: nothing.
    expect(timerProblems('Gate', { connected: true, other_clients: 0 })).toEqual([]);
    expect(timerProblems('Gate', { connected: true })).toEqual([]);
    // Not connected is the bigger problem, and the count is old by then.
    expect(timerProblems('Gate', { connected: false, other_clients: 2 })).toEqual([]);
  });

  it('puts each problem the timer names into words, in the timer’s order', async () => {
    const { timerProblems } = await import('../src/lib/timers.js');
    const said = timerProblems('Gate', {
      connected: true,
      timer_problems: ['crashed', 'node_missing', 'safe_mode']
    });
    expect(said.map((p) => p.code)).toEqual(['crashed', 'node_missing', 'safe_mode']);
    expect(said.map((p) => p.trouble)).toEqual([
      'Gate restarted after a failure.',
      'A receiver on Gate is not answering.',
      'Gate started in safe mode.'
    ]);
    for (const p of said) {
      expect(p.detail).not.toBe('');
      expect(`${p.trouble} ${p.detail}`).not.toMatch(/node_missing|safe_mode|crashed/);
    }
  });

  it('shows a name it does not know as the timer wrote it', async () => {
    const { timerProblems } = await import('../src/lib/timers.js');
    expect(timerProblems('Gate', { connected: true, timer_problems: ['low_voltage'] })).toEqual([
      {
        code: 'low_voltage',
        trouble: 'Gate reports a problem: low_voltage.',
        detail: 'Grid does not know this one. The timer’s own page may say more.'
      }
    ]);
  });

  it('says a problem once when the timer lists it twice', async () => {
    const { timerProblems } = await import('../src/lib/timers.js');
    expect(
      timerProblems('Gate', { connected: true, timer_problems: ['crashed', 'crashed'] })
    ).toHaveLength(1);
  });

  it('leaves a timer that is not connected to the bigger warning', async () => {
    const { timerProblems } = await import('../src/lib/timers.js');
    expect(timerProblems('Gate', { connected: false, timer_problems: ['node_missing'] })).toEqual(
      []
    );
  });
});

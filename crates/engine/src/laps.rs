//! Laps: what a race's crossings add up to, per seat (`docs/primitives.md` §3.3, §5.7).
//!
//! A timer reports **crossings** (passes). A lap is the time between two crossings in a row
//! on one seat, measured on the timer's own clock. The first crossing a seat makes in a race
//! is its **hole shot**: it starts the first lap and has no lap time of its own.
//!
//! On top of the raw crossings sit two things:
//!
//! - **Lap filters**, from the race rules. A crossing closer than the minimum lap time to
//!   the one before it is filtered out, the same way a removal would take it out.
//! - **Rulings**, made by a person and logged:
//!   - *Remove*: the crossing is ignored. Take laps A, B, C; removing B leaves A as it was,
//!     and C now starts where A ended. The reason is a label and changes nothing.
//!   - *Restart*: the lap the crossing ended has no lap time. A and C keep theirs, but they
//!     can never be used together: a run of consecutive laps may not span a restart.
//!   - *Insert*: a crossing the timer missed. Inside a lap, this splits it.
//!   - *Adjust*: move a crossing in time.
//!
//! [`RaceLaps`] is the fold. It is pure and total, like [`crate::race::Races`].
//!
//! # More than one timer (`docs/primitives.md` §12.1)
//!
//! A race may name other timers beside the one its lineup is on
//! ([`gridfpv_events::RaceTiming`]). Nothing here knows what kind of timer any of them is.
//!
//! - An **alternate** is another timer at the start/finish. Its passes are put on the
//!   primary's clock (through each timer's measured clock offset) and join the primary's
//!   as crossings of the same seat. A crossing from an alternate that falls close to one
//!   from a timer ranked above it is the same pass heard twice, and only the higher one
//!   is used. One that stands alone is a pass the primary missed, and it counts like any
//!   other. So a primary that goes quiet needs no switch: the alternate's passes carry on.
//! - A **split gate** is a timer somewhere else on the course. Its passes are never
//!   crossings. [`RaceLaps::splits`] places them inside the laps.

use std::collections::{BTreeMap, BTreeSet};

use gridfpv_events::{
    AdapterId, Event, FirstLap, LogRef, Pass, RaceId, RaceTiming, RemovalReason, SeatRef,
    SessionId, SourceTime,
};

/// Two crossings from two timers at the same gate, closer together than this, are one
/// pass heard twice. A race's minimum lap widens it: nothing closer than that could be
/// two laps anyway.
pub const SAME_PASS_MICROS: i64 = 1_000_000;

/// The fastest speed a trap gives: 500 km/h, in millimetres a second. Anything above it
/// comes from two timers' clocks being a little out of step over a short stretch, not
/// from a drone.
pub const MAX_SPEED_MM_PER_S: u32 = 138_889;

/// The lap filters a race runs under. They come from the race rules of the format in force.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct LapFilters {
    /// The shortest time a lap may take, in microseconds. A crossing that follows the
    /// counted crossing before it by less than this is filtered out. `None` filters nothing.
    pub min_lap_micros: Option<i64>,
    /// The start tone on the timer's clock, when the timer can give it. Crossings before it
    /// are left out. `None` (a timer whose clock Grid cannot line up with the tone) leaves
    /// every crossing in and times lap 1 from the hole shot.
    pub start_at: Option<SourceTime>,
    /// Crossings in this many microseconds after `start_at` are left out too. It does
    /// nothing without `start_at`.
    pub ignore_before_micros: Option<i64>,
    /// What starts lap 1. [`FirstLap::FromTone`] needs `start_at`.
    pub first_lap: FirstLap,
    /// Which run of the timer's clock `start_at` is on (see [`RaceLaps::clock_run`]). A
    /// timer that restarts begins its clock again, and `start_at` means nothing for
    /// crossings made after that.
    pub start_clock_run: u32,
}

/// One timed interval between two counted crossings on a seat.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Lap {
    /// The crossing that started it. `None` for a first lap timed from the start tone.
    pub start: Option<LogRef>,
    /// The crossing that ended it. Rulings about this lap target this crossing.
    pub end: LogRef,
    /// When it started, on the timer's clock.
    pub started_at: SourceTime,
    /// When it ended, on the timer's clock.
    pub ended_at: SourceTime,
    /// Whether this interval is a lap or a marked restart.
    pub kind: LapKind,
}

impl Lap {
    /// How long the interval took, in microseconds on the timer's clock.
    pub fn micros(&self) -> i64 {
        self.ended_at.micros_since(self.started_at)
    }

    /// Whether this is a lap that counts (not a restart).
    pub fn is_lap(&self) -> bool {
        self.kind == LapKind::Lap
    }
}

/// What an interval between two crossings is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LapKind {
    /// A lap. It has a lap time and counts.
    Lap,
    /// A restart: the pilot flew back through the gate. It has no lap time and does not
    /// count, and consecutive laps may not span it.
    Restart,
    /// The timer restarted between the two crossings, so its clock began again and the time
    /// between them is not known. Like a restart, it has no lap time, does not count, and
    /// consecutive laps may not span it. Nobody rules this: it is what happened.
    TimerRestarted,
}

/// Why a crossing does not count.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Uncounted {
    /// A person removed it, with the label they picked, if any.
    Removed(Option<RemovalReason>),
    /// The minimum lap time filtered it out.
    UnderMinLap,
    /// It came before the start tone.
    BeforeStart,
}

/// A crossing that was left out, and why. Kept so the marshal can see and restore it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct UncountedCrossing {
    pub crossing: LogRef,
    pub at: SourceTime,
    pub why: Uncounted,
}

/// One seat's laps in one race.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct SeatLaps {
    /// The seat's first counted crossing, when it starts lap 1. `None` when lap 1 is timed
    /// from the start tone instead.
    pub hole_shot: Option<(LogRef, SourceTime)>,
    /// The start tone, when lap 1 is timed from it.
    pub tone_at: Option<SourceTime>,
    /// Every interval after the hole shot, in order: laps and marked restarts.
    pub intervals: Vec<Lap>,
    /// Crossings that were removed or filtered, in time order.
    pub uncounted: Vec<UncountedCrossing>,
    /// Every crossing an alternate timer gave, in time order, and what became of it.
    /// Empty for a race with no alternates.
    pub alternates: Vec<AlternateCrossing>,
}

/// A crossing that came from an alternate timer, with its time on the primary's clock.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct AlternateCrossing {
    pub crossing: LogRef,
    pub at: SourceTime,
    /// The alternate that heard it.
    pub adapter: AdapterId,
    pub used: AlternateUse,
}

/// What became of an alternate's crossing.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum AlternateUse {
    /// No timer ranked above it heard this pass, so it stands in: it is the hole shot or
    /// ends a lap.
    Counted,
    /// A timer ranked above it heard the same pass. That one is used.
    Seconded,
    /// It stood alone but does not count: removed or filtered, and listed in
    /// [`SeatLaps::uncounted`].
    Uncounted,
}

/// The split passes that fall inside one lap, and the speeds worked out from them.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct LapSplits {
    /// The crossing that ended the lap. `None` for the lap being flown now.
    pub lap_end: Option<LogRef>,
    /// When the lap started, on the primary's clock.
    pub started_at: SourceTime,
    /// One per split gate that heard the pilot this lap, in course order.
    pub splits: Vec<Split>,
    /// One per speed trap both of whose gates heard the pilot this lap.
    pub speeds: Vec<TrapSpeed>,
}

/// One pass at a split gate.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Split {
    /// The gate's number: `1` is the first split gate after the start/finish.
    pub gate: u32,
    pub pass: LogRef,
    /// The timer that heard it.
    pub adapter: AdapterId,
    /// When, on the primary's clock.
    pub at: SourceTime,
    /// From the start of the lap to this pass, in microseconds.
    pub micros: i64,
}

/// The speed through one trap on one lap.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct TrapSpeed {
    /// Which trap: its place in [`RaceTiming::traps`], counted from 0.
    pub trap: u32,
    /// The time between the two gates, in microseconds.
    pub micros: i64,
    /// The average speed over the stretch, in millimetres per second.
    pub mm_per_s: u32,
}

impl SeatLaps {
    /// The laps that count, in order (restarts left out).
    pub fn laps(&self) -> impl Iterator<Item = &Lap> {
        self.intervals.iter().filter(|lap| lap.is_lap())
    }

    /// How many laps count.
    pub fn lap_count(&self) -> usize {
        self.laps().count()
    }

    /// The fastest single lap, in microseconds.
    pub fn best_lap_micros(&self) -> Option<i64> {
        self.laps().map(Lap::micros).min()
    }

    /// The time from the start of lap 1 (the hole shot, or the tone) to the last counted
    /// crossing, in microseconds. This includes any restart intervals: it is time on the
    /// clock, not a sum of laps.
    pub fn total_micros(&self) -> Option<i64> {
        let start = self.tone_at.or(self.hole_shot.map(|(_, at)| at))?;
        // Across a timer restart there is no one clock to measure on.
        if self
            .intervals
            .iter()
            .any(|lap| lap.kind == LapKind::TimerRestarted)
        {
            return None;
        }
        let last = self.intervals.last()?;
        Some(last.ended_at.micros_since(start))
    }

    /// The fastest run of `n` laps in a row, in microseconds. A run may not span a restart.
    /// `None` when there is no such run (including `n == 0`).
    pub fn best_consecutive_micros(&self, n: usize) -> Option<i64> {
        if n == 0 {
            return None;
        }
        let mut best: Option<i64> = None;
        // Each stretch between restarts is searched on its own.
        for stretch in self.intervals.split(|lap| !lap.is_lap()) {
            for window in stretch.windows(n) {
                let total: i64 = window.iter().map(Lap::micros).sum();
                best = Some(best.map_or(total, |b| b.min(total)));
            }
        }
        best
    }
}

/// One crossing as the fold tracks it: where it sits and what has been ruled about it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Crossing {
    race: RaceId,
    adapter: AdapterId,
    seat: SeatRef,
    at: SourceTime,
    /// When the timer heard it (or a person put it in), before any ruling moved it. Two
    /// timers' crossings are matched as one pass by this: moving a crossing must not
    /// turn the alternate's echo of it into a pass of its own.
    heard_at: SourceTime,
    removed: Option<Option<RemovalReason>>,
    restart: bool,
    /// A person put this crossing in, or ruled that it counts. The lap filters are for
    /// what a timer reports; they never leave out a person's call.
    by_hand: bool,
    /// Which run of the timer's clock `at` is on.
    clock_run: u32,
    /// A person put this crossing in. Its time was picked on the race's own clock, however
    /// long after the race that was: see [`RaceLaps::seat`].
    inserted: bool,
    /// The alternate timer that heard it, and its rank among the alternates (1 is the
    /// first choice). `None` for the primary's own crossing and for one put in by hand.
    /// `adapter`, `seat` and `at` are always the primary's: its seat, on its clock.
    via: Option<(AdapterId, u32)>,
}

impl Crossing {
    /// Where the timer that heard it ranks: 0 for the primary and for a person.
    fn rank(&self) -> u32 {
        self.via.as_ref().map_or(0, |(_, rank)| *rank)
    }
}

/// One pass at a split gate, as the fold tracks it.
#[derive(Debug, Clone, PartialEq, Eq)]
struct SplitPass {
    race: RaceId,
    /// The lineup's seat, on the primary.
    seat: SeatRef,
    /// The gate's number, from 1.
    gate: u32,
    /// Where the timer ranks among the timers at this gate, from 0.
    rank: u32,
    adapter: AdapterId,
    /// On the primary's clock.
    at: SourceTime,
}

/// What a pass is to its race.
enum Role {
    /// A crossing of the seat it names, on its own timer.
    Own,
    /// A crossing from an alternate, for this seat of the lineup.
    Alternate { seat: SeatRef, rank: u32 },
    /// A pass at a split gate, for this seat of the lineup.
    Split { seat: SeatRef, gate: u32, rank: u32 },
    /// Nothing: a seat the race does not use, or a gate nobody asked about.
    Nothing,
}

/// Every lap-gate crossing that belongs to a race, with the rulings made about them.
///
/// Feed it the whole log with [`RaceLaps::apply`]; ask for a seat's laps with
/// [`RaceLaps::seat`]. Lap filters are given at read time, because they are rules, not facts:
/// the same crossings read under a different minimum lap give different laps.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct RaceLaps {
    crossings: BTreeMap<LogRef, Crossing>,
    /// How many times each timer has started its clock, as far as the log says.
    clock_runs: BTreeMap<AdapterId, u32>,
    /// The session each timer last said it started. A timer says the same one again when
    /// the Director is the one that started up, and its clock has not begun again.
    sessions: BTreeMap<AdapterId, SessionId>,
    /// The other timers each race is timed by, for the races that have any.
    timing: BTreeMap<RaceId, RaceTiming>,
    /// Each timer's clock minus the Director's, as last measured on the clock it is
    /// running now. Gone when the timer starts again, until it is measured again.
    offsets: BTreeMap<AdapterId, i64>,
    /// The last measurement of each timer ever, and the run of its clock it was for. This
    /// is what still places an alternate's pass while the primary is away.
    last_offsets: BTreeMap<AdapterId, (i64, u32)>,
    /// Passes at split gates.
    split_passes: BTreeMap<LogRef, SplitPass>,
}

impl RaceLaps {
    /// An empty fold.
    pub fn new() -> Self {
        Self::default()
    }

    /// Fold a whole log. Each item is an event and the log offset it was stored at.
    pub fn fold<'a>(events: impl IntoIterator<Item = (u64, &'a Event)>) -> Self {
        let mut laps = Self::new();
        for (offset, event) in events {
            laps.apply(offset, event);
        }
        laps
    }

    /// Apply one logged event, stored at `offset`. Events that are not crossings or lap
    /// rulings are ignored, and so is a ruling whose target is not a crossing of the race it
    /// names: the fold never panics and never rejects.
    pub fn apply(&mut self, offset: u64, event: &Event) {
        match event {
            // Only passes stamped with a race are used. A pass logged while no race was
            // running belongs to no race.
            Event::Pass(pass) => {
                if let Some(race) = &pass.race {
                    self.apply_pass(offset, race, pass);
                }
            }
            Event::RaceStarting { setup, .. } | Event::RaceStarted { setup } => {
                if let Some(timing) = &setup.timing {
                    self.timing.insert(setup.race.clone(), timing.clone());
                }
            }
            Event::ClockOffset {
                adapter,
                offset_micros,
                ..
            } => {
                self.offsets.insert(adapter.clone(), *offset_micros);
                self.last_offsets
                    .insert(adapter.clone(), (*offset_micros, self.clock_run(adapter)));
            }
            Event::LapInserted {
                race,
                adapter,
                seat,
                at,
            } => {
                self.crossings.insert(
                    LogRef(offset),
                    Crossing {
                        race: race.clone(),
                        adapter: adapter.clone(),
                        seat: seat.clone(),
                        at: *at,
                        heard_at: *at,
                        removed: None,
                        restart: false,
                        by_hand: true,
                        clock_run: self.clock_run(adapter),
                        inserted: true,
                        via: None,
                    },
                );
            }
            // A timer says so each time it starts up. Its clock begins again, so times
            // from before and after cannot be compared.
            Event::SessionStarted { adapter, session } => {
                // The same session said again is the same clock: the Director started up
                // and met a timer that had been running all along.
                if self.sessions.get(adapter) != Some(session) {
                    self.sessions.insert(adapter.clone(), session.clone());
                    *self.clock_runs.entry(adapter.clone()).or_default() += 1;
                    // The offset was for a clock that no longer exists.
                    self.offsets.remove(adapter);
                }
            }
            Event::LapRemoved {
                race,
                crossing,
                reason,
                ..
            } => {
                if let Some(found) = self.target(race, crossing) {
                    found.removed = Some(*reason);
                }
            }
            Event::LapRestored { race, crossing } => {
                if let Some(found) = self.target(race, crossing) {
                    found.removed = None;
                }
            }
            Event::LapCounted { race, crossing } => {
                if let Some(found) = self.target(race, crossing) {
                    found.by_hand = true;
                }
            }
            Event::LapAdjusted { race, crossing, at } => {
                if let Some(found) = self.target(race, crossing) {
                    found.at = *at;
                }
            }
            Event::RestartMarked { race, crossing } => {
                if let Some(found) = self.target(race, crossing) {
                    found.restart = true;
                }
            }
            Event::RestartUnmarked { race, crossing } => {
                if let Some(found) = self.target(race, crossing) {
                    found.restart = false;
                }
            }
            _ => {}
        }
    }

    /// File one pass that belongs to `race`.
    fn apply_pass(&mut self, offset: u64, race: &RaceId, pass: &Pass) {
        match self.role(race, pass) {
            Role::Own => {
                self.crossings.insert(
                    LogRef(offset),
                    Crossing {
                        race: race.clone(),
                        adapter: pass.adapter.clone(),
                        seat: pass.seat.clone(),
                        at: pass.at,
                        heard_at: pass.at,
                        removed: None,
                        restart: false,
                        by_hand: false,
                        clock_run: self.clock_run(&pass.adapter),
                        inserted: false,
                        via: None,
                    },
                );
            }
            Role::Alternate { seat, rank } => {
                let Some(primary) = self.timing.get(race).map(|t| t.primary.clone()) else {
                    return;
                };
                // A pass that cannot be put on the primary's clock cannot be compared
                // with the primary's, so it is left out.
                let Some((at, clock_run)) = self.on_clock_of(&primary, &pass.adapter, pass.at)
                else {
                    return;
                };
                self.crossings.insert(
                    LogRef(offset),
                    Crossing {
                        race: race.clone(),
                        adapter: primary,
                        seat,
                        at,
                        heard_at: at,
                        removed: None,
                        restart: false,
                        by_hand: false,
                        clock_run,
                        inserted: false,
                        via: Some((pass.adapter.clone(), rank)),
                    },
                );
            }
            Role::Split { seat, gate, rank } => {
                let Some(primary) = self.timing.get(race).map(|t| t.primary.clone()) else {
                    return;
                };
                let Some((at, _)) = self.on_clock_of(&primary, &pass.adapter, pass.at) else {
                    return;
                };
                self.split_passes.insert(
                    LogRef(offset),
                    SplitPass {
                        race: race.clone(),
                        seat,
                        gate,
                        rank,
                        adapter: pass.adapter.clone(),
                        at,
                    },
                );
            }
            Role::Nothing => {}
        }
    }

    /// What a pass is to the race it was stamped with.
    fn role(&self, race: &RaceId, pass: &Pass) -> Role {
        let own = || {
            if pass.gate.is_lap_gate() {
                Role::Own
            } else {
                Role::Nothing
            }
        };
        let Some(timing) = self.timing.get(race) else {
            return own();
        };
        let mine = |source: &gridfpv_events::TimingSource| {
            source.adapter == pass.adapter && source.gate == pass.gate
        };
        for (index, source) in timing.alternates.iter().enumerate() {
            if mine(source) {
                // A seat of the alternate that stands for no seat of the primary may be
                // a seat of the lineup in its own right (a heat can mix timers), so its
                // pass is kept as that seat's own.
                return match source.lineup_seat(&pass.seat) {
                    Some(seat) => Role::Alternate {
                        seat: seat.clone(),
                        rank: index as u32 + 1,
                    },
                    None => own(),
                };
            }
        }
        for (index, gate) in timing.splits.iter().enumerate() {
            for (rank, source) in gate.sources.iter().enumerate() {
                if mine(source) {
                    return match source.lineup_seat(&pass.seat) {
                        Some(seat) => Role::Split {
                            seat: seat.clone(),
                            gate: index as u32 + 1,
                            rank: rank as u32,
                        },
                        None => Role::Nothing,
                    };
                }
            }
        }
        own()
    }

    /// A time on `adapter`'s clock, put on `primary`'s clock, with the run of the primary's
    /// clock it lands on. `None` when either clock has not been measured.
    ///
    /// The primary's clock is taken as it runs now. While the primary is away (it started
    /// again and has not been measured yet, or it is gone), the last clock it was measured
    /// on is used, so an alternate's passes carry on where the primary's stopped.
    fn on_clock_of(
        &self,
        primary: &AdapterId,
        adapter: &AdapterId,
        at: SourceTime,
    ) -> Option<(SourceTime, u32)> {
        if adapter == primary {
            return Some((at, self.clock_run(primary)));
        }
        let theirs = *self.offsets.get(adapter)?;
        let (mine, run) = match self.offsets.get(primary) {
            Some(offset) => (*offset, self.clock_run(primary)),
            None => *self.last_offsets.get(primary)?,
        };
        Some((
            SourceTime {
                micros: at.micros - theirs + mine,
            },
            run,
        ))
    }

    /// Which run of its clock a timer is on: how many times the log says it has started.
    /// Crossings from different runs are on different clocks.
    pub fn clock_run(&self, adapter: &AdapterId) -> u32 {
        self.clock_runs.get(adapter).copied().unwrap_or(0)
    }

    /// The crossing a ruling targets, if it exists and belongs to the race the ruling names.
    fn target(&mut self, race: &RaceId, crossing: &LogRef) -> Option<&mut Crossing> {
        self.crossings
            .get_mut(crossing)
            .filter(|found| &found.race == race)
    }

    /// Whether `crossing` is a crossing of `race` — what a ruling must target.
    pub fn is_crossing_of(&self, race: &RaceId, crossing: &LogRef) -> bool {
        self.crossings
            .get(crossing)
            .is_some_and(|found| &found.race == race)
    }

    /// The seats that made at least one crossing in a race.
    pub fn seats(&self, race: &RaceId) -> BTreeSet<(AdapterId, SeatRef)> {
        self.crossings
            .values()
            .filter(|c| &c.race == race)
            .map(|c| (c.adapter.clone(), c.seat.clone()))
            .collect()
    }

    /// One seat's laps in one race, read under the given lap filters.
    pub fn seat(
        &self,
        race: &RaceId,
        adapter: &AdapterId,
        seat: &SeatRef,
        filters: LapFilters,
    ) -> SeatLaps {
        // The seat's crossings in time order. Two at the same instant keep log order.
        let mut crossings: Vec<(&LogRef, &Crossing)> = self
            .crossings
            .iter()
            .filter(|(_, c)| &c.race == race && &c.adapter == adapter && &c.seat == seat)
            .collect();
        // A lap put in by hand was timed on the race's clock: the marshal picked a moment of
        // the race. The timer may have started again since, and that says nothing about the
        // lap. So it is read on the clock run of the race's start, or, where the start was
        // never placed on this timer, of the seat's first crossing from the timer itself.
        let race_run = if filters.start_at.is_some() {
            Some(filters.start_clock_run)
        } else {
            crossings
                .iter()
                .filter(|(_, c)| !c.inserted)
                .map(|(_, c)| c.clock_run)
                .min()
        };
        let run_of = |c: &Crossing| match (c.inserted, race_run) {
            (true, Some(run)) => run,
            _ => c.clock_run,
        };
        // Clock runs in order first: after a restart the timer's clock is back near zero,
        // and those crossings still came later.
        crossings.sort_by_key(|(offset, c)| (run_of(c), c.at.micros, **offset));

        // An alternate's crossing close to one from a timer ranked above it is the same
        // pass heard twice, and adds nothing.
        //
        // - Heard under a second apart, it is the same pass whatever became of the other:
        //   a pass the marshal took out is not put back by its echo. This goes by when
        //   each was heard, so moving a crossing does not turn its echo into a lap.
        // - A minimum lap widens that, because nothing closer than a minimum lap could be
        //   two laps. But only against a crossing that really counts, where it is now. A
        //   false trigger the filters or the marshal threw out must not take a real
        //   pass, heard only by the alternate, down with it.
        //
        // "Really counts" is asked of the same reading the laps come from: the crossings
        // kept so far are read, and each of the next timer's is weighed against that.
        let window = filters
            .min_lap_micros
            .map_or(SAME_PASS_MICROS, |min| min.max(SAME_PASS_MICROS));
        // One reading of a list of crossings, in time order: the laps, and which
        // crossings counted (the hole shot, and the end of every lap and interval).
        let read = |list: &[(&LogRef, &Crossing)]| -> (SeatLaps, BTreeSet<LogRef>) {
            let mut out = SeatLaps::default();
            let mut counted: BTreeSet<LogRef> = BTreeSet::new();
            // The last crossing that counted: where the next lap starts, and which run of the
            // timer's clock it is on.
            let mut previous: Option<(Option<LogRef>, SourceTime, u32)> = None;
            if let (FirstLap::FromTone, Some(tone)) = (filters.first_lap, filters.start_at) {
                out.tone_at = Some(tone);
                previous = Some((None, tone, filters.start_clock_run));
            }
            for (offset, crossing) in list.iter().copied() {
                let clock_run = run_of(crossing);
                if let Some(reason) = crossing.removed {
                    out.uncounted.push(UncountedCrossing {
                        crossing: *offset,
                        at: crossing.at,
                        why: Uncounted::Removed(reason),
                    });
                    continue;
                }
                // A marked restart, a lap put in by hand and a crossing ruled to count are a
                // person's call. No filter leaves one out.
                let ruled = crossing.restart || crossing.by_hand;
                // The start only means something on the clock run it was placed on.
                if !ruled
                    && clock_run == filters.start_clock_run
                    && filters.start_at.is_some_and(|start| {
                        crossing.at.micros
                            < start.micros + filters.ignore_before_micros.unwrap_or(0).max(0)
                    })
                {
                    out.uncounted.push(UncountedCrossing {
                        crossing: *offset,
                        at: crossing.at,
                        why: Uncounted::BeforeStart,
                    });
                    continue;
                }
                let Some((start, started_at, run)) = previous else {
                    out.hole_shot = Some((*offset, crossing.at));
                    counted.insert(*offset);
                    previous = Some((Some(*offset), crossing.at, clock_run));
                    continue;
                };
                if run != clock_run {
                    // The timer restarted in between: the two times are on different clocks.
                    out.intervals.push(Lap {
                        start,
                        end: *offset,
                        started_at,
                        ended_at: crossing.at,
                        kind: LapKind::TimerRestarted,
                    });
                    counted.insert(*offset);
                    previous = Some((Some(*offset), crossing.at, clock_run));
                    continue;
                }
                let too_short = filters
                    .min_lap_micros
                    .is_some_and(|min| crossing.at.micros_since(started_at) < min);
                if too_short && !ruled {
                    out.uncounted.push(UncountedCrossing {
                        crossing: *offset,
                        at: crossing.at,
                        why: Uncounted::UnderMinLap,
                    });
                    continue;
                }
                out.intervals.push(Lap {
                    start,
                    end: *offset,
                    started_at,
                    ended_at: crossing.at,
                    kind: if crossing.restart {
                        LapKind::Restart
                    } else {
                        LapKind::Lap
                    },
                });
                counted.insert(*offset);
                previous = Some((Some(*offset), crossing.at, clock_run));
            }
            (out, counted)
        };
        // A crossing a person has ruled on or moved is theirs: it is never weighed.
        let ruled = |c: &Crossing| c.by_hand || c.restart || c.at != c.heard_at;
        let mut kept: Vec<(&LogRef, &Crossing)> = crossings
            .iter()
            .copied()
            .filter(|(_, c)| c.via.is_none() || ruled(c))
            .collect();
        let mut seconded: BTreeSet<LogRef> = BTreeSet::new();
        let highest = crossings.iter().map(|(_, c)| c.rank()).max().unwrap_or(0);
        for rank in 1..=highest {
            let mut counted = read(&kept).1;
            for (offset, c) in crossings.iter().copied() {
                if c.rank() != rank || ruled(c) {
                    continue;
                }
                let echo = kept.iter().any(|(other_ref, other)| {
                    other.rank() < rank
                        && run_of(other) == run_of(c)
                        && ((other.heard_at.micros - c.heard_at.micros).abs() < SAME_PASS_MICROS
                            || (counted.contains(*other_ref)
                                && (other.at.micros - c.at.micros).abs() < window))
                });
                if echo {
                    seconded.insert(*offset);
                    continue;
                }
                kept.push((offset, c));
                kept.sort_by_key(|(offset, c)| (run_of(c), c.at.micros, **offset));
                // One a person removed is kept to be listed as removed. It changes
                // nothing about what counts.
                if c.removed.is_none() {
                    counted = read(&kept).1;
                }
            }
        }
        // An echo a person removed is listed as removed, so it can be seen and restored.
        kept.extend(
            crossings
                .iter()
                .copied()
                .filter(|(offset, c)| seconded.contains(*offset) && c.removed.is_some()),
        );
        kept.sort_by_key(|(offset, c)| (run_of(c), c.at.micros, **offset));
        let (mut out, _) = read(&kept);
        for (offset, crossing) in &crossings {
            let Some((adapter, _)) = &crossing.via else {
                continue;
            };
            let used = if out.uncounted.iter().any(|u| u.crossing == **offset) {
                AlternateUse::Uncounted
            } else if seconded.contains(offset) {
                AlternateUse::Seconded
            } else {
                AlternateUse::Counted
            };
            out.alternates.push(AlternateCrossing {
                crossing: **offset,
                at: crossing.at,
                adapter: adapter.clone(),
                used,
            });
        }
        out
    }

    /// The split passes of one seat in one race, placed inside its laps, with the speed
    /// through each trap. `laps` is the seat's laps as [`RaceLaps::seat`] gave them: the
    /// same crossings read under other lap filters give other laps, and so other splits.
    ///
    /// A lap's splits are the passes at each split gate between the crossing that started
    /// the lap and the one that ended it. The lap being flown now has them too, from its
    /// start on. Where a gate heard the pilot more than once in a lap, the first pass
    /// from its first-choice timer is the one used.
    ///
    /// A trap's speed is its distance over the time between its two gates **within one
    /// lap**. The start/finish as the first gate is the lap's start; as the second, the
    /// lap's end. A trap whose second gate comes before its first on the course is
    /// crossed over two laps, and gives nothing.
    pub fn splits(&self, race: &RaceId, seat: &SeatRef, laps: &SeatLaps) -> Vec<LapSplits> {
        let Some(timing) = self.timing.get(race) else {
            return Vec::new();
        };
        let passes: Vec<(&LogRef, &SplitPass)> = self
            .split_passes
            .iter()
            .filter(|(_, pass)| &pass.race == race && &pass.seat == seat)
            .collect();
        if passes.is_empty() && timing.traps.is_empty() {
            return Vec::new();
        }
        // Each lap as a stretch of the primary's clock, and after them the lap in the air.
        let mut windows: Vec<(SourceTime, Option<(LogRef, SourceTime)>)> = laps
            .laps()
            .map(|lap| (lap.started_at, Some((lap.end, lap.ended_at))))
            .collect();
        let open_from = match laps.intervals.last() {
            // After a timer restart nothing can be placed until a crossing on the new
            // clock: that crossing ended the unknown stretch, and the next lap starts there.
            Some(last) => Some(last.ended_at),
            None => laps.hole_shot.map(|(_, at)| at).or(laps.tone_at),
        };
        if let Some(start) = open_from {
            windows.push((start, None));
        }
        let mut out = Vec::new();
        for (started_at, end) in windows {
            let inside = |at: SourceTime| {
                at.micros > started_at.micros
                    && end.is_none_or(|(_, ended)| at.micros < ended.micros)
            };
            let mut splits: Vec<Split> = Vec::new();
            for gate in 1..=timing.splits.len() as u32 {
                let heard = passes
                    .iter()
                    .filter(|(_, pass)| pass.gate == gate && inside(pass.at))
                    .min_by_key(|(offset, pass)| (pass.rank, pass.at.micros, **offset));
                if let Some((offset, pass)) = heard {
                    splits.push(Split {
                        gate,
                        pass: **offset,
                        adapter: pass.adapter.clone(),
                        at: pass.at,
                        micros: pass.at.micros_since(started_at),
                    });
                }
            }
            let from_tone = laps.tone_at == Some(started_at);
            let at_gate = |gate: u32, first: bool| -> Option<SourceTime> {
                match gate {
                    0 if first => Some(started_at),
                    0 => end.map(|(_, ended)| ended),
                    gate => splits.iter().find(|s| s.gate == gate).map(|s| s.at),
                }
            };
            let speeds: Vec<TrapSpeed> = timing
                .traps
                .iter()
                .enumerate()
                .filter_map(|(index, trap)| {
                    // A first lap timed from the tone starts with the drone standing on
                    // the pad, not flying through the gate: that is no speed.
                    if trap.from == 0 && from_tone {
                        return None;
                    }
                    let micros = at_gate(trap.to, false)?.micros_since(at_gate(trap.from, true)?);
                    if micros <= 0 || trap.distance_mm == 0 {
                        return None;
                    }
                    let mm_per_s = u128::from(trap.distance_mm) * 1_000_000 / micros as u128;
                    // Two clocks a hair out of step can put two gates almost on top of
                    // each other. A speed no drone flies is that, and is not shown.
                    if mm_per_s > u128::from(MAX_SPEED_MM_PER_S) {
                        return None;
                    }
                    Some(TrapSpeed {
                        trap: index as u32,
                        micros,
                        mm_per_s: u32::try_from(mm_per_s).unwrap_or(u32::MAX),
                    })
                })
                .collect();
            if !splits.is_empty() || !speeds.is_empty() {
                out.push(LapSplits {
                    lap_end: end.map(|(crossing, _)| crossing),
                    started_at,
                    splits,
                    speeds,
                });
            }
        }
        out
    }

    /// The other timers a race is timed by, when it has any.
    pub fn timing(&self, race: &RaceId) -> Option<&RaceTiming> {
        self.timing.get(race)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use gridfpv_events::{GateIndex, Pass};

    const S: i64 = 1_000_000;

    fn race() -> RaceId {
        RaceId("r1".into())
    }

    fn pass_on(race: Option<&str>, seat: &str, at: i64) -> Event {
        Event::Pass(Pass {
            adapter: AdapterId("oft".into()),
            seat: SeatRef(seat.into()),
            at: SourceTime::from_micros(at),
            sequence: None,
            gate: GateIndex::LAP,
            signal: None,
            race: race.map(|r| RaceId(r.into())),
        })
    }

    fn pass(at: i64) -> Event {
        pass_on(Some("r1"), "seat-0", at)
    }

    /// Fold events stored at offsets 0, 1, 2, … and read seat-0 of race r1.
    fn read(events: &[Event], filters: LapFilters) -> SeatLaps {
        let laps = RaceLaps::fold(events.iter().enumerate().map(|(i, e)| (i as u64, e)));
        laps.seat(
            &race(),
            &AdapterId("oft".into()),
            &SeatRef("seat-0".into()),
            filters,
        )
    }

    fn times(laps: &SeatLaps) -> Vec<i64> {
        laps.laps().map(Lap::micros).collect()
    }

    fn none() -> LapFilters {
        LapFilters::default()
    }

    #[test]
    fn laps_are_the_time_between_crossings_and_the_first_is_the_hole_shot() {
        let laps = read(
            &[pass(2 * S), pass(12 * S), pass(21 * S), pass(31 * S)],
            none(),
        );
        assert_eq!(
            laps.hole_shot,
            Some((LogRef(0), SourceTime::from_micros(2 * S)))
        );
        assert_eq!(times(&laps), vec![10 * S, 9 * S, 10 * S]);
        assert_eq!(laps.lap_count(), 3);
        assert_eq!(laps.best_lap_micros(), Some(9 * S));
        assert_eq!(laps.total_micros(), Some(29 * S));
    }

    #[test]
    fn a_seat_with_one_crossing_has_a_hole_shot_and_no_laps() {
        let laps = read(&[pass(2 * S)], none());
        assert!(laps.hole_shot.is_some());
        assert_eq!(laps.lap_count(), 0);
        assert_eq!(laps.best_lap_micros(), None);
        assert_eq!(laps.total_micros(), None);
    }

    #[test]
    fn lap_times_come_from_the_timers_clock_not_log_order() {
        // The same crossings logged out of order (a catch-up after a dropped connection).
        let laps = read(&[pass(21 * S), pass(2 * S), pass(12 * S)], none());
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);
    }

    #[test]
    fn removing_lap_b_leaves_a_alone_and_folds_bs_time_into_c() {
        // Laps A (10 s), B (4 s), C (9 s). Lap B is ended by the crossing at offset 2.
        let mut events = vec![pass(0), pass(10 * S), pass(14 * S), pass(23 * S)];
        assert_eq!(times(&read(&events, none())), vec![10 * S, 4 * S, 9 * S]);

        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(2),
            reason: Some(RemovalReason::FalseDetection),
            note: None,
        });
        let laps = read(&events, none());
        // A is untouched; C now starts where A ended, so B's time is part of C.
        assert_eq!(times(&laps), vec![10 * S, 13 * S]);
        assert_eq!(
            laps.uncounted,
            vec![UncountedCrossing {
                crossing: LogRef(2),
                at: SourceTime::from_micros(14 * S),
                why: Uncounted::Removed(Some(RemovalReason::FalseDetection)),
            }]
        );
    }

    #[test]
    fn the_removal_reason_never_changes_the_result() {
        let base = vec![pass(0), pass(10 * S), pass(14 * S), pass(23 * S)];
        let mut results = Vec::new();
        for reason in [
            None,
            Some(RemovalReason::FalseDetection),
            Some(RemovalReason::IncorrectLap),
            Some(RemovalReason::Other),
        ] {
            let mut events = base.clone();
            events.push(Event::LapRemoved {
                race: race(),
                crossing: LogRef(2),
                reason,
                note: None,
            });
            results.push(times(&read(&events, none())));
        }
        assert!(results.iter().all(|r| *r == vec![10 * S, 13 * S]));
    }

    #[test]
    fn a_removal_can_be_undone() {
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(14 * S),
            pass(23 * S),
            Event::LapRemoved {
                race: race(),
                crossing: LogRef(2),
                reason: None,
                note: None,
            },
            Event::LapRestored {
                race: race(),
                crossing: LogRef(2),
            },
        ];
        let laps = read(&events, none());
        assert_eq!(times(&laps), vec![10 * S, 4 * S, 9 * S]);
        assert!(laps.uncounted.is_empty());
    }

    #[test]
    fn removing_the_hole_shot_makes_the_next_crossing_the_hole_shot() {
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(19 * S),
            Event::LapRemoved {
                race: race(),
                crossing: LogRef(0),
                reason: None,
                note: None,
            },
        ];
        let laps = read(&events, none());
        assert_eq!(
            laps.hole_shot,
            Some((LogRef(1), SourceTime::from_micros(10 * S)))
        );
        assert_eq!(times(&laps), vec![9 * S]);
    }

    #[test]
    fn a_restart_has_no_lap_time_and_a_and_c_both_stand() {
        // Laps A (10 s), B (4 s, the fly-back), C (9 s).
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(14 * S),
            pass(23 * S),
            Event::RestartMarked {
                race: race(),
                crossing: LogRef(2),
            },
        ];
        let laps = read(&events, none());
        // A and C keep their own times. B is not a lap.
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);
        assert_eq!(laps.lap_count(), 2);
        assert_eq!(laps.intervals[1].kind, LapKind::Restart);
        // Time on the clock still runs through the restart.
        assert_eq!(laps.total_micros(), Some(23 * S));
    }

    #[test]
    fn consecutive_laps_may_not_span_a_restart() {
        // 10, 9, [restart 4], 8, 7, 11
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(19 * S),
            pass(23 * S),
            pass(31 * S),
            pass(38 * S),
            pass(49 * S),
            Event::RestartMarked {
                race: race(),
                crossing: LogRef(3),
            },
        ];
        let laps = read(&events, none());
        assert_eq!(times(&laps), vec![10 * S, 9 * S, 8 * S, 7 * S, 11 * S]);
        // Best two in a row: 8 + 7, inside the second stretch.
        assert_eq!(laps.best_consecutive_micros(2), Some(15 * S));
        // Best three in a row can only come from the second stretch: 8 + 7 + 11. The
        // faster 9 + 8 + 7 would span the restart, so it is not allowed.
        assert_eq!(laps.best_consecutive_micros(3), Some(26 * S));
        // No stretch has four laps.
        assert_eq!(laps.best_consecutive_micros(4), None);
        assert_eq!(laps.best_consecutive_micros(0), None);
    }

    #[test]
    fn a_restart_mark_can_be_undone() {
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(14 * S),
            Event::RestartMarked {
                race: race(),
                crossing: LogRef(2),
            },
            Event::RestartUnmarked {
                race: race(),
                crossing: LogRef(2),
            },
        ];
        assert_eq!(times(&read(&events, none())), vec![10 * S, 4 * S]);
    }

    #[test]
    fn best_consecutive_with_no_restart_is_the_best_window() {
        let laps = read(
            &[
                pass(0),
                pass(10 * S),
                pass(18 * S),
                pass(27 * S),
                pass(39 * S),
            ],
            none(),
        );
        assert_eq!(times(&laps), vec![10 * S, 8 * S, 9 * S, 12 * S]);
        assert_eq!(laps.best_consecutive_micros(1), Some(8 * S));
        assert_eq!(laps.best_consecutive_micros(3), Some(27 * S));
    }

    #[test]
    fn an_inserted_crossing_splits_a_lap_and_can_itself_be_removed() {
        // The timer missed a crossing: one 20 s "lap" is really two.
        let mut events = vec![
            pass(0),
            pass(20 * S),
            Event::LapInserted {
                race: race(),
                adapter: AdapterId("oft".into()),
                seat: SeatRef("seat-0".into()),
                at: SourceTime::from_micros(11 * S),
            },
        ];
        assert_eq!(times(&read(&events, none())), vec![11 * S, 9 * S]);
        // The inserted crossing is targeted by the offset of the fact that made it.
        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(2),
            reason: None,
            note: None,
        });
        assert_eq!(times(&read(&events, none())), vec![20 * S]);
    }

    #[test]
    fn adjusting_a_crossing_moves_the_laps_either_side() {
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(20 * S),
            Event::LapAdjusted {
                race: race(),
                crossing: LogRef(1),
                at: SourceTime::from_micros(9 * S),
            },
        ];
        assert_eq!(times(&read(&events, none())), vec![9 * S, 11 * S]);
    }

    #[test]
    fn the_minimum_lap_filters_a_crossing_the_same_way_a_removal_would() {
        // A double-detection 0.5 s after a real crossing.
        let events = vec![pass(0), pass(10 * S), pass(10 * S + S / 2), pass(19 * S)];
        let filters = LapFilters {
            min_lap_micros: Some(2 * S),
            ..LapFilters::default()
        };
        let laps = read(&events, filters);
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(laps.uncounted[0].why, Uncounted::UnderMinLap);
        // The filter is a rule, not a fact: read with no filter, the crossing counts.
        assert_eq!(
            times(&read(&events, none())),
            vec![10 * S, S / 2, 8 * S + S / 2]
        );
    }

    #[test]
    fn the_minimum_lap_is_measured_from_the_last_crossing_that_counted() {
        // Three quick bounces after a real crossing: each is under 2 s from the one that
        // counted (10 s), not merely from the bounce before it.
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(10 * S + 800_000),
            pass(10 * S + 1_600_000),
            pass(10 * S + 2_400_000),
        ];
        let filters = LapFilters {
            min_lap_micros: Some(2 * S),
            ..LapFilters::default()
        };
        let laps = read(&events, filters);
        assert_eq!(times(&laps), vec![10 * S, 2_400_000]);
        assert_eq!(laps.uncounted.len(), 2);
    }

    #[test]
    fn a_marked_restart_is_never_filtered_away() {
        // A fast fly-back under the minimum lap, marked as a restart by the marshal.
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(11 * S),
            pass(20 * S),
            Event::RestartMarked {
                race: race(),
                crossing: LogRef(2),
            },
        ];
        let filters = LapFilters {
            min_lap_micros: Some(2 * S),
            ..LapFilters::default()
        };
        let laps = read(&events, filters);
        assert_eq!(laps.intervals[1].kind, LapKind::Restart);
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);
    }

    #[test]
    fn passes_outside_the_race_and_on_other_seats_are_left_out() {
        let events = vec![
            pass_on(None, "seat-0", 0),       // no race was running
            pass_on(Some("r0"), "seat-0", S), // an earlier race
            pass(2 * S),
            pass_on(Some("r1"), "seat-1", 3 * S),
            pass(12 * S),
        ];
        let laps = read(&events, none());
        assert_eq!(times(&laps), vec![10 * S]);
        let fold = RaceLaps::fold(events.iter().enumerate().map(|(i, e)| (i as u64, e)));
        assert_eq!(fold.seats(&race()).len(), 2);
    }

    #[test]
    fn a_split_gate_pass_is_not_a_lap_crossing() {
        let mut split = match pass(5 * S) {
            Event::Pass(p) => p,
            _ => unreachable!(),
        };
        split.gate = GateIndex(1);
        let laps = read(&[pass(0), Event::Pass(split), pass(10 * S)], none());
        assert_eq!(times(&laps), vec![10 * S]);
    }

    #[test]
    fn a_ruling_that_names_the_wrong_race_or_no_crossing_changes_nothing() {
        let events = vec![
            pass(0),
            pass(10 * S),
            pass(19 * S),
            // Right crossing, wrong race.
            Event::LapRemoved {
                race: RaceId("other".into()),
                crossing: LogRef(1),
                reason: None,
                note: None,
            },
            // No such crossing.
            Event::RestartMarked {
                race: race(),
                crossing: LogRef(99),
            },
        ];
        let fold = RaceLaps::fold(events.iter().enumerate().map(|(i, e)| (i as u64, e)));
        assert!(fold.is_crossing_of(&race(), &LogRef(1)));
        assert!(!fold.is_crossing_of(&RaceId("other".into()), &LogRef(1)));
        assert!(!fold.is_crossing_of(&race(), &LogRef(99)));
        assert_eq!(times(&read(&events, none())), vec![10 * S, 9 * S]);
    }

    #[test]
    fn a_crossing_a_person_put_in_or_ruled_to_count_is_never_filtered_out() {
        // A five second minimum lap, and the first two seconds after the tone ignored.
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            start_at: Some(SourceTime::from_micros(0)),
            ignore_before_micros: Some(2 * S),
            ..LapFilters::default()
        };
        // 1 s is inside the ignored stretch; 12 s is too soon after 10 s.
        let mut events = vec![pass(S), pass(10 * S), pass(12 * S), pass(20 * S)];
        assert_eq!(times(&read(&events, filters)), vec![10 * S]);
        // The marshal rules that the quick one was a real lap.
        events.push(Event::LapCounted {
            race: race(),
            crossing: LogRef(2),
        });
        assert_eq!(times(&read(&events, filters)), vec![2 * S, 8 * S]);
        // And that the early one was the real hole shot.
        events.push(Event::LapCounted {
            race: race(),
            crossing: LogRef(0),
        });
        assert_eq!(times(&read(&events, filters)), vec![9 * S, 2 * S, 8 * S]);
        // A lap put in by hand counts however close it is to the one before it.
        events.push(Event::LapInserted {
            race: race(),
            adapter: AdapterId("oft".into()),
            seat: SeatRef("seat-0".into()),
            at: SourceTime::from_micros(21 * S),
        });
        assert_eq!(times(&read(&events, filters)), vec![9 * S, 2 * S, 8 * S, S]);
        // Removing it is the way back.
        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(2),
            reason: None,
            note: None,
        });
        assert_eq!(times(&read(&events, filters)), vec![9 * S, 10 * S, S]);
    }

    #[test]
    fn by_default_the_first_crossing_is_the_hole_shot_even_when_the_tone_is_known() {
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(S)),
            ..LapFilters::default()
        };
        let laps = read(&[pass(3 * S), pass(13 * S)], filters);
        assert_eq!(times(&laps), vec![10 * S]);
        assert!(laps.hole_shot.is_some());
        assert_eq!(laps.tone_at, None);
    }

    #[test]
    fn timed_from_the_tone_the_first_crossing_ends_lap_one() {
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(S)),
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        let laps = read(&[pass(3 * S), pass(13 * S)], filters);
        assert_eq!(times(&laps), vec![2 * S, 10 * S]);
        assert_eq!(laps.hole_shot, None);
        assert_eq!(laps.intervals[0].start, None);
        assert_eq!(laps.intervals[1].start, Some(LogRef(0)));
        // The total runs from the tone.
        assert_eq!(laps.total_micros(), Some(12 * S));
    }

    #[test]
    fn timing_from_the_tone_falls_back_to_the_hole_shot_when_the_tone_is_not_known() {
        let filters = LapFilters {
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        let laps = read(&[pass(3 * S), pass(13 * S)], filters);
        assert_eq!(times(&laps), vec![10 * S]);
        assert!(laps.hole_shot.is_some());
    }

    #[test]
    fn a_crossing_before_the_start_tone_is_left_out_and_kept_for_the_marshal() {
        // A pilot drifted through the gate during staging.
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(5 * S)),
            ..LapFilters::default()
        };
        let laps = read(&[pass(2 * S), pass(7 * S), pass(17 * S)], filters);
        assert_eq!(
            laps.hole_shot,
            Some((LogRef(1), SourceTime::from_micros(7 * S)))
        );
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(laps.uncounted[0].why, Uncounted::BeforeStart);
    }

    #[test]
    fn a_timer_restart_mid_race_keeps_the_laps_either_side_and_times_nothing_across_it() {
        let session = |name: &str| Event::SessionStarted {
            adapter: AdapterId("oft".into()),
            session: gridfpv_events::SessionId(name.into()),
        };
        // The timer starts, the race is placed 50 s into its clock, and two laps are flown.
        // Then the timer restarts: its clock is back near zero. Two more crossings follow.
        let events = vec![
            session("boot-1"),
            pass(52 * S),
            pass(62 * S),
            pass(71 * S),
            session("boot-2"),
            pass(3 * S),
            pass(12 * S),
        ];
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(50 * S)),
            start_clock_run: 1,
            ..LapFilters::default()
        };
        let laps = read(&events, filters);
        // Nothing after the restart is thrown away as "before the start".
        assert!(laps.uncounted.is_empty(), "{:?}", laps.uncounted);
        let kinds: Vec<LapKind> = laps.intervals.iter().map(|lap| lap.kind).collect();
        assert_eq!(
            kinds,
            vec![
                LapKind::Lap,
                LapKind::Lap,
                LapKind::TimerRestarted,
                LapKind::Lap
            ]
        );
        assert_eq!(times(&laps), vec![10 * S, 9 * S, 9 * S]);
        // A run of consecutive laps cannot span the restart.
        assert_eq!(laps.best_consecutive_micros(2), Some(19 * S));
        assert_eq!(laps.best_consecutive_micros(3), None);
        // And there is no one clock to give a total on.
        assert_eq!(laps.total_micros(), None);
    }

    #[test]
    fn the_director_starting_again_is_not_the_timer_starting_again() {
        let session = |name: &str| Event::SessionStarted {
            adapter: AdapterId("oft".into()),
            session: SessionId(name.into()),
        };
        // The Director is stopped and started mid-race (an update, say). The timer never
        // went away: it names the same session, and its clock ran on.
        let events = vec![
            session("boot-1"),
            pass(52 * S),
            pass(62 * S),
            session("boot-1"),
            pass(71 * S),
        ];
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(50 * S)),
            start_clock_run: 1,
            ..LapFilters::default()
        };
        let laps = read(&events, filters);
        assert!(
            laps.intervals.iter().all(Lap::is_lap),
            "{:?}",
            laps.intervals
        );
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);
        assert_eq!(laps.total_micros(), Some(19 * S));
    }

    #[test]
    fn a_lap_added_by_hand_after_the_timer_restarted_is_still_on_the_race_s_clock() {
        let session = |name: &str| Event::SessionStarted {
            adapter: AdapterId("oft".into()),
            session: SessionId(name.into()),
        };
        // The timer missed the hole shot: the first crossing it reported ended lap 1. Later
        // the timer was restarted, and only then did the marshal add the missed crossing,
        // 2 s into the race.
        let events = vec![
            session("boot-1"),
            pass(62 * S),
            pass(71 * S),
            session("boot-2"),
            Event::LapInserted {
                race: race(),
                adapter: AdapterId("oft".into()),
                seat: SeatRef("seat-0".into()),
                at: SourceTime::from_micros(52 * S),
            },
        ];
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(50 * S)),
            start_clock_run: 1,
            ..LapFilters::default()
        };
        let laps = read(&events, filters);
        // It is the hole shot, and the two laps after it are laps: nothing is "timer
        // restarted".
        assert_eq!(
            laps.hole_shot.map(|(_, at)| at),
            Some(SourceTime::from_micros(52 * S))
        );
        assert!(
            laps.intervals.iter().all(Lap::is_lap),
            "{:?}",
            laps.intervals
        );
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);

        // The same where the start was never placed on this timer's clock: the added lap
        // goes with the crossings the timer itself reported.
        let laps = read(&events, LapFilters::default());
        assert!(
            laps.intervals.iter().all(Lap::is_lap),
            "{:?}",
            laps.intervals
        );
        assert_eq!(times(&laps), vec![10 * S, 9 * S]);
    }

    #[test]
    fn a_crossing_before_the_start_is_only_filtered_on_the_clock_the_start_was_placed_on() {
        let session = Event::SessionStarted {
            adapter: AdapterId("oft".into()),
            session: gridfpv_events::SessionId("boot-1".into()),
        };
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(50 * S)),
            start_clock_run: 1,
            ..LapFilters::default()
        };
        let laps = read(
            &[session, pass(49 * S), pass(52 * S), pass(62 * S)],
            filters,
        );
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(laps.uncounted[0].why, Uncounted::BeforeStart);
        assert_eq!(times(&laps), vec![10 * S]);
    }
}

/// More than one timer: alternates at the start/finish, split gates and speed traps.
#[cfg(test)]
mod timing_tests {
    use super::*;
    use gridfpv_events::{
        GateIndex, LineupEntry, PhaseId, RaceSetup, SeatPair, SpeedTrap, SplitGate, StartOwner,
        TimingSource,
    };

    const S: i64 = 1_000_000;
    /// Each timer's clock minus the Director's. They are far apart on purpose: a time
    /// that was not converted is then plainly wrong.
    const PRIMARY_OFFSET: i64 = 1_000 * S;
    const ALT_OFFSET: i64 = 50 * S;
    const ALT2_OFFSET: i64 = -7 * S;
    const SPLIT_OFFSET: i64 = 300 * S;

    fn id(name: &str) -> AdapterId {
        AdapterId(name.into())
    }

    fn race() -> RaceId {
        RaceId("r1".into())
    }

    fn source(adapter: &str, gate: u32) -> TimingSource {
        TimingSource {
            adapter: id(adapter),
            gate: GateIndex(gate),
            // The other timer calls its seats "0" and "1"; the primary "seat-0", "seat-1".
            seats: vec![
                SeatPair {
                    seat: SeatRef("seat-0".into()),
                    theirs: SeatRef("0".into()),
                },
                SeatPair {
                    seat: SeatRef("seat-1".into()),
                    theirs: SeatRef("1".into()),
                },
            ],
        }
    }

    fn timing() -> RaceTiming {
        RaceTiming {
            primary: id("oft"),
            alternates: vec![source("alt", 0), source("alt2", 0)],
            splits: vec![
                SplitGate {
                    name: "Split 1".into(),
                    sources: vec![source("s1", 0), source("s1b", 0)],
                },
                SplitGate {
                    name: "Split 2".into(),
                    sources: vec![source("s2", 0)],
                },
            ],
            traps: Vec::new(),
            speed_unit: Default::default(),
        }
    }

    fn started(timing: Option<RaceTiming>) -> Event {
        Event::RaceStarted {
            setup: RaceSetup {
                race: race(),
                heat: PhaseId("heat".into()),
                lineup: vec![LineupEntry {
                    adapter: id("oft"),
                    seat: SeatRef("seat-0".into()),
                    pilot: None,
                }],
                owner: StartOwner::Grid,
                timing,
            },
        }
    }

    fn offset(adapter: &str, offset_micros: i64) -> Event {
        Event::ClockOffset {
            adapter: id(adapter),
            offset_micros,
            error_micros: 500,
        }
    }

    /// The usual start of a log: every timer measured, then the race.
    fn opening(timing: RaceTiming) -> Vec<Event> {
        vec![
            offset("oft", PRIMARY_OFFSET),
            offset("alt", ALT_OFFSET),
            offset("alt2", ALT2_OFFSET),
            offset("s1", SPLIT_OFFSET),
            offset("s1b", SPLIT_OFFSET),
            offset("s2", SPLIT_OFFSET),
            started(Some(timing)),
        ]
    }

    /// A pass heard by `adapter` on its seat `seat`, at `director` on the Director's
    /// clock. The pass carries the time on the timer's own clock, as a real one does.
    fn heard_on(adapter: &str, seat: &str, gate: u32, director: i64) -> Event {
        let clock = match adapter {
            "oft" => PRIMARY_OFFSET,
            "alt" => ALT_OFFSET,
            "alt2" => ALT2_OFFSET,
            _ => SPLIT_OFFSET,
        };
        Event::Pass(Pass {
            adapter: id(adapter),
            seat: SeatRef(seat.into()),
            at: SourceTime::from_micros(director + clock),
            sequence: None,
            gate: GateIndex(gate),
            signal: None,
            race: Some(race()),
        })
    }

    fn primary(director: i64) -> Event {
        heard_on("oft", "seat-0", 0, director)
    }

    fn alt(director: i64) -> Event {
        heard_on("alt", "0", 0, director)
    }

    fn alt2(director: i64) -> Event {
        heard_on("alt2", "0", 0, director)
    }

    fn split(adapter: &str, director: i64) -> Event {
        heard_on(adapter, "0", 0, director)
    }

    fn fold(events: &[Event]) -> RaceLaps {
        RaceLaps::fold(events.iter().enumerate().map(|(i, e)| (i as u64, e)))
    }

    fn read_with(events: &[Event], filters: LapFilters) -> SeatLaps {
        fold(events).seat(&race(), &id("oft"), &SeatRef("seat-0".into()), filters)
    }

    fn read(events: &[Event]) -> SeatLaps {
        read_with(events, LapFilters::default())
    }

    fn times(laps: &SeatLaps) -> Vec<i64> {
        laps.laps().map(Lap::micros).collect()
    }

    fn uses(laps: &SeatLaps) -> Vec<AlternateUse> {
        laps.alternates.iter().map(|a| a.used).collect()
    }

    fn splits_of(events: &[Event]) -> Vec<LapSplits> {
        let laps = fold(events);
        let seat = laps.seat(
            &race(),
            &id("oft"),
            &SeatRef("seat-0".into()),
            LapFilters::default(),
        );
        laps.splits(&race(), &SeatRef("seat-0".into()), &seat)
    }

    // --- Alternates ---------------------------------------------------------------

    #[test]
    fn a_pass_both_timers_heard_is_one_pass_and_the_primarys_time_is_used() {
        let mut events = opening(timing());
        // The alternate hears each pass a little off the primary: early, late, late.
        events.extend([
            primary(10 * S),
            alt(10 * S - 40_000),
            primary(20 * S),
            alt(20 * S + 90_000),
            primary(31 * S),
            alt(31 * S + 300_000),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S, 11 * S]);
        assert_eq!(
            laps.hole_shot.map(|(_, at)| at.micros),
            Some(10 * S + PRIMARY_OFFSET)
        );
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 3]);
        assert!(laps.uncounted.is_empty());
    }

    #[test]
    fn a_pass_only_the_alternate_heard_counts_with_its_time_on_the_primarys_clock() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S + 20_000),
            // The primary missed this one.
            alt(20 * S + 20_000),
            primary(31 * S),
            alt(31 * S + 20_000),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S + 20_000, 11 * S - 20_000]);
        let stood_in = &laps.alternates[1];
        assert_eq!(stood_in.used, AlternateUse::Counted);
        assert_eq!(stood_in.adapter, id("alt"));
        // The lap it ended is the first one, and it ends at the alternate's crossing.
        assert_eq!(laps.intervals[0].end, stood_in.crossing);
        assert_eq!(stood_in.at.micros, 20 * S + 20_000 + PRIMARY_OFFSET);
        assert_eq!(
            uses(&laps),
            vec![
                AlternateUse::Seconded,
                AlternateUse::Counted,
                AlternateUse::Seconded
            ]
        );
    }

    #[test]
    fn a_primary_that_never_reports_leaves_the_whole_race_to_the_alternate() {
        let mut events = opening(timing());
        events.extend([alt(10 * S), alt(19 * S), alt(27 * S)]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![9 * S, 8 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted; 3]);
        // The seat is still the lineup's seat on the primary, and nothing is filed under
        // the alternate's own name.
        let seats = fold(&events).seats(&race());
        assert_eq!(
            seats.into_iter().collect::<Vec<_>>(),
            vec![(id("oft"), SeatRef("seat-0".into()))]
        );
    }

    #[test]
    fn a_primary_that_goes_quiet_part_way_is_carried_on_by_the_alternate() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            primary(20 * S),
            alt(20 * S),
            // The primary is unplugged. No switch is thrown.
            alt(30 * S),
            alt(41 * S),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S, 10 * S, 11 * S]);
    }

    #[test]
    fn an_alternate_that_fires_early_never_takes_the_pass_from_the_primary() {
        // 0.8 s early: without the same-pass rule the alternate's crossing would count
        // and the primary's would be the one left out.
        let mut events = opening(timing());
        events.extend([
            alt(10 * S - 800_000),
            primary(10 * S),
            alt(20 * S - 800_000),
            primary(20 * S),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(
            laps.hole_shot.map(|(_, at)| at.micros),
            Some(10 * S + PRIMARY_OFFSET)
        );
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 2]);
    }

    #[test]
    fn log_order_does_not_decide_which_timer_is_used() {
        // The alternate's passes all arrive first.
        let mut events = opening(timing());
        events.extend([
            alt(10 * S),
            alt(20 * S),
            primary(10 * S + 5_000),
            primary(20 * S),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S - 5_000]);
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 2]);
    }

    #[test]
    fn a_stray_crossing_from_an_alternate_outside_the_window_counts_with_no_minimum_lap() {
        // Three seconds after a real pass and nothing near it on the primary. With no
        // minimum lap nothing says it is not a lap, so it is one, marked for the marshal.
        let mut events = opening(timing());
        events.extend([primary(10 * S), alt(13 * S), primary(20 * S)]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![3 * S, 7 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted]);
    }

    #[test]
    fn the_minimum_lap_widens_the_window_so_the_primary_wins_inside_it() {
        // The same stray under a 5 s minimum lap: it is within a minimum lap of a
        // crossing the primary heard, so it adds nothing. It is on neither side's list
        // of filtered laps: it was never a candidate.
        let mut events = opening(timing());
        events.extend([primary(10 * S), alt(13 * S), alt(17 * S), primary(20 * S)]);
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        };
        let laps = read_with(&events, filters);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 2]);
        assert!(laps.uncounted.is_empty());
    }

    #[test]
    fn an_alternates_crossing_that_stands_alone_is_still_under_the_minimum_lap() {
        // The primary is quiet. The alternate bounces: 10 s, 12 s, 21 s under a 5 s
        // minimum lap. The 12 s one is filtered like any crossing, and can be restored.
        let mut events = opening(timing());
        events.extend([alt(10 * S), alt(12 * S), alt(21 * S)]);
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        };
        let laps = read_with(&events, filters);
        assert_eq!(times(&laps), vec![11 * S]);
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(laps.uncounted[0].why, Uncounted::UnderMinLap);
        assert_eq!(
            uses(&laps),
            vec![
                AlternateUse::Counted,
                AlternateUse::Uncounted,
                AlternateUse::Counted
            ]
        );
    }

    #[test]
    fn the_second_alternate_is_used_only_when_the_first_did_not_hear_it() {
        let mut events = opening(timing());
        events.extend([
            // Hole shot: all three.
            primary(10 * S),
            alt(10 * S + 10_000),
            alt2(10 * S + 30_000),
            // Lap 1: the two alternates. The first is used.
            alt2(20 * S - 100_000),
            alt(20 * S + 50_000),
            // Lap 2: only the second alternate.
            alt2(30 * S),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S + 50_000, 10 * S - 50_000]);
        let by: Vec<(&str, AlternateUse)> = laps
            .alternates
            .iter()
            .map(|a| (a.adapter.0.as_str(), a.used))
            .collect();
        assert_eq!(
            by,
            vec![
                ("alt", AlternateUse::Seconded),
                ("alt2", AlternateUse::Seconded),
                ("alt2", AlternateUse::Seconded),
                ("alt", AlternateUse::Counted),
                ("alt2", AlternateUse::Counted),
            ]
        );
    }

    #[test]
    fn a_pass_the_marshal_removed_is_not_put_back_by_the_alternate_that_also_heard_it() {
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([
            primary(10 * S),
            alt(10 * S),
            // A false pass both timers heard (index first + 2).
            primary(15 * S),
            alt(15 * S + 10_000),
            primary(20 * S),
            alt(20 * S),
        ]);
        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(first + 2),
            reason: None,
            note: None,
        });
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 3]);
    }

    #[test]
    fn an_alternates_crossing_can_be_removed_and_restored_like_any_other() {
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([primary(10 * S), alt(20 * S), primary(30 * S)]);
        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(first + 1),
            reason: None,
            note: None,
        });
        let removed = read(&events);
        assert_eq!(times(&removed), vec![20 * S]);
        assert_eq!(uses(&removed), vec![AlternateUse::Uncounted]);
        assert!(matches!(removed.uncounted[0].why, Uncounted::Removed(_)));

        events.push(Event::LapRestored {
            race: race(),
            crossing: LogRef(first + 1),
        });
        let restored = read(&events);
        assert_eq!(times(&restored), vec![10 * S, 10 * S]);
        assert_eq!(uses(&restored), vec![AlternateUse::Counted]);
    }

    #[test]
    fn a_person_can_rule_that_a_seconded_crossing_counts() {
        // The primary heard a pass at 10 s; the alternate heard one 0.9 s later that the
        // marshal says was a second, real pass (a very short course).
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([primary(10 * S), alt(10 * S + 900_000), primary(20 * S)]);
        assert_eq!(times(&read(&events)), vec![10 * S]);
        events.push(Event::LapCounted {
            race: race(),
            crossing: LogRef(first + 1),
        });
        let laps = read(&events);
        assert_eq!(times(&laps), vec![900_000, 10 * S - 900_000]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted]);
    }

    #[test]
    fn a_lap_put_in_by_hand_is_not_doubled_by_the_alternate_that_heard_it() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), alt(20 * S + 30_000), primary(30 * S)]);
        // Before the marshal acts the alternate's pass stands in.
        assert_eq!(times(&read(&events)).len(), 2);
        events.push(Event::LapInserted {
            race: race(),
            adapter: id("oft"),
            seat: SeatRef("seat-0".into()),
            at: SourceTime::from_micros(20 * S + PRIMARY_OFFSET),
        });
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S, 10 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded]);
    }

    #[test]
    fn an_alternates_crossing_can_be_moved_and_it_stays_on_the_primarys_clock() {
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([primary(10 * S), alt(20 * S), primary(30 * S)]);
        events.push(Event::LapAdjusted {
            race: race(),
            crossing: LogRef(first + 1),
            at: SourceTime::from_micros(19 * S + PRIMARY_OFFSET),
        });
        assert_eq!(times(&read(&events)), vec![9 * S, 11 * S]);
    }

    #[test]
    fn an_alternate_whose_clock_was_never_measured_gives_nothing() {
        let mut events = vec![offset("oft", PRIMARY_OFFSET), started(Some(timing()))];
        events.extend([primary(10 * S), alt(20 * S), primary(30 * S)]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![20 * S]);
        assert!(laps.alternates.is_empty());
    }

    #[test]
    fn with_a_primary_whose_clock_was_never_measured_an_alternate_gives_nothing() {
        // The primary is a timer that never says how its clock runs. Its own laps are
        // as good as ever. The alternate's passes cannot be put beside them.
        let mut events = vec![offset("alt", ALT_OFFSET), started(Some(timing()))];
        events.extend([primary(10 * S), alt(20 * S), primary(30 * S)]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![20 * S]);
        assert!(laps.alternates.is_empty());
    }

    #[test]
    fn a_seat_of_the_alternate_that_stands_for_no_primary_seat_is_that_seats_own() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            // The alternate's seat "7" stands for no seat of the primary. A heat can mix
            // timers, so it may be a seat of the lineup in its own right: a pilot put on
            // the alternate timer by name.
            heard_on("alt", "7", 0, 20 * S + ALT_OFFSET),
            primary(30 * S),
            heard_on("alt", "7", 0, 28 * S + ALT_OFFSET),
        ]);
        let all = fold(&events);
        // It is no pass of the primary's seat.
        let laps = read(&events);
        assert_eq!(times(&laps), vec![20 * S]);
        assert!(laps.alternates.is_empty());
        // It is its own seat's, on its own timer's clock.
        let own = all.seat(
            &race(),
            &id("alt"),
            &SeatRef("7".into()),
            LapFilters::default(),
        );
        assert_eq!(times(&own), vec![8 * S]);
        assert!(own.alternates.is_empty());
    }

    #[test]
    fn a_false_trigger_the_minimum_lap_filters_does_not_take_the_alternates_real_pass_with_it() {
        // Minimum lap 5 s. The primary hears the hole shot at 10 s, then a false trigger
        // at 13 s, which is filtered. The real end of the lap, at 17 s, is heard by the
        // alternate only. It is 4 s from the false trigger, inside a minimum lap, but
        // the false trigger does not stand, so it cannot be the same pass.
        let mut events = opening(timing());
        events.extend([primary(10 * S), primary(13 * S), alt(17 * S)]);
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        };
        let laps = read_with(&events, filters);
        assert_eq!(times(&laps), vec![7 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted]);
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(laps.uncounted[0].why, Uncounted::UnderMinLap);
    }

    #[test]
    fn a_false_trigger_the_marshal_removed_does_not_take_the_alternates_real_pass_with_it() {
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([primary(10 * S), primary(14 * S), alt(17 * S)]);
        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(first + 1),
            reason: None,
            note: None,
        });
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        };
        let laps = read_with(&events, filters);
        // 17 s is three seconds from the removed crossing: not its echo. It counts.
        assert_eq!(times(&laps), vec![7 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted]);
    }

    #[test]
    fn a_crossing_before_the_start_does_not_take_the_alternates_hole_shot_with_it() {
        // The race starts at 10 s. The primary fires at 9 s, before the start, and misses
        // the real hole shot at 12 s, which the alternate hears. Minimum lap 5 s.
        let mut events = opening(timing());
        events.extend([primary(9 * S), alt(12 * S), primary(22 * S)]);
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(10 * S + PRIMARY_OFFSET)),
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        };
        let laps = read_with(&events, filters);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted]);
    }

    fn five_second_minimum() -> LapFilters {
        LapFilters {
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        }
    }

    #[test]
    fn with_the_primary_quiet_one_alternates_false_trigger_does_not_cost_the_other_a_real_pass() {
        // The primary has died and two backups run. The first hears 10 s, fires falsely
        // at 13 s (filtered), and misses 17 s. The second hears 17 s. That is a lap.
        let mut events = opening(timing());
        events.extend([alt(10 * S), alt(13 * S), alt2(17 * S)]);
        let laps = read_with(&events, five_second_minimum());
        assert_eq!(times(&laps), vec![7 * S]);
        assert_eq!(
            uses(&laps),
            vec![
                AlternateUse::Counted,
                AlternateUse::Uncounted,
                AlternateUse::Counted
            ]
        );
    }

    #[test]
    fn a_primary_crossing_a_ruled_stand_in_pushed_out_does_not_take_the_next_real_pass() {
        // Primary 10 s. The alternate's 20 s is ruled to count. The primary's 22 s is then
        // under the minimum lap and does not count. So the alternate's 26 s is not within
        // a minimum lap of anything that counts: it is the next lap.
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([primary(10 * S), alt(20 * S), primary(22 * S), alt(26 * S)]);
        events.push(Event::LapCounted {
            race: race(),
            crossing: LogRef(first + 1),
        });
        let laps = read_with(&events, five_second_minimum());
        assert_eq!(times(&laps), vec![10 * S, 6 * S]);
        assert_eq!(laps.uncounted.len(), 1);
        assert_eq!(laps.uncounted[0].why, Uncounted::UnderMinLap);
    }

    #[test]
    fn a_stand_in_the_marshal_moved_is_theirs_and_the_laps_are_read_from_where_it_is_now() {
        // The alternate alone heard 16 s; the marshal moved it to 18 s. The primary's
        // 22 s is now under the minimum lap from it. The alternate's 26.5 s is the next
        // lap: 8.5 s after the moved crossing.
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([
            primary(10 * S),
            alt(16 * S),
            primary(22 * S),
            alt(26 * S + S / 2),
        ]);
        events.push(Event::LapAdjusted {
            race: race(),
            crossing: LogRef(first + 1),
            at: SourceTime::from_micros(18 * S + PRIMARY_OFFSET),
        });
        let laps = read_with(&events, five_second_minimum());
        assert_eq!(times(&laps), vec![8 * S, 8 * S + S / 2]);
    }

    #[test]
    fn the_minimum_lap_is_measured_from_where_a_moved_crossing_is_now() {
        // The primary heard 20 s; the marshal moved it to 17 s. The alternate alone heard
        // 24.5 s: 4.5 s from where the crossing was heard, 7.5 s from where it is. It is
        // not that crossing's echo (more than a second from it) and it is a full lap on.
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([primary(10 * S), primary(20 * S), alt(24 * S + S / 2)]);
        events.push(Event::LapAdjusted {
            race: race(),
            crossing: LogRef(first + 1),
            at: SourceTime::from_micros(17 * S + PRIMARY_OFFSET),
        });
        let laps = read_with(&events, five_second_minimum());
        assert_eq!(times(&laps), vec![7 * S, 7 * S + S / 2]);
        assert_eq!(uses(&laps), vec![AlternateUse::Counted]);
    }

    #[test]
    fn a_pass_both_timers_heard_never_counts_twice_whatever_the_minimum_lap() {
        // The echo arrives up to just under a second either side of the primary's
        // crossing, with and without a minimum lap. It is always one pass.
        for filters in [LapFilters::default(), five_second_minimum()] {
            for apart in [-990_000, -20_000, 0, 20_000, 990_000] {
                let mut events = opening(timing());
                events.extend([
                    primary(10 * S),
                    alt(10 * S + apart),
                    primary(20 * S),
                    alt(20 * S + apart),
                    primary(30 * S),
                    alt(30 * S + apart),
                ]);
                let laps = read_with(&events, filters);
                assert_eq!(times(&laps), vec![10 * S, 10 * S], "{apart}");
                assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 3], "{apart}");
            }
        }
    }

    #[test]
    fn moving_a_crossing_does_not_turn_the_alternates_echo_of_it_into_a_lap() {
        // Both timers hear both passes, 20 ms apart. The marshal moves the second
        // crossing two seconds later. The alternate's echo of it, still at 20.02 s, is
        // the same pass it always was: one lap, not two.
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([
            primary(10 * S),
            alt(10 * S + 20_000),
            primary(20 * S),
            alt(20 * S + 20_000),
        ]);
        events.push(Event::LapAdjusted {
            race: race(),
            crossing: LogRef(first + 2),
            at: SourceTime::from_micros(22 * S + PRIMARY_OFFSET),
        });
        let laps = read(&events);
        assert_eq!(times(&laps), vec![12 * S]);
        assert_eq!(uses(&laps), vec![AlternateUse::Seconded; 2]);
    }

    #[test]
    fn each_seat_gets_only_its_own_pilots_passes_from_the_alternate() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            heard_on("oft", "seat-1", 0, 11 * S),
            // Seat "1" on the alternate is seat-1 of the lineup.
            heard_on("alt", "1", 0, 21 * S),
            alt(22 * S),
        ]);
        let all = fold(&events);
        let seat = |name: &str| {
            all.seat(
                &race(),
                &id("oft"),
                &SeatRef(name.into()),
                LapFilters::default(),
            )
        };
        assert_eq!(times(&seat("seat-0")), vec![12 * S]);
        assert_eq!(times(&seat("seat-1")), vec![10 * S]);
    }

    #[test]
    fn a_race_with_no_other_timers_reads_another_timers_passes_as_that_timers_own() {
        // As it was before there were alternates: nothing is merged.
        let mut events = opening(timing());
        events.pop();
        events.push(started(None));
        events.extend([primary(10 * S), alt(15 * S), primary(20 * S)]);
        let all = fold(&events);
        assert_eq!(times(&read(&events)), vec![10 * S]);
        assert!(read(&events).alternates.is_empty());
        assert_eq!(all.seats(&race()).len(), 2);
    }

    #[test]
    fn a_clock_measured_again_places_later_passes_by_the_new_measurement() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), alt(10 * S)]);
        // The alternate's clock is found to be 2 ms further on than first thought. A
        // pass it then stamps 20 s + old offset + 2 ms happened at 20 s.
        events.push(offset("alt", ALT_OFFSET + 2_000));
        events.push(Event::Pass(Pass {
            adapter: id("alt"),
            seat: SeatRef("0".into()),
            at: SourceTime::from_micros(20 * S + ALT_OFFSET + 2_000),
            sequence: None,
            gate: GateIndex::LAP,
            signal: None,
            race: Some(race()),
        }));
        assert_eq!(times(&read(&events)), vec![10 * S]);
    }

    fn session(adapter: &str, session: &str) -> Event {
        Event::SessionStarted {
            adapter: id(adapter),
            session: SessionId(session.into()),
        }
    }

    #[test]
    fn while_the_primary_restarts_the_alternate_carries_on_on_the_old_clock() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            primary(20 * S),
            alt(20 * S),
            // The primary loses power and comes back. Its clock begins again.
            session("oft", "second"),
            alt(30 * S),
            alt(40 * S),
        ]);
        let laps = read(&events);
        // Nothing is lost and nothing is doubled: four crossings, three laps.
        assert_eq!(times(&laps), vec![10 * S, 10 * S, 10 * S]);
        assert!(
            laps.intervals
                .iter()
                .all(|lap| lap.kind != LapKind::TimerRestarted)
        );
    }

    #[test]
    fn once_the_restarted_primary_is_measured_both_timers_are_on_its_new_clock() {
        let new_offset = 3 * S;
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            session("oft", "second"),
            alt(20 * S),
            offset("oft", new_offset),
        ]);
        // On the new clock: the primary and the alternate hear the same pass at 30 s,
        // then the primary alone at 40 s.
        let on_new = |director: i64| {
            Event::Pass(Pass {
                adapter: id("oft"),
                seat: SeatRef("seat-0".into()),
                at: SourceTime::from_micros(director + new_offset),
                sequence: None,
                gate: GateIndex::LAP,
                signal: None,
                race: Some(race()),
            })
        };
        events.extend([on_new(30 * S), alt(30 * S + 10_000), on_new(40 * S)]);
        let laps = read(&events);
        let kinds: Vec<LapKind> = laps.intervals.iter().map(|lap| lap.kind).collect();
        // 10 → 20 is a lap on the old clock. 20 → 30 crosses the restart, so its time
        // is not known. 30 → 40 is a lap on the new clock.
        assert_eq!(
            kinds,
            vec![LapKind::Lap, LapKind::TimerRestarted, LapKind::Lap]
        );
        assert_eq!(times(&laps), vec![10 * S, 10 * S]);
        // The alternate's 30 s pass is the primary's 30 s pass, on the new clock.
        assert_eq!(laps.alternates.last().unwrap().used, AlternateUse::Seconded);
    }

    #[test]
    fn an_alternate_that_restarts_gives_nothing_until_its_clock_is_measured_again() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            session("alt", "second"),
            // Stamped on a clock nobody has measured: it cannot be placed.
            Event::Pass(Pass {
                adapter: id("alt"),
                seat: SeatRef("0".into()),
                at: SourceTime::from_micros(4 * S),
                sequence: None,
                gate: GateIndex::LAP,
                signal: None,
                race: Some(race()),
            }),
            offset("alt", ALT_OFFSET),
            alt(30 * S),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![20 * S]);
        assert_eq!(laps.alternates.len(), 1);
    }

    #[test]
    fn a_crossing_from_an_alternate_before_the_start_is_left_out_like_any_other() {
        let mut events = opening(timing());
        events.extend([alt(4 * S), alt(10 * S), alt(20 * S)]);
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(5 * S + PRIMARY_OFFSET)),
            ..LapFilters::default()
        };
        let laps = read_with(&events, filters);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(laps.uncounted[0].why, Uncounted::BeforeStart);
        assert_eq!(laps.alternates[0].used, AlternateUse::Uncounted);
    }

    #[test]
    fn timed_from_the_tone_an_alternate_can_end_lap_one() {
        let mut events = opening(timing());
        events.extend([alt(12 * S), primary(22 * S)]);
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(5 * S + PRIMARY_OFFSET)),
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        assert_eq!(times(&read_with(&events, filters)), vec![7 * S, 10 * S]);
    }

    // --- Split gates --------------------------------------------------------------

    #[test]
    fn a_pass_at_a_split_gate_is_never_a_lap() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), split("s1", 14 * S), split("s2", 17 * S)]);
        let laps = read(&events);
        assert_eq!(laps.lap_count(), 0);
        assert!(laps.alternates.is_empty());
        assert_eq!(fold(&events).seats(&race()).len(), 1);
    }

    #[test]
    fn a_laps_splits_are_the_passes_between_its_two_crossings() {
        let mut events = opening(timing());
        events.extend([
            // Before the hole shot: part of no lap.
            split("s2", 8 * S),
            primary(10 * S),
            split("s1", 13 * S),
            split("s2", 17 * S),
            primary(20 * S),
            split("s1", 24 * S),
            split("s2", 26 * S),
            primary(30 * S),
            // The lap in the air.
            split("s1", 33 * S + 500_000),
        ]);
        let splits = splits_of(&events);
        let read: Vec<(bool, Vec<(u32, i64)>)> = splits
            .iter()
            .map(|lap| {
                (
                    lap.lap_end.is_some(),
                    lap.splits.iter().map(|s| (s.gate, s.micros)).collect(),
                )
            })
            .collect();
        assert_eq!(
            read,
            vec![
                (true, vec![(1, 3 * S), (2, 7 * S)]),
                (true, vec![(1, 4 * S), (2, 6 * S)]),
                (false, vec![(1, 3 * S + 500_000)]),
            ]
        );
        // The lap each belongs to is named by the crossing that ended it.
        let laps = read_laps(&events);
        assert_eq!(splits[0].lap_end, Some(laps.intervals[0].end));
        assert_eq!(splits[1].lap_end, Some(laps.intervals[1].end));
        // And a split's time is on the primary's clock.
        assert_eq!(splits[0].splits[0].at.micros, 13 * S + PRIMARY_OFFSET);
        assert_eq!(splits[0].splits[0].adapter, id("s1"));
    }

    fn read_laps(events: &[Event]) -> SeatLaps {
        read(events)
    }

    #[test]
    fn a_gate_the_pilot_was_not_heard_at_is_simply_missing_from_the_lap() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), split("s2", 17 * S), primary(20 * S)]);
        let splits = splits_of(&events);
        assert_eq!(splits.len(), 1);
        assert_eq!(splits[0].splits.len(), 1);
        assert_eq!(splits[0].splits[0].gate, 2);
    }

    #[test]
    fn a_lap_with_no_split_passes_has_no_entry() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            primary(20 * S),
            split("s1", 23 * S),
            primary(30 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(splits.len(), 1);
        assert_eq!(splits[0].splits[0].micros, 3 * S);
    }

    #[test]
    fn a_gate_heard_twice_in_a_lap_gives_its_first_pass() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            split("s1", 13 * S),
            split("s1", 13 * S + 400_000),
            primary(20 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(splits[0].splits.len(), 1);
        assert_eq!(splits[0].splits[0].micros, 3 * S);
    }

    #[test]
    fn a_split_gates_second_timer_is_used_only_when_the_first_heard_nothing() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            // The second timer hears it first; the first-choice timer's pass is used.
            split("s1b", 13 * S - 50_000),
            split("s1", 13 * S),
            primary(20 * S),
            // Only the second timer.
            split("s1b", 24 * S),
            primary(30 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(splits[0].splits[0].adapter, id("s1"));
        assert_eq!(splits[0].splits[0].micros, 3 * S);
        assert_eq!(splits[1].splits[0].adapter, id("s1b"));
        assert_eq!(splits[1].splits[0].micros, 4 * S);
    }

    #[test]
    fn a_removed_lap_crossing_joins_the_two_laps_and_their_splits() {
        let mut events = opening(timing());
        let first = events.len() as u64;
        events.extend([
            primary(10 * S),
            split("s1", 13 * S),
            primary(20 * S),
            split("s2", 27 * S),
            primary(30 * S),
        ]);
        events.push(Event::LapRemoved {
            race: race(),
            crossing: LogRef(first + 2),
            reason: None,
            note: None,
        });
        let splits = splits_of(&events);
        assert_eq!(splits.len(), 1);
        let got: Vec<(u32, i64)> = splits[0]
            .splits
            .iter()
            .map(|s| (s.gate, s.micros))
            .collect();
        assert_eq!(got, vec![(1, 3 * S), (2, 17 * S)]);
    }

    #[test]
    fn a_lap_ended_by_an_alternate_has_its_splits_too() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            split("s1", 14 * S),
            alt(20 * S),
            split("s1", 23 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(splits.len(), 2);
        assert_eq!(splits[0].splits[0].micros, 4 * S);
        assert_eq!(splits[1].lap_end, None);
        assert_eq!(splits[1].splits[0].micros, 3 * S);
    }

    #[test]
    fn a_split_timer_whose_clock_was_never_measured_gives_no_splits() {
        let mut events = vec![offset("oft", PRIMARY_OFFSET), started(Some(timing()))];
        events.extend([primary(10 * S), split("s1", 13 * S), primary(20 * S)]);
        assert!(splits_of(&events).is_empty());
    }

    #[test]
    fn a_timer_that_reports_several_gates_itself_gives_splits_with_no_second_timer() {
        // A sim: the lineup's own timer reports gate 3 of its own. No clocks to tie, so
        // none need be measured.
        let timing = RaceTiming {
            primary: id("oft"),
            alternates: Vec::new(),
            splits: vec![SplitGate {
                name: "Gate 3".into(),
                sources: vec![TimingSource {
                    adapter: id("oft"),
                    gate: GateIndex(3),
                    seats: vec![SeatPair {
                        seat: SeatRef("seat-0".into()),
                        theirs: SeatRef("seat-0".into()),
                    }],
                }],
            }],
            traps: Vec::new(),
            speed_unit: Default::default(),
        };
        let events = vec![
            started(Some(timing)),
            primary(10 * S),
            heard_on("oft", "seat-0", 3, 14 * S),
            // A gate of its own that nobody asked about.
            heard_on("oft", "seat-0", 2, 15 * S),
            primary(20 * S),
        ];
        let splits = splits_of(&events);
        assert_eq!(splits.len(), 1);
        assert_eq!(splits[0].splits.len(), 1);
        assert_eq!(splits[0].splits[0].micros, 4 * S);
        assert_eq!(times(&read(&events)), vec![10 * S]);
    }

    // --- Speed traps --------------------------------------------------------------

    fn with_traps(traps: Vec<SpeedTrap>) -> RaceTiming {
        RaceTiming { traps, ..timing() }
    }

    fn trap(from: u32, to: u32, distance_mm: u32) -> SpeedTrap {
        SpeedTrap {
            name: format!("{from} to {to}"),
            from,
            to,
            distance_mm,
        }
    }

    #[test]
    fn speed_is_the_distance_over_the_time_between_the_two_gates() {
        // 10 m between split 1 and split 2, flown in half a second: 20 m/s (72 km/h).
        let mut events = opening(with_traps(vec![trap(1, 2, 10_000)]));
        events.extend([
            primary(10 * S),
            split("s1", 13 * S),
            split("s2", 13 * S + 500_000),
            primary(20 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(
            splits[0].speeds,
            vec![TrapSpeed {
                trap: 0,
                micros: 500_000,
                mm_per_s: 20_000
            }]
        );
    }

    #[test]
    fn the_start_finish_can_be_either_end_of_a_trap() {
        let mut events = opening(with_traps(vec![trap(0, 1, 30_000), trap(2, 0, 15_000)]));
        events.extend([
            primary(10 * S),
            split("s1", 12 * S),
            split("s2", 17 * S),
            primary(20 * S),
        ]);
        let splits = splits_of(&events);
        // 30 m in 2 s from the start of the lap; 15 m in 3 s to the end of it.
        assert_eq!(
            splits[0]
                .speeds
                .iter()
                .map(|s| (s.trap, s.mm_per_s))
                .collect::<Vec<_>>(),
            vec![(0, 15_000), (1, 5_000)]
        );
    }

    #[test]
    fn the_lap_in_the_air_has_the_speeds_that_can_be_known_already() {
        let mut events = opening(with_traps(vec![trap(0, 1, 30_000), trap(2, 0, 15_000)]));
        events.extend([primary(10 * S), split("s1", 12 * S), split("s2", 17 * S)]);
        let splits = splits_of(&events);
        assert_eq!(splits.len(), 1);
        assert_eq!(splits[0].lap_end, None);
        // The trap that ends at the start/finish waits for the lap to end.
        assert_eq!(
            splits[0].speeds.iter().map(|s| s.trap).collect::<Vec<_>>(),
            vec![0]
        );
    }

    #[test]
    fn a_trap_with_one_gate_unheard_gives_no_speed_for_that_lap() {
        let mut events = opening(with_traps(vec![trap(1, 2, 10_000)]));
        events.extend([primary(10 * S), split("s1", 13 * S), primary(20 * S)]);
        let splits = splits_of(&events);
        assert_eq!(splits[0].splits.len(), 1);
        assert!(splits[0].speeds.is_empty());
    }

    #[test]
    fn a_trap_flown_backwards_or_set_backwards_gives_no_speed() {
        // Split 2 before split 1 in a lap: the time between them is not positive.
        let mut events = opening(with_traps(vec![trap(1, 2, 10_000), trap(2, 1, 10_000)]));
        events.extend([
            primary(10 * S),
            split("s1", 13 * S),
            split("s2", 14 * S),
            primary(20 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(
            splits[0].speeds.iter().map(|s| s.trap).collect::<Vec<_>>(),
            vec![0]
        );
    }

    #[test]
    fn a_trap_that_names_a_gate_that_is_not_there_gives_nothing_and_does_not_panic() {
        let mut events = opening(with_traps(vec![trap(1, 9, 10_000), trap(0, 0, 5_000)]));
        events.extend([primary(10 * S), split("s1", 13 * S), primary(20 * S)]);
        let splits = splits_of(&events);
        // Start/finish to start/finish is the whole lap: 5 m in 10 s. It is allowed by
        // the fold (a profile refuses it); what matters is that nothing breaks.
        assert_eq!(
            splits[0]
                .speeds
                .iter()
                .map(|s| (s.trap, s.mm_per_s))
                .collect::<Vec<_>>(),
            vec![(1, 500)]
        );
    }

    #[test]
    fn a_distance_of_nothing_and_a_speed_no_drone_flies_are_both_left_out() {
        let mut events = opening(with_traps(vec![trap(1, 2, 0), trap(1, 2, u32::MAX)]));
        events.extend([
            primary(10 * S),
            split("s1", 13 * S),
            // One microsecond later: two clocks a hair out of step.
            split("s2", 13 * S + 1),
            primary(20 * S),
        ]);
        let splits = splits_of(&events);
        // The split times are still there. Neither trap gives a speed.
        assert_eq!(splits[0].splits.len(), 2);
        assert!(splits[0].speeds.is_empty());
    }

    #[test]
    fn a_speed_is_kept_up_to_the_fastest_a_drone_could_fly_and_dropped_above_it() {
        // 100 m between the gates. In 1 s that is 360 km/h: fast, and kept. In 0.5 s it
        // is 720 km/h: a clock error, and left out.
        let mut events = opening(with_traps(vec![trap(1, 2, 100_000)]));
        events.extend([
            primary(10 * S),
            split("s1", 12 * S),
            split("s2", 13 * S),
            primary(20 * S),
            split("s1", 22 * S),
            split("s2", 22 * S + S / 2),
            primary(30 * S),
        ]);
        let splits = splits_of(&events);
        assert_eq!(splits[0].speeds.len(), 1);
        assert_eq!(splits[0].speeds[0].mm_per_s, 100_000);
        assert!(splits[0].speeds[0].mm_per_s <= MAX_SPEED_MM_PER_S);
        assert!(splits[1].speeds.is_empty());
        assert_eq!(splits[1].splits.len(), 2);
    }

    #[test]
    fn a_first_lap_timed_from_the_tone_has_no_speed_from_the_start_finish() {
        // The trap runs from the start/finish to the first split gate. Lap 1 is timed
        // from the tone, with the drone standing on the pad: that is no speed. Lap 2
        // starts with a real pass through the gate, and has one. A trap between two
        // split gates has a speed on both laps.
        let mut events = opening(with_traps(vec![trap(0, 1, 30_000), trap(1, 2, 20_000)]));
        events.extend([
            split("s1", 8 * S),
            split("s2", 10 * S),
            primary(15 * S),
            split("s1", 18 * S),
            split("s2", 20 * S),
            primary(25 * S),
        ]);
        let all = fold(&events);
        let filters = LapFilters {
            start_at: Some(SourceTime::from_micros(5 * S + PRIMARY_OFFSET)),
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        let seat = all.seat(&race(), &id("oft"), &SeatRef("seat-0".into()), filters);
        let splits = all.splits(&race(), &SeatRef("seat-0".into()), &seat);
        let traps =
            |lap: usize| -> Vec<u32> { splits[lap].speeds.iter().map(|s| s.trap).collect() };
        assert_eq!(traps(0), vec![1]);
        assert_eq!(traps(1), vec![0, 1]);
        // 30 m in 3 s.
        assert_eq!(splits[1].speeds[0].mm_per_s, 10_000);
    }

    #[test]
    fn a_race_with_no_other_timers_has_no_splits() {
        let events = vec![started(None), primary(10 * S), primary(20 * S)];
        assert!(splits_of(&events).is_empty());
        assert!(fold(&events).timing(&race()).is_none());
    }
}

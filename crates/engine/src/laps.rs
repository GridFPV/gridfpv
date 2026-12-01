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
//! - An **alternate** is another timer at the start/finish. It listens to the whole race
//!   and its crossings are kept, but **a race's laps come from one timer**: the primary,
//!   until an [`Event::LapTimerSet`] names an alternate. Then the whole race is read from
//!   that alternate's own crossings, on its own clock, from the start. Two timers'
//!   crossings are never mixed into one seat's laps. [`RaceLaps::compare`] sets the
//!   timers side by side: how many passes each heard, and which ones the counted timer
//!   missed.
//! - A **split gate** is a timer somewhere else on the course. Its passes are never
//!   crossings. [`RaceLaps::splits`] places them inside the laps.

use std::collections::{BTreeMap, BTreeSet};

use gridfpv_events::{
    AdapterId, Event, FirstLap, LogRef, Pass, RaceId, RaceTiming, RemovalReason, SeatRef,
    SessionId, SourceTime,
};

/// Two crossings from two timers at the same gate, closer together than this, are one
/// pass heard twice. Only [`RaceLaps::compare`] asks: it never changes a lap.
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
    /// Start a new lap after a gap. A crossing that follows the counted crossing before it
    /// by this long or longer starts a lap and does not end one: the time between them is
    /// a [`LapKind::Gap`]. `None` never does this.
    pub lap_reset_micros: Option<i64>,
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
    /// The seat went quiet for as long as the format's "new lap after a gap" time, or
    /// longer. The crossing that ended the quiet starts a lap. Like a restart, the quiet
    /// has no lap time, does not count, and consecutive laps may not span it.
    Gap,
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
    /// The alternate timer these laps were read from. `None` for the timer the seat is on.
    pub timer: Option<AdapterId>,
}

/// One seat's passes as each timer at the start/finish heard them ([`RaceLaps::compare`]).
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct Compared {
    /// How many passes there were, as far as any timer can say: the crossings that count,
    /// and the ones in `missed`.
    pub passes: u32,
    /// How many of those each timer heard: the primary first, then the alternates.
    pub heard: Vec<TimerHits>,
    /// Passes another timer counted that the counted timer has no crossing for, in time
    /// order. A person may put one in as a lap.
    pub missed: Vec<MissedPass>,
}

/// How many of a seat's passes one timer heard.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct TimerHits {
    pub timer: AdapterId,
    pub heard: u32,
}

/// A pass the counted timer has no crossing for, and the timer that heard it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct MissedPass {
    /// The other timer's crossing.
    pub crossing: LogRef,
    /// When, on the clock of the timer the seat is on.
    pub at: SourceTime,
    pub timer: AdapterId,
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
    /// The alternate timer this crossing belongs to: the one that heard it, or, for one a
    /// person put in, the one the race's laps were counted from at the time. `None` for
    /// the seat's own timer. `adapter` and `seat` are always the lineup's. `at` is on the
    /// alternate's own clock, also for a crossing a person put in or moved: the time they
    /// picked on the page is moved back onto it ([`RaceLaps::off_shown_clock`]).
    via: Option<AdapterId>,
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
    Alternate { seat: SeatRef },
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
    /// The alternate each race's laps are counted from, for the races switched to one.
    lap_timers: BTreeMap<RaceId, AdapterId>,
    /// The races whose lap timer was ever set, by a person or by Grid.
    lap_timer_set: BTreeSet<RaceId>,
    /// The races whose lap timer is where Grid itself last put it.
    lap_timer_auto: BTreeSet<RaceId>,
    /// Each race's start on the clocks of its timers, and the run of the clock it is on
    /// ([`RaceLaps::note_start`]).
    starts: BTreeMap<(RaceId, AdapterId), (SourceTime, u32)>,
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
                // It belongs to the reading the marshal was looking at: the timer the
                // laps were counted from when it was put in.
                let via = self
                    .lap_timers
                    .get(race)
                    .filter(|_| self.timing.get(race).is_some_and(|t| &t.primary == adapter))
                    .cloned();
                // The marshal picked the time on the clock the page shows. An alternate's
                // crossings are kept on the alternate's own clock.
                let at = match &via {
                    Some(via) => self.off_shown_clock(race, adapter, via, *at),
                    None => *at,
                };
                self.crossings.insert(
                    LogRef(offset),
                    Crossing {
                        race: race.clone(),
                        adapter: adapter.clone(),
                        seat: seat.clone(),
                        at,
                        removed: None,
                        restart: false,
                        by_hand: true,
                        clock_run: self.clock_run(adapter),
                        inserted: true,
                        via,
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
                let on_own_clock = self
                    .crossings
                    .get(crossing)
                    .filter(|found| &found.race == race)
                    .map(|found| match &found.via {
                        Some(via) => self.off_shown_clock(race, &found.adapter, via, *at),
                        None => *at,
                    });
                if let (Some(at), Some(found)) = (on_own_clock, self.target(race, crossing)) {
                    found.at = at;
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
            Event::LapTimerSet { race, timer, auto } => {
                let Some(timing) = self.timing.get(race) else {
                    return;
                };
                if timer == &timing.primary {
                    self.lap_timers.remove(race);
                } else if timing.alternates.iter().any(|a| &a.adapter == timer) {
                    self.lap_timers.insert(race.clone(), timer.clone());
                } else {
                    return;
                }
                self.lap_timer_set.insert(race.clone());
                if *auto {
                    self.lap_timer_auto.insert(race.clone());
                } else {
                    self.lap_timer_auto.remove(race);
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
                        removed: None,
                        restart: false,
                        by_hand: false,
                        clock_run: self.clock_run(&pass.adapter),
                        inserted: false,
                        via: None,
                    },
                );
            }
            Role::Alternate { seat } => {
                let Some(primary) = self.timing.get(race).map(|t| t.primary.clone()) else {
                    return;
                };
                // Kept as the alternate heard it, on the alternate's own clock.
                self.crossings.insert(
                    LogRef(offset),
                    Crossing {
                        race: race.clone(),
                        adapter: primary,
                        seat,
                        at: pass.at,
                        removed: None,
                        restart: false,
                        by_hand: false,
                        clock_run: self.clock_run(&pass.adapter),
                        inserted: false,
                        via: Some(pass.adapter.clone()),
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
        for source in &timing.alternates {
            if mine(source) {
                // A seat of the alternate that stands for no seat of the primary may be
                // a seat of the lineup in its own right (a heat can mix timers), so its
                // pass is kept as that seat's own.
                return match source.lineup_seat(&pass.seat) {
                    Some(seat) => Role::Alternate { seat: seat.clone() },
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

    /// Note a race's start on one timer's clock, and the run of that clock it is on. The
    /// first one given for a race and timer stands: laps must not shift under a later,
    /// slightly different measurement. An alternate's crossings are laid on the primary's
    /// clock by the two starts.
    pub fn note_start(&mut self, race: &RaceId, adapter: &AdapterId, at: SourceTime, run: u32) {
        self.starts
            .entry((race.clone(), adapter.clone()))
            .or_insert((at, run));
    }

    /// The alternate a race's laps are counted from. `None` for the primary, and for a
    /// race with no other timers.
    pub fn lap_timer(&self, race: &RaceId) -> Option<&AdapterId> {
        self.lap_timers.get(race)
    }

    /// Whether a race's lap timer was ever set, by a person or by Grid.
    pub fn lap_timer_was_set(&self, race: &RaceId) -> bool {
        self.lap_timer_set.contains(race)
    }

    /// Whether Grid itself put a race's lap timer where it is now (the primary went away).
    pub fn lap_timer_is_auto(&self, race: &RaceId) -> bool {
        self.lap_timer_auto.contains(race)
    }

    /// One seat's laps in one race, read under the given lap filters, from the timer the
    /// race's laps are counted from.
    ///
    /// `filters` are for the timer the seat is on: the start is on its clock.
    pub fn seat(
        &self,
        race: &RaceId,
        adapter: &AdapterId,
        seat: &SeatRef,
        filters: LapFilters,
    ) -> SeatLaps {
        let via = self.lap_timers.get(race).filter(|_| {
            self.timing
                .get(race)
                .is_some_and(|timing| &timing.primary == adapter)
        });
        self.read_seat(race, adapter, seat, filters, via)
    }

    /// One seat's laps as one timer at the start/finish heard them: the timer the seat is
    /// on, or one of the race's alternates. This is a look at that timer's data. Only
    /// [`RaceLaps::seat`] says which laps count.
    pub fn seat_heard_by(
        &self,
        race: &RaceId,
        adapter: &AdapterId,
        seat: &SeatRef,
        filters: LapFilters,
        timer: &AdapterId,
    ) -> SeatLaps {
        self.read_seat(
            race,
            adapter,
            seat,
            filters,
            (timer != adapter).then_some(timer),
        )
    }

    /// What moves an alternate's times onto the clock of the timer the seat is on: the
    /// gap between the two timers' starts of the race. `None` when the start was not
    /// placed on both clocks. A placed start never moves, so this is one fixed amount.
    fn shift(&self, race: &RaceId, adapter: &AdapterId, via: &AdapterId) -> Option<i64> {
        let (mine, _) = self.starts.get(&(race.clone(), adapter.clone()))?;
        let (theirs, _) = self.starts.get(&(race.clone(), via.clone()))?;
        Some(mine.micros - theirs.micros)
    }

    /// A time a person picked on the page, for a crossing in an alternate's reading, put
    /// on the alternate's own clock. The page shows that reading moved by
    /// [`RaceLaps::shift`], or as it is while there is no shift yet.
    fn off_shown_clock(
        &self,
        race: &RaceId,
        adapter: &AdapterId,
        via: &AdapterId,
        at: SourceTime,
    ) -> SourceTime {
        SourceTime {
            micros: at.micros - self.shift(race, adapter, via).unwrap_or(0),
        }
    }

    /// One seat's laps from one timer's crossings: the seat's own timer (`via` is `None`)
    /// or an alternate.
    ///
    /// An alternate's laps are read on its own clock, against its own start of the race.
    /// They are then shown moved by one fixed amount (the gap between the two timers'
    /// starts), so they sit where the primary's would. The laps are the same whether or
    /// not that gap is known: it only moves where they are shown. Where the alternate's
    /// own start was never placed, there is no start to go by, and the first crossing is
    /// the hole shot.
    fn read_seat(
        &self,
        race: &RaceId,
        adapter: &AdapterId,
        seat: &SeatRef,
        mut filters: LapFilters,
        via: Option<&AdapterId>,
    ) -> SeatLaps {
        // An alternate is read against its own start of the race, on its own clock.
        let mut shift = 0;
        if let Some(via) = via {
            shift = self.shift(race, adapter, via).unwrap_or(0);
            match self.starts.get(&(race.clone(), via.clone())) {
                Some((start, run)) => {
                    filters.start_at = Some(SourceTime {
                        micros: start.micros + shift,
                    });
                    filters.start_clock_run = *run;
                }
                None => filters.start_at = None,
            }
        }
        let time = |c: &Crossing| SourceTime {
            micros: c.at.micros + if c.via.is_some() { shift } else { 0 },
        };
        // The seat's crossings in time order. Two at the same instant keep log order.
        let mut crossings: Vec<(&LogRef, &Crossing)> = self
            .crossings
            .iter()
            .filter(|(_, c)| {
                &c.race == race && &c.adapter == adapter && &c.seat == seat && c.via.as_ref() == via
            })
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
        crossings.sort_by_key(|(offset, c)| (run_of(c), time(c).micros, **offset));

        let mut out = SeatLaps {
            timer: via.cloned(),
            ..SeatLaps::default()
        };
        // The last crossing that counted: where the next lap starts, and which run of the
        // timer's clock it is on.
        let mut previous: Option<(Option<LogRef>, SourceTime, u32)> = None;
        if let (FirstLap::FromTone, Some(tone)) = (filters.first_lap, filters.start_at) {
            out.tone_at = Some(tone);
            previous = Some((None, tone, filters.start_clock_run));
        }
        for (offset, crossing) in crossings {
            let clock_run = run_of(crossing);
            let at = time(crossing);
            if let Some(reason) = crossing.removed {
                out.uncounted.push(UncountedCrossing {
                    crossing: *offset,
                    at,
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
                    at.micros < start.micros + filters.ignore_before_micros.unwrap_or(0).max(0)
                })
            {
                out.uncounted.push(UncountedCrossing {
                    crossing: *offset,
                    at,
                    why: Uncounted::BeforeStart,
                });
                continue;
            }
            let Some((start, started_at, run)) = previous else {
                out.hole_shot = Some((*offset, at));
                previous = Some((Some(*offset), at, clock_run));
                continue;
            };
            if run != clock_run {
                // The timer restarted in between: the two times are on different clocks.
                out.intervals.push(Lap {
                    start,
                    end: *offset,
                    started_at,
                    ended_at: at,
                    kind: LapKind::TimerRestarted,
                });
                previous = Some((Some(*offset), at, clock_run));
                continue;
            }
            // A long quiet is not a lap: the pilot landed, or the seat changed hands. What a
            // person ruled stays what they called it: a marked restart, and a long lap they
            // put in or ruled to count.
            let quiet = filters
                .lap_reset_micros
                .is_some_and(|reset| reset > 0 && at.micros_since(started_at) >= reset);
            if quiet && !ruled {
                out.intervals.push(Lap {
                    start,
                    end: *offset,
                    started_at,
                    ended_at: at,
                    kind: LapKind::Gap,
                });
                previous = Some((Some(*offset), at, clock_run));
                continue;
            }
            let too_short = filters
                .min_lap_micros
                .is_some_and(|min| at.micros_since(started_at) < min);
            if too_short && !ruled {
                out.uncounted.push(UncountedCrossing {
                    crossing: *offset,
                    at,
                    why: Uncounted::UnderMinLap,
                });
                continue;
            }
            out.intervals.push(Lap {
                start,
                end: *offset,
                started_at,
                ended_at: at,
                kind: if crossing.restart {
                    LapKind::Restart
                } else {
                    LapKind::Lap
                },
            });
            previous = Some((Some(*offset), at, clock_run));
        }
        out
    }

    /// One seat's passes as each timer at the start/finish heard them. `None` for a race
    /// with no alternates, and for a seat that is not on the race's primary.
    ///
    /// A **pass** is a crossing that counts in the reading the laps come from, or one
    /// another timer counted with no crossing of the counted timer within
    /// [`SAME_PASS_MICROS`] of it, or within the minimum lap when that is shorter (a pass
    /// the counted timer **missed**). A timer **heard**
    /// a pass when it has a crossing of its own that close to it. Nothing here changes a
    /// lap: it is for the marshal to look at.
    ///
    /// A timer whose clock cannot be laid beside the primary's for this race, or that
    /// started again part-way, is left out: its times cannot be compared. When that is
    /// the counted timer itself there is nothing to compare against, and this is `None`.
    pub fn compare(
        &self,
        race: &RaceId,
        adapter: &AdapterId,
        seat: &SeatRef,
        filters: LapFilters,
    ) -> Option<Compared> {
        let timing = self.timing.get(race)?;
        if &timing.primary != adapter || timing.alternates.is_empty() {
            return None;
        }
        // What one timer heard: every crossing it made itself, and the ones that count.
        struct Heard {
            timer: AdapterId,
            counted: Vec<(LogRef, SourceTime)>,
            all: Vec<i64>,
        }
        let mut timers: Vec<&AdapterId> = vec![adapter];
        for source in &timing.alternates {
            if !timers.contains(&&source.adapter) {
                timers.push(&source.adapter);
            }
        }
        let counted_by = self.lap_timers.get(race).unwrap_or(adapter);
        let mut heard: Vec<Heard> = Vec::new();
        for timer in timers {
            if timer != adapter && self.shift(race, adapter, timer).is_none() {
                continue;
            }
            let laps = self.seat_heard_by(race, adapter, seat, filters, timer);
            if laps
                .intervals
                .iter()
                .any(|lap| lap.kind == LapKind::TimerRestarted)
            {
                continue;
            }
            let own = |crossing: &LogRef| self.crossings.get(crossing).is_some_and(|c| !c.inserted);
            let counted: Vec<(LogRef, SourceTime)> = laps
                .hole_shot
                .into_iter()
                .chain(laps.intervals.iter().map(|lap| (lap.end, lap.ended_at)))
                .collect();
            let all = counted
                .iter()
                .copied()
                .chain(laps.uncounted.iter().map(|u| (u.crossing, u.at)))
                .filter(|(crossing, _)| own(crossing))
                .map(|(_, at)| at.micros)
                .collect();
            heard.push(Heard {
                timer: timer.clone(),
                counted,
                all,
            });
        }
        // Nothing closer than a minimum lap is two passes, so a shorter one narrows it.
        let window = filters
            .min_lap_micros
            .filter(|min| *min > 0)
            .map_or(SAME_PASS_MICROS, |min| min.min(SAME_PASS_MICROS));
        let near = |a: i64, b: i64| (a - b).abs() < window;
        let counting = heard.iter().find(|h| &h.timer == counted_by)?;
        // Every crossing in the counted reading, whoever made it: a pass the marshal put
        // in by hand, or took out, is not one the timer "missed".
        let known: Vec<i64> = {
            let laps = self.seat_heard_by(race, adapter, seat, filters, counted_by);
            laps.hole_shot
                .iter()
                .map(|(_, at)| at.micros)
                .chain(laps.intervals.iter().map(|lap| lap.ended_at.micros))
                .chain(laps.uncounted.iter().map(|u| u.at.micros))
                .collect()
        };
        let mut missed: Vec<MissedPass> = Vec::new();
        for other in heard.iter().filter(|h| &h.timer != counted_by) {
            for (crossing, at) in &other.counted {
                if known.iter().any(|k| near(*k, at.micros))
                    || missed.iter().any(|m| near(m.at.micros, at.micros))
                {
                    continue;
                }
                missed.push(MissedPass {
                    crossing: *crossing,
                    at: *at,
                    timer: other.timer.clone(),
                });
            }
        }
        missed.sort_by_key(|m| (m.at.micros, m.crossing));
        let passes: Vec<i64> = counting
            .counted
            .iter()
            .map(|(_, at)| at.micros)
            .chain(missed.iter().map(|m| m.at.micros))
            .collect();
        Some(Compared {
            passes: passes.len() as u32,
            heard: heard
                .iter()
                .map(|h| TimerHits {
                    timer: h.timer.clone(),
                    heard: passes
                        .iter()
                        .filter(|pass| h.all.iter().any(|at| near(*at, **pass)))
                        .count() as u32,
                })
                .collect(),
            missed,
        })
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

    fn kinds(laps: &SeatLaps) -> Vec<LapKind> {
        laps.intervals.iter().map(|lap| lap.kind).collect()
    }

    #[test]
    fn a_long_quiet_starts_a_new_lap_and_is_not_a_lap_itself() {
        let reset = LapFilters {
            lap_reset_micros: Some(20 * S),
            ..LapFilters::default()
        };
        // Three passes, a battery swap, then three more.
        let events = [
            pass(0),
            pass(6 * S),
            pass(13 * S),
            pass(70 * S),
            pass(75 * S),
            pass(81 * S),
        ];
        let laps = read(&events, reset);
        assert_eq!(times(&laps), vec![6 * S, 7 * S, 5 * S, 6 * S]);
        assert_eq!(
            kinds(&laps),
            vec![
                LapKind::Lap,
                LapKind::Lap,
                LapKind::Gap,
                LapKind::Lap,
                LapKind::Lap
            ]
        );
        assert_eq!(laps.lap_count(), 4);
        assert_eq!(laps.best_lap_micros(), Some(5 * S));
        // A run of laps in a row does not reach across the quiet.
        assert_eq!(laps.best_consecutive_micros(2), Some(11 * S));
        assert_eq!(laps.best_consecutive_micros(3), None);
        // Nothing was left out: the crossing after the quiet is where the next lap starts.
        assert!(laps.uncounted.is_empty());

        // With no reset set the same passes hold one 57 second lap.
        let plain = read(&events, none());
        assert_eq!(times(&plain), vec![6 * S, 7 * S, 57 * S, 5 * S, 6 * S]);
    }

    #[test]
    fn the_quiet_is_measured_from_the_last_counted_crossing_and_the_limit_itself_is_a_gap() {
        let reset = LapFilters {
            lap_reset_micros: Some(20 * S),
            min_lap_micros: Some(3 * S),
            ..LapFilters::default()
        };
        // 19.999 s is a lap. Exactly 20 s is a gap.
        let laps = read(&[pass(0), pass(20 * S - 1000), pass(40 * S - 1000)], reset);
        assert_eq!(kinds(&laps), vec![LapKind::Lap, LapKind::Gap]);
        // A crossing the minimum lap leaves out does not restart the wait: 0 to 21 s is
        // still a gap, though something crossed at 19 s and 20 s.
        let laps = read(&[pass(0), pass(S), pass(2 * S), pass(21 * S)], reset);
        assert_eq!(kinds(&laps), vec![LapKind::Gap]);
        // And the minimum lap still holds after a gap.
        let laps = read(&[pass(0), pass(30 * S), pass(31 * S), pass(36 * S)], reset);
        assert_eq!(kinds(&laps), vec![LapKind::Gap, LapKind::Lap]);
        assert_eq!(times(&laps), vec![6 * S]);
        assert_eq!(laps.uncounted.len(), 1);
        // Zero is not a setting: it would make every lap a gap.
        let zero = LapFilters {
            lap_reset_micros: Some(0),
            ..LapFilters::default()
        };
        assert_eq!(
            kinds(&read(&[pass(0), pass(6 * S)], zero)),
            vec![LapKind::Lap]
        );
    }

    #[test]
    fn a_late_first_crossing_after_the_tone_starts_the_first_lap() {
        let reset = LapFilters {
            lap_reset_micros: Some(20 * S),
            start_at: Some(SourceTime::from_micros(0)),
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        // The pilot took off 45 s after the tone. That wait is not their first lap.
        let laps = read(&[pass(45 * S), pass(52 * S)], reset);
        assert_eq!(kinds(&laps), vec![LapKind::Gap, LapKind::Lap]);
        assert_eq!(times(&laps), vec![7 * S]);
        // A prompt start is still timed from the tone.
        let laps = read(&[pass(8 * S), pass(15 * S)], reset);
        assert_eq!(times(&laps), vec![8 * S, 7 * S]);
    }

    #[test]
    fn a_long_lap_a_person_ruled_to_count_is_a_lap_whatever_the_reset_says() {
        let reset = LapFilters {
            lap_reset_micros: Some(20 * S),
            ..LapFilters::default()
        };
        let mut events = vec![pass(0), pass(6 * S), pass(36 * S), pass(42 * S)];
        assert_eq!(times(&read(&events, reset)), vec![6 * S, 6 * S]);
        // The pilot crashed, got going again and finished the lap: the marshal says so.
        events.push(Event::LapCounted {
            race: race(),
            crossing: LogRef(2),
        });
        let laps = read(&events, reset);
        assert_eq!(times(&laps), vec![6 * S, 30 * S, 6 * S]);
        assert!(laps.intervals.iter().all(Lap::is_lap));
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

    /// The fold, with the race's start (the Director's zero) placed on the clocks of the
    /// timers at the start/finish as the race starts, the way the event's state does.
    fn fold(events: &[Event]) -> RaceLaps {
        fold_started_at(events, 0)
    }

    /// The same, with the start at `director` on the Director's clock.
    fn fold_started_at(events: &[Event], director: i64) -> RaceLaps {
        let mut laps = RaceLaps::new();
        for (offset, event) in events.iter().enumerate() {
            laps.apply(offset as u64, event);
            if matches!(event, Event::RaceStarted { .. }) {
                for (timer, clock) in [
                    ("oft", PRIMARY_OFFSET),
                    ("alt", ALT_OFFSET),
                    ("alt2", ALT2_OFFSET),
                ] {
                    let at = SourceTime::from_micros(director + clock);
                    laps.note_start(&race(), &id(timer), at, 0);
                }
            }
        }
        laps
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

    fn count_from(timer: &str) -> Event {
        Event::LapTimerSet {
            race: race(),
            timer: id(timer),
            auto: false,
        }
    }

    fn session(adapter: &str, name: &str) -> Event {
        Event::SessionStarted {
            adapter: id(adapter),
            session: SessionId(name.into()),
        }
    }

    fn seat0() -> SeatRef {
        SeatRef("seat-0".into())
    }

    fn heard_by(events: &[Event], timer: &str) -> SeatLaps {
        fold(events).seat_heard_by(
            &race(),
            &id("oft"),
            &seat0(),
            LapFilters::default(),
            &id(timer),
        )
    }

    fn compared_with(events: &[Event], filters: LapFilters) -> Compared {
        fold(events)
            .compare(&race(), &id("oft"), &seat0(), filters)
            .unwrap()
    }

    fn compared(events: &[Event]) -> Compared {
        compared_with(events, LapFilters::default())
    }

    fn hits(compared: &Compared) -> Vec<(&str, u32)> {
        compared
            .heard
            .iter()
            .map(|h| (h.timer.0.as_str(), h.heard))
            .collect()
    }

    fn at(director: i64) -> SourceTime {
        SourceTime::from_micros(director + PRIMARY_OFFSET)
    }

    #[test]
    fn an_alternates_crossings_count_for_nothing_while_the_primary_is_counted() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S + 20_000),
            primary(20 * S),
            alt(20 * S + 30_000),
            // Only the alternate heard this one. It is not a lap.
            alt(30 * S),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(laps.timer, None);
        assert!(laps.uncounted.is_empty());
    }

    #[test]
    fn switched_to_an_alternate_the_whole_race_is_read_from_its_own_crossings() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S + 20_000),
            primary(20 * S),
            alt(20 * S + 30_000),
            // The primary dies here. The alternate heard the rest.
            alt(30 * S + 10_000),
            alt(40 * S),
            count_from("alt"),
        ]);
        let laps = read(&events);
        // The alternate's own times from the first lap on: nothing of the primary's.
        assert_eq!(
            times(&laps),
            vec![10 * S + 10_000, 10 * S - 20_000, 10 * S - 10_000]
        );
        assert_eq!(laps.timer, Some(id("alt")));
        // Laid on the primary's clock by the two starts.
        assert_eq!(laps.hole_shot.unwrap().1, at(10 * S + 20_000));
    }

    #[test]
    fn switching_back_counts_the_primary_again_and_nothing_is_lost() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(11 * S),
            primary(20 * S),
            alt(22 * S),
            alt(33 * S),
            count_from("alt"),
        ]);
        assert_eq!(times(&read(&events)), vec![11 * S, 11 * S]);
        events.push(count_from("oft"));
        let back = read(&events);
        assert_eq!(times(&back), vec![10 * S]);
        assert_eq!(back.timer, None);
        events.push(count_from("alt"));
        assert_eq!(times(&read(&events)), vec![11 * S, 11 * S]);
    }

    #[test]
    fn it_does_not_matter_where_in_the_log_the_switch_is() {
        let passes = [primary(10 * S), alt(11 * S), primary(20 * S), alt(22 * S)];
        let mut early = opening(timing());
        early.push(count_from("alt"));
        early.extend(passes.clone());
        let mut late = opening(timing());
        late.extend(passes);
        late.push(count_from("alt"));
        assert_eq!(times(&read(&early)), vec![11 * S]);
        assert_eq!(times(&read(&late)), vec![11 * S]);
    }

    #[test]
    fn a_switch_before_the_race_is_known_or_to_a_timer_it_does_not_have_changes_nothing() {
        let mut events = vec![count_from("alt")];
        events.extend(opening(timing()));
        events.extend([primary(10 * S), alt(11 * S), primary(20 * S), alt(25 * S)]);
        assert_eq!(times(&read(&events)), vec![10 * S]);
        // A split gate's timer, and a timer nobody named.
        events.extend([count_from("s1"), count_from("nobody")]);
        assert_eq!(times(&read(&events)), vec![10 * S]);
        assert!(!fold(&events).lap_timer_was_set(&race()));
    }

    #[test]
    fn a_race_with_no_other_timers_cannot_be_switched() {
        let mut events = vec![started(None)];
        events.extend([primary(10 * S), primary(20 * S), count_from("alt")]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(laps.timer, None);
    }

    #[test]
    fn the_second_alternate_can_be_the_one_counted() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(11 * S),
            alt2(12 * S),
            alt2(24 * S),
            count_from("alt2"),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![12 * S]);
        assert_eq!(laps.timer, Some(id("alt2")));
        assert_eq!(laps.hole_shot.unwrap().1, at(12 * S));
    }

    #[test]
    fn an_alternates_lap_times_are_its_own_clocks_however_the_clocks_are_measured_later() {
        let mut events = opening(timing());
        events.extend([
            alt(10 * S),
            // Both clocks are measured again, each a little differently.
            offset("alt", ALT_OFFSET + 7_000),
            offset("oft", PRIMARY_OFFSET - 4_000),
            alt(20 * S),
            offset("alt", ALT_OFFSET - 9_000),
            alt(30 * S),
            count_from("alt"),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S, 10 * S]);
        assert_eq!(laps.hole_shot.unwrap().1, at(10 * S));
    }

    #[test]
    fn the_primary_starting_again_does_not_touch_the_alternates_laps() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            alt(20 * S),
            // The primary loses power and comes back on a new clock.
            session("oft", "second"),
            offset("oft", 3 * S),
            alt(30 * S),
            alt(40 * S),
            count_from("alt"),
        ]);
        let laps = read(&events);
        assert_eq!(times(&laps), vec![10 * S, 10 * S, 10 * S]);
        assert!(laps.intervals.iter().all(Lap::is_lap));
    }

    #[test]
    fn an_alternate_that_starts_again_mid_race_has_no_lap_time_across_it() {
        let mut events = opening(timing());
        events.extend([
            session("alt", "first"),
            alt(10 * S),
            alt(20 * S),
            session("alt", "second"),
            alt(30 * S),
            alt(40 * S),
            count_from("alt"),
        ]);
        let mut laps = fold(&events);
        // The start was placed on the clock the alternate had then.
        laps.starts.insert(
            (race(), id("alt")),
            (SourceTime::from_micros(ALT_OFFSET), 1),
        );
        let laps = laps.seat(&race(), &id("oft"), &seat0(), LapFilters::default());
        let kinds: Vec<LapKind> = laps.intervals.iter().map(|lap| lap.kind).collect();
        assert_eq!(
            kinds,
            vec![LapKind::Lap, LapKind::TimerRestarted, LapKind::Lap]
        );
        assert_eq!(times(&laps), vec![10 * S, 10 * S]);
    }

    #[test]
    fn a_ruling_on_one_timers_crossing_touches_only_that_timers_reading() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            primary(20 * S),
            primary(30 * S),
            alt(10 * S),
            alt(20 * S),
            alt(30 * S),
        ]);
        let alt_middle = LogRef(events.len() as u64 - 2);
        events.push(Event::LapRemoved {
            race: race(),
            crossing: alt_middle,
            reason: None,
            note: None,
        });
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S]);
        events.push(count_from("alt"));
        let laps = read(&events);
        assert_eq!(times(&laps), vec![20 * S]);
        assert_eq!(laps.uncounted[0].crossing, alt_middle);
        events.push(Event::LapRestored {
            race: race(),
            crossing: alt_middle,
        });
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S]);
    }

    #[test]
    fn a_lap_put_in_by_hand_belongs_to_the_timer_that_was_counted_then() {
        let insert = |director: i64| Event::LapInserted {
            race: race(),
            adapter: id("oft"),
            seat: seat0(),
            at: at(director),
        };
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            primary(30 * S),
            alt(10 * S),
            alt(20 * S),
            alt(30 * S),
            // The primary missed the pass at 20. The marshal puts it in.
            insert(20 * S),
        ]);
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S]);
        // The alternate heard that pass itself: its reading is not given a second one.
        events.push(count_from("alt"));
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S]);
        // One put in while the alternate is counted is the alternate's.
        events.push(insert(40 * S));
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S, 10 * S]);
        events.push(count_from("oft"));
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S]);
    }

    #[test]
    fn a_moved_crossing_of_an_alternate_sits_where_the_marshal_put_it() {
        let mut events = opening(timing());
        events.extend([alt(10 * S), alt(20 * S), alt(30 * S), count_from("alt")]);
        let middle = LogRef(events.len() as u64 - 3);
        events.push(Event::LapAdjusted {
            race: race(),
            crossing: middle,
            at: at(22 * S),
        });
        let laps = read(&events);
        assert_eq!(times(&laps), vec![12 * S, 8 * S]);
        assert_eq!(laps.intervals[0].ended_at, at(22 * S));
    }

    #[test]
    fn the_lap_filters_work_inside_an_alternates_reading() {
        let mut events = opening(timing());
        events.extend([
            alt(3 * S),
            alt(10 * S),
            alt(12 * S),
            alt(20 * S),
            count_from("alt"),
        ]);
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            start_at: Some(at(5 * S)),
            ..LapFilters::default()
        };
        let laps = fold_started_at(&events, 5 * S).seat(&race(), &id("oft"), &seat0(), filters);
        assert_eq!(times(&laps), vec![10 * S]);
        let why: Vec<Uncounted> = laps.uncounted.iter().map(|u| u.why).collect();
        assert_eq!(why, vec![Uncounted::BeforeStart, Uncounted::UnderMinLap]);
        assert_eq!(laps.uncounted[1].at, at(12 * S));
    }

    #[test]
    fn timed_from_the_tone_an_alternates_first_crossing_ends_lap_one() {
        let mut events = opening(timing());
        events.extend([alt(12 * S), alt(22 * S), count_from("alt")]);
        let filters = LapFilters {
            start_at: Some(at(5 * S)),
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        assert_eq!(
            times(&fold_started_at(&events, 5 * S).seat(&race(), &id("oft"), &seat0(), filters)),
            vec![7 * S, 10 * S]
        );
    }

    #[test]
    fn an_alternate_the_start_was_never_placed_on_is_read_on_its_own_clock() {
        let mut events = opening(timing());
        events.extend([alt(3 * S), alt(13 * S), alt(23 * S), count_from("alt")]);
        let mut laps = fold(&events);
        laps.starts.remove(&(race(), id("alt")));
        let filters = LapFilters {
            start_at: Some(at(5 * S)),
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        let laps = laps.seat(&race(), &id("oft"), &seat0(), filters);
        // No start to go by: the first crossing is the hole shot, and the laps stand.
        assert_eq!(times(&laps), vec![10 * S, 10 * S]);
        assert_eq!(laps.tone_at, None);
        assert!(laps.uncounted.is_empty());
    }

    #[test]
    fn each_seat_gets_only_its_own_pilots_passes_from_the_alternate() {
        let mut events = opening(timing());
        events.extend([
            heard_on("alt", "0", 0, 10 * S),
            heard_on("alt", "1", 0, 11 * S),
            heard_on("alt", "0", 0, 20 * S),
            heard_on("alt", "1", 0, 23 * S),
            count_from("alt"),
        ]);
        let laps = fold(&events);
        let seat = |name: &str| {
            times(&laps.seat(
                &race(),
                &id("oft"),
                &SeatRef(name.into()),
                LapFilters::default(),
            ))
        };
        assert_eq!(seat("seat-0"), vec![10 * S]);
        assert_eq!(seat("seat-1"), vec![12 * S]);
    }

    #[test]
    fn a_seat_of_the_alternate_that_stands_for_no_primary_seat_is_that_seats_own() {
        let mut events = opening(timing());
        events.extend([
            heard_on("alt", "7", 0, 10 * S),
            heard_on("alt", "7", 0, 20 * S),
        ]);
        let laps = fold(&events).seat(
            &race(),
            &id("alt"),
            &SeatRef("7".into()),
            LapFilters::default(),
        );
        assert_eq!(times(&laps), vec![10 * S]);
        assert_eq!(laps.timer, None);
    }

    #[test]
    fn a_race_with_no_other_timers_reads_another_timers_passes_as_that_timers_own() {
        let events = vec![started(None), alt(10 * S), alt(20 * S)];
        assert!(times(&read(&events)).is_empty());
        let own = fold(&events).seat(
            &race(),
            &id("alt"),
            &SeatRef("0".into()),
            LapFilters::default(),
        );
        assert_eq!(times(&own), vec![10 * S]);
    }

    #[test]
    fn any_timers_reading_can_be_looked_at_without_counting_it() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), primary(20 * S), alt(11 * S), alt(23 * S)]);
        assert_eq!(times(&heard_by(&events, "alt")), vec![12 * S]);
        assert_eq!(times(&heard_by(&events, "oft")), vec![10 * S]);
        assert_eq!(times(&read(&events)), vec![10 * S]);
        events.push(count_from("alt"));
        assert_eq!(times(&heard_by(&events, "oft")), vec![10 * S]);
        assert_eq!(heard_by(&events, "oft").timer, None);
    }

    /// The log of a race whose primary was never measured: only the alternate's start is
    /// placed as the race starts.
    fn fold_with_a_dead_primary(events: &[Event]) -> RaceLaps {
        let mut laps = RaceLaps::new();
        for (offset, event) in events.iter().enumerate() {
            laps.apply(offset as u64, event);
            if matches!(event, Event::RaceStarted { .. }) {
                let at = SourceTime::from_micros(ALT_OFFSET);
                laps.note_start(&race(), &id("alt"), at, 0);
            }
        }
        laps
    }

    #[test]
    fn an_alternates_laps_do_not_change_when_the_primarys_start_is_placed_later() {
        // The primary was dead at the start. The alternate has its own start.
        let mut events = vec![offset("alt", ALT_OFFSET), started(Some(timing()))];
        events.extend([alt(5 * S), alt(15 * S), alt(25 * S), count_from("alt")]);
        let filters = LapFilters {
            first_lap: FirstLap::FromTone,
            ..LapFilters::default()
        };
        let read = |laps: &RaceLaps| laps.seat(&race(), &id("oft"), &seat0(), filters);
        let mut laps = fold_with_a_dead_primary(&events);
        let before = read(&laps);
        // Timed from the tone, by the alternate's own start: lap 1 is five seconds.
        assert_eq!(times(&before), vec![5 * S, 10 * S, 10 * S]);
        // Hours later the primary is measured, and its start of the race is placed.
        laps.note_start(
            &race(),
            &id("oft"),
            SourceTime::from_micros(PRIMARY_OFFSET),
            0,
        );
        let after = read(&laps);
        assert_eq!(times(&after), times(&before));
        // Only where the laps are shown moves: on to the primary's clock.
        assert_eq!(after.tone_at, Some(at(0)));
        assert_eq!(after.intervals[0].ended_at, at(5 * S));
    }

    #[test]
    fn a_crossing_moved_or_put_in_before_the_clocks_were_tied_stays_where_it_was_put() {
        let mut events = vec![offset("alt", ALT_OFFSET), started(Some(timing()))];
        events.extend([
            alt(5 * S),
            alt(15 * S),
            alt(25 * S),
            alt(35 * S),
            count_from("alt"),
        ]);
        let second = LogRef(events.len() as u64 - 4);
        // With no tie to the primary the page shows the alternate's own clock, and that
        // is the clock the marshal's times are on.
        events.push(Event::LapAdjusted {
            race: race(),
            crossing: second,
            at: SourceTime::from_micros(ALT_OFFSET + 16 * S),
        });
        events.push(Event::LapInserted {
            race: race(),
            adapter: id("oft"),
            seat: seat0(),
            at: SourceTime::from_micros(ALT_OFFSET + 45 * S),
        });
        let read =
            |laps: &RaceLaps| laps.seat(&race(), &id("oft"), &seat0(), LapFilters::default());
        let mut laps = fold_with_a_dead_primary(&events);
        assert_eq!(times(&read(&laps)), vec![11 * S, 9 * S, 10 * S, 10 * S]);
        laps.note_start(
            &race(),
            &id("oft"),
            SourceTime::from_micros(PRIMARY_OFFSET),
            0,
        );
        let after = read(&laps);
        assert_eq!(times(&after), vec![11 * S, 9 * S, 10 * S, 10 * S]);
        assert_eq!(after.intervals[0].ended_at, at(16 * S));
        assert_eq!(after.intervals[3].ended_at, at(45 * S));
    }

    // --- Comparing the timers -------------------------------------------------------

    #[test]
    fn when_every_timer_heard_every_pass_nothing_was_missed() {
        let mut events = opening(timing());
        for pass in [10, 20, 30] {
            events.extend([
                primary(pass * S),
                alt(pass * S + 40_000),
                alt2(pass * S - 30_000),
            ]);
        }
        let compared = compared(&events);
        assert_eq!(compared.passes, 3);
        assert_eq!(hits(&compared), vec![("oft", 3), ("alt", 3), ("alt2", 3)]);
        assert!(compared.missed.is_empty());
    }

    #[test]
    fn a_pass_only_another_timer_heard_is_listed_as_missed_and_is_not_a_lap() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            primary(20 * S),
            alt(20 * S),
            alt(30 * S),
        ]);
        let missed_ref = LogRef(events.len() as u64 - 1);
        let compared = compared(&events);
        assert_eq!(compared.passes, 3);
        assert_eq!(hits(&compared), vec![("oft", 2), ("alt", 3), ("alt2", 0)]);
        assert_eq!(
            compared.missed,
            vec![MissedPass {
                crossing: missed_ref,
                at: at(30 * S),
                timer: id("alt"),
            }]
        );
        assert_eq!(times(&read(&events)), vec![10 * S]);
    }

    #[test]
    fn a_missed_pass_the_marshal_puts_in_is_no_longer_missed() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            alt(20 * S),
            primary(30 * S),
            alt(30 * S),
        ]);
        assert_eq!(compared(&events).missed.len(), 1);
        events.push(Event::LapInserted {
            race: race(),
            adapter: id("oft"),
            seat: seat0(),
            at: at(20 * S),
        });
        let compared = compared(&events);
        assert!(compared.missed.is_empty());
        assert_eq!(compared.passes, 3);
        // The primary still did not hear it: a person put it in.
        assert_eq!(hits(&compared)[..2], [("oft", 2), ("alt", 3)]);
        assert_eq!(times(&read(&events)), vec![10 * S, 10 * S]);
    }

    #[test]
    fn a_pass_the_marshal_took_out_is_not_one_the_timer_missed() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), primary(20 * S), primary(30 * S)]);
        let removed = LogRef(events.len() as u64 - 2);
        events.extend([alt(10 * S), alt(20 * S), alt(30 * S)]);
        events.push(Event::LapRemoved {
            race: race(),
            crossing: removed,
            reason: None,
            note: None,
        });
        let compared = compared(&events);
        assert!(compared.missed.is_empty());
        assert_eq!(compared.passes, 2);
    }

    #[test]
    fn another_timers_false_trigger_under_the_minimum_lap_is_not_a_missed_pass() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            primary(20 * S),
            alt(20 * S),
            // The alternate fires again two seconds on. Its own reading filters that.
            alt(22 * S),
        ]);
        let filters = LapFilters {
            min_lap_micros: Some(5 * S),
            ..LapFilters::default()
        };
        assert!(compared_with(&events, filters).missed.is_empty());
        // With no minimum lap it is a pass like any other, and the marshal is shown it.
        assert_eq!(compared(&events).missed.len(), 1);
    }

    #[test]
    fn a_minimum_lap_under_a_second_narrows_what_counts_as_the_same_pass() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            alt(10 * S + 900_000),
            alt(11 * S + 800_000),
            alt(12 * S + 700_000),
        ]);
        let filters = LapFilters {
            min_lap_micros: Some(500_000),
            ..LapFilters::default()
        };
        // Whoop laps under a second: each of the alternate's later passes is its own.
        let compared = compared_with(&events, filters);
        assert_eq!(compared.missed.len(), 3);
        assert_eq!(compared.passes, 4);
        assert_eq!(hits(&compared)[..2], [("oft", 1), ("alt", 4)]);
    }

    #[test]
    fn there_is_no_comparison_against_a_counted_timer_that_started_again() {
        let mut events = opening(timing());
        events.extend([
            session("oft", "first"),
            primary(10 * S),
            alt(10 * S),
            session("oft", "second"),
            primary(20 * S),
            alt(20 * S),
        ]);
        let laps = fold(&events);
        // Its later crossings are on a clock nothing can be laid beside.
        let none = laps.compare(&race(), &id("oft"), &seat0(), LapFilters::default());
        assert_eq!(none, None);
    }

    #[test]
    fn two_alternates_that_heard_the_same_missed_pass_list_it_once() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(20 * S),
            alt2(20 * S + 50_000),
            primary(30 * S),
        ]);
        let compared = compared(&events);
        assert_eq!(compared.missed.len(), 1);
        assert_eq!(compared.missed[0].timer, id("alt"));
        assert_eq!(compared.passes, 3);
        assert_eq!(hits(&compared), vec![("oft", 2), ("alt", 1), ("alt2", 1)]);
    }

    #[test]
    fn with_an_alternate_counted_the_primary_is_the_one_compared_against_it() {
        let mut events = opening(timing());
        events.extend([
            primary(10 * S),
            alt(10 * S),
            primary(20 * S),
            alt(30 * S),
            primary(30 * S),
            count_from("alt"),
        ]);
        let compared = compared(&events);
        assert_eq!(compared.passes, 3);
        assert_eq!(compared.missed.len(), 1);
        assert_eq!(compared.missed[0].timer, id("oft"));
        assert_eq!(compared.missed[0].at, at(20 * S));
        assert_eq!(hits(&compared)[..2], [("oft", 3), ("alt", 2)]);
    }

    #[test]
    fn a_timer_whose_clock_cannot_be_laid_beside_the_primarys_is_left_out_of_the_comparison() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), alt(10 * S), alt2(15 * S), primary(20 * S)]);
        let mut laps = fold(&events);
        laps.starts.remove(&(race(), id("alt2")));
        let compared = laps
            .compare(&race(), &id("oft"), &seat0(), LapFilters::default())
            .unwrap();
        assert_eq!(hits(&compared), vec![("oft", 2), ("alt", 1)]);
        assert!(compared.missed.is_empty());
    }

    #[test]
    fn there_is_nothing_to_compare_without_an_alternate_or_on_another_timers_seat() {
        let events = vec![started(None), primary(10 * S), primary(20 * S)];
        let none = fold(&events).compare(&race(), &id("oft"), &seat0(), LapFilters::default());
        assert_eq!(none, None);
        let mut events = opening(timing());
        events.push(primary(10 * S));
        let other = fold(&events).compare(
            &race(),
            &id("alt"),
            &SeatRef("0".into()),
            LapFilters::default(),
        );
        assert_eq!(other, None);
    }

    // --- Split gates --------------------------------------------------------------

    #[test]
    fn a_pass_at_a_split_gate_is_never_a_lap() {
        let mut events = opening(timing());
        events.extend([primary(10 * S), split("s1", 14 * S), split("s2", 17 * S)]);
        let laps = read(&events);
        assert_eq!(laps.lap_count(), 0);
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
    fn laps_read_from_an_alternate_have_their_splits_too() {
        let mut events = opening(timing());
        events.extend([
            alt(10 * S),
            split("s1", 14 * S),
            alt(20 * S),
            split("s1", 23 * S),
            count_from("alt"),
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

//! One event's whole state, folded from its log, and the one door every command goes through.
//!
//! [`EventState`] holds the other folds of this crate side by side: the phase tree, the
//! races, their laps, the rulings and the class rosters. It is built by applying the log in
//! order and can be caught up one event at a time.
//!
//! - [`EventState::check`] takes a console [`Command`] and gives the facts to append, or the
//!   reason it is refused. It appends nothing.
//! - [`EventState::due`] gives the facts that **time alone** has made true: a staged race
//!   reaching its tone, a timed race running out. The Director appends them before it does
//!   anything else, stamped with the moment they fell due, so the log reads the same however
//!   late somebody looked.
//!
//! Like the rest of the crate this is pure: the clock comes in as an argument.

use std::collections::{BTreeMap, BTreeSet};

use gridfpv_events::{
    AdapterId, ClassId, Command, EndCondition, Event, FieldSlice, Format, LapRules, LineupEntry,
    PhaseId, PhaseKind, PilotId, ProtestId, RaceId, RaceSetup, SeatSource, SourceTime, StartOwner,
};
use thiserror::Error;

use crate::heat::RaceEntry;
use crate::laps::{LapFilters, RaceLaps};
use crate::phase::{Inputs, PhaseResult, SeatWho, Tree};
use crate::race::{Race, RaceCommand, RaceError, RaceState, Races};
use crate::rulings::{LockError, Rulings};

/// A race's video recording, as the log has it.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct RaceVideo {
    /// The recording, as the recorder named it.
    pub file: String,
    /// The Director's clock at the file's first frame, in epoch microseconds.
    pub first_frame_at: i64,
    /// Whether `file` has no overlay in it, so one can be drawn onto it.
    pub clean: bool,
    /// A second recording made alongside, with the live overlay in it.
    pub overlay_file: Option<String>,
    /// The Director's clock at the first frame of `overlay_file`, where it was kept.
    pub overlay_first_frame_at: Option<i64>,
    /// The mark of the race's laps when it was filmed.
    pub filmed_key: Option<String>,
    /// The latest render: the finished file, and the mark of the laps it shows.
    pub rendered: Option<(String, String)>,
}

/// Why a command was refused. Nothing was appended.
#[derive(Debug, Clone, PartialEq, Eq, Error)]
pub enum Refusal {
    #[error(transparent)]
    Race(#[from] RaceError),
    #[error(transparent)]
    Lock(#[from] LockError),
    #[error("there is no phase {0:?}")]
    UnknownPhase(PhaseId),
    #[error("a lap rule cannot be a negative time")]
    NegativeLapRule,
    #[error("{0:?} is not a heat")]
    NotAHeat(PhaseId),
    #[error("{0:?} is locked; unlock it first")]
    Locked(PhaseId),
    #[error("{heat:?} is waiting on {on:?} to finish")]
    HeatWaiting { heat: PhaseId, on: PhaseId },
    #[error("{0:?} is already complete")]
    HeatComplete(PhaseId),
    #[error("{0:?} has nobody to race")]
    NobodyToRace(PhaseId),
    #[error("{0:?} is timed by the event's timing, and the event has no primary timer yet")]
    NoEventTimer(PhaseId),
    #[error("{0:?} holds other phases; remove those first")]
    HasChildren(PhaseId),
    #[error("{0:?} has races; a heat that was raced cannot be removed")]
    HasRaces(PhaseId),
    #[error(
        "{0:?} has a saved race, so only its name can change now; changing its format, its pilots or where it sits would change results already flown"
    )]
    Raced(PhaseId),
    #[error("a phase cannot be its own parent, or sit beneath itself")]
    ParentLoop,
    #[error("the pass window can be 10 seconds at most")]
    PassWindowTooLong,
    #[error("that crossing is not part of race {0:?}")]
    NotACrossing(RaceId),
    #[error("race {0:?} is not timed by that timer at the start/finish")]
    NotALapTimer(RaceId),
    #[error("race {0:?} is counted from that timer already")]
    LapTimerUnchanged(RaceId),
    #[error("that seat is not in the lineup of race {0:?}")]
    SeatNotInRace(RaceId),
    #[error("pilot {pilot:?} is not in race {race:?}")]
    PilotNotInRace { race: RaceId, pilot: PilotId },
    #[error("pilot {pilot:?} is not in {phase:?}")]
    PilotNotInPhase { phase: PhaseId, pilot: PilotId },
    #[error("that seat in race {0:?} has a pilot named on it, so it cannot be taken")]
    SeatNotOpen(RaceId),
    #[error("pilot {pilot:?} already has a seat of their own in race {race:?}")]
    AlreadyInRace { race: RaceId, pilot: PilotId },
    #[error("pilot {pilot:?} already has that seat in race {race:?}")]
    AlreadyOnSeat { race: RaceId, pilot: PilotId },
    #[error("a position starts at 1")]
    BadPosition,
    #[error("pilot {pilot:?} is already out of race {race:?}")]
    AlreadyOut { race: RaceId, pilot: PilotId },
    #[error("there is nothing to undo")]
    NothingToUndo,
    #[error("there is no open protest {0:?}")]
    NoOpenProtest(ProtestId),
    #[error("{0:?} is not locked")]
    NotLocked(PhaseId),
    #[error("only a timer or the Director can log that")]
    NotACommand,
    // --- pilot sign-up (docs/primitives.md §11.5) ---
    #[error("{0:?} is not set up for pilots to sign up")]
    NoSignup(PhaseId),
    #[error("pilots sign up for a phase that holds heats, and {0:?} is a heat")]
    NotAGroup(PhaseId),
    #[error("{0}")]
    BadSignupRules(&'static str),
    #[error("sign-up for {0:?} is not open")]
    SignupClosed(PhaseId),
    #[error("{0:?} is closed to changes from a phone. Ask the director")]
    HeatClosedToPilots(PhaseId),
    #[error("{0:?} has started or been flown, so who is in it cannot change")]
    HeatAlreadyRaced(PhaseId),
    #[error("{0:?} has a race that is not saved or thrown out yet. Decide it first")]
    RaceStillOn(PhaseId),
    #[error("that seat is not one of the seats of {0:?}")]
    NotASignupSeat(PhaseId),
    #[error("that seat in {0:?} is already taken")]
    SeatTaken(PhaseId),
    #[error("{pilot:?} is already in {heat:?}")]
    AlreadyInHeat { heat: PhaseId, pilot: PilotId },
    #[error("{pilot:?} is not in {heat:?}")]
    PilotNotInHeat { heat: PhaseId, pilot: PilotId },
    #[error("{pilot:?} already holds {limit} spots, which is the most at once")]
    HoldingTooMany { pilot: PilotId, limit: u32 },
    #[error("{pilot:?} has no runs left. The limit is {allowed}")]
    NoRunsLeft { pilot: PilotId, allowed: u32 },
    #[error("{pilot:?} has a heat too close to that one. Heats to sit out in between: {rest}")]
    NeedsRest { pilot: PilotId, rest: u32 },
    #[error("there is no free spot on that seat in {0:?} right now. One opens when a heat fills")]
    NoFreeSpot(PhaseId),
    #[error("a pilot can only be pulled forward, into an earlier heat")]
    PullNotForward,
    #[error("those two heats are not in the same sign-up phase")]
    NotSameSignup,
}

/// One pilot's place in a class.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct ClassPlace {
    pub pilot: PilotId,
    /// 1 for the top. Every pilot on the roster has a different position.
    pub position: u32,
    /// The phase that placed them. `None` for a pilot no counted phase has placed: they
    /// come last, in roster order.
    pub placed_by: Option<PhaseId>,
}

/// One event's state.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct EventState {
    pub tree: Tree,
    pub races: Races,
    pub laps: RaceLaps,
    pub rulings: Rulings,
    /// Each class in the event and its roster, in roster order.
    pub rosters: BTreeMap<ClassId, Vec<PilotId>>,
    /// The event's pilot list: who is at the event, in the director's order. A pilot who
    /// is only in a class roster or a heat is in the event too; this is the list for the
    /// ones who are in neither yet.
    pub event_pilots: Vec<PilotId>,
    /// Each timer's clock minus the Director's, as last measured.
    pub clock_offsets: BTreeMap<AdapterId, i64>,
    /// Each race's start on each of its timers' own clocks, where the offset was known,
    /// with the run of that clock it was placed on (a timer that restarts begins its clock
    /// again).
    pub starts_on_timer: BTreeMap<(RaceId, AdapterId), (SourceTime, u32)>,
    /// The timers that are away: each one that dropped its link and has not come back,
    /// with when it dropped (server clock, microseconds).
    pub away_since: BTreeMap<AdapterId, i64>,
    /// For a running first-to-N race whose pilots have all finished: when the last of them
    /// did, on the Director's clock. Cleared if a ruling takes a finish away.
    pub all_finished_at: BTreeMap<RaceId, i64>,
    /// The order the director set for a class's phases in its standings, the deciding one
    /// first. A class with none here uses the worked-out order. See
    /// [`counted_phases`](Self::counted_phases).
    pub class_phases: BTreeMap<ClassId, Vec<PhaseId>>,
    /// The phases the director said do not count toward their class's standings.
    pub not_counted: BTreeSet<PhaseId>,
    /// The order the director set for the run queue. Heats not in it follow in the default
    /// order.
    pub queue_order: Vec<PhaseId>,
    /// The event's lap rules, as last set.
    pub lap_rules: LapRules,
    /// The event's timing, as last set: which timer does what. `None` until it is set.
    pub timing: Option<gridfpv_events::EventTiming>,
    /// Each race's video recording.
    pub videos: BTreeMap<RaceId, RaceVideo>,
    /// Where in the log each race begins: the offset of its first fact. A race's signal is
    /// logged from there on, so this is where to start reading for it.
    pub race_log_start: BTreeMap<RaceId, u64>,
    /// Who has taken which open seat, and when (see [`crate::checkin`]).
    pub check_ins: crate::checkin::CheckIns,
    /// What pilot sign-up keeps beside the heats' lineups (see [`crate::signup`]).
    pub signups: crate::signup::Signups,
    /// The heat the director last put on the timer, or last started. Read it through
    /// [`EventState::on_timer`], which also knows about a race that is on and a heat that
    /// has since been removed.
    pub put_on_timer: Option<PhaseId>,
    /// How many log entries have been applied: the offset the next one will have.
    pub applied: u64,
}

/// How long a race's primary may be away before the race's laps go over to an
/// alternate: three seconds, in microseconds. Long enough that a blip in the link is not
/// a failure, short enough that the live lap counts are not left standing.
pub const PRIMARY_AWAY_MICROS: i64 = 3_000_000;

impl EventState {
    /// An empty state.
    pub fn new() -> Self {
        Self::default()
    }

    /// Apply the log entry stored at `offset`. Entries must be applied in order; one at or
    /// below what was already applied is skipped, so catching up twice is harmless.
    pub fn apply(&mut self, offset: u64, recorded_at: Option<i64>, event: &Event) {
        if offset < self.applied {
            return;
        }
        self.tree.apply(event);
        self.races.apply(recorded_at, event);
        self.laps.apply(offset, event);
        self.rulings.apply(event);
        self.check_ins.apply(offset, recorded_at, event);
        if let Event::Pass(pass) = event {
            self.away_since.remove(&pass.adapter);
        }
        // A pass an alternate heard is a pass on the lineup's seat, for who is still flying.
        if let Event::Pass(pass) = event
            && pass.gate.is_lap_gate()
            && let Some(race) = &pass.race
            && let Some(timing) = self.races.get(race).and_then(|r| r.setup.timing.as_ref())
            && let Some(seat) = timing
                .alternates
                .iter()
                .filter(|source| source.adapter == pass.adapter && source.gate == pass.gate)
                .find_map(|source| source.lineup_seat(&pass.seat))
        {
            let (primary, seat) = (timing.primary.clone(), seat.clone());
            self.check_ins
                .seat_active(race, &primary, &seat, recorded_at);
        }
        self.signups.apply(event);
        match event {
            Event::RosterSet { class, pilots } => {
                self.rosters.insert(class.clone(), pilots.clone());
            }
            Event::RosterRemoved { class } => {
                self.rosters.remove(class);
            }
            Event::EventPilotsSet { pilots } => {
                // A pilot is on the list once, at the place they were first given.
                let mut seen = BTreeSet::new();
                self.event_pilots = pilots
                    .iter()
                    .filter(|pilot| seen.insert((*pilot).clone()))
                    .cloned()
                    .collect();
            }
            Event::QueueSet { heats } => self.queue_order = heats.clone(),
            Event::LapRulesSet { rules } => self.lap_rules = *rules,
            Event::TimingSet { timing } => self.timing = Some(timing.clone()),
            Event::VideoRecorded {
                race,
                file,
                first_frame_at,
                clean,
                overlay_file,
                overlay_first_frame_at,
                laps_key,
            } => {
                self.videos.insert(
                    race.clone(),
                    RaceVideo {
                        file: file.clone(),
                        first_frame_at: *first_frame_at,
                        clean: *clean,
                        overlay_file: overlay_file.clone(),
                        overlay_first_frame_at: *overlay_first_frame_at,
                        filmed_key: laps_key.clone(),
                        rendered: None,
                    },
                );
            }
            Event::VideoRendered {
                race,
                file,
                laps_key,
            } => {
                if let Some(video) = self.videos.get_mut(race) {
                    video.rendered = Some((file.clone(), laps_key.clone()));
                }
            }
            Event::VideoRemoved { race } => {
                self.videos.remove(race);
            }
            Event::StandingsSet { class, phases } => {
                self.class_phases.insert(class.clone(), phases.clone());
            }
            Event::PhaseCounts { phase, counts } => {
                if *counts {
                    self.not_counted.remove(phase);
                } else {
                    self.not_counted.insert(phase.clone());
                }
            }
            Event::ClockOffset {
                adapter,
                offset_micros,
                ..
            } => {
                self.clock_offsets.insert(adapter.clone(), *offset_micros);
                self.away_since.remove(adapter);
                // A timer measured after the start still places that start, if nothing
                // had placed it yet.
                self.place_starts();
            }
            Event::AdapterDisconnected { adapter } => {
                if let Some(at) = recorded_at {
                    self.away_since.entry(adapter.clone()).or_insert(at);
                }
            }
            // A timer that says anything is not away, whatever this log last heard: the
            // word that it came back may have gone to another event's log.
            Event::AdapterConnected { adapter } | Event::SeatSeen { adapter, .. } => {
                self.away_since.remove(adapter);
            }
            Event::SessionStarted { adapter, .. } => {
                // The timer started up: its clock began again, so the old offset is for a
                // clock that no longer exists. It must not place a start until measured.
                self.clock_offsets.remove(adapter);
            }
            Event::HeatOnTimer { heat } => {
                self.put_on_timer = Some(heat.clone());
            }
            Event::RaceStarting { setup, .. } => {
                // A heat whose race starts is on the timer, whatever was there before.
                self.put_on_timer = Some(setup.heat.clone());
                self.race_log_start
                    .entry(setup.race.clone())
                    .or_insert(offset);
            }
            Event::RaceStarted { setup } => {
                self.put_on_timer = Some(setup.heat.clone());
                self.race_log_start
                    .entry(setup.race.clone())
                    .or_insert(offset);
                self.place_starts();
            }
            _ => {}
        }
        self.note_all_finished(recorded_at);
        self.applied = offset + 1;
    }

    /// Keep [`EventState::all_finished_at`] true for the running race, after an entry
    /// recorded at `recorded_at` was applied.
    fn note_all_finished(&mut self, recorded_at: Option<i64>) {
        let Some(race) = self.races.running() else {
            self.all_finished_at.clear();
            return;
        };
        let id = race.setup.race.clone();
        let target = match self.tree.format_for(&race.setup.heat).map(|f| f.race.end) {
            Some(EndCondition::FirstToLaps(n)) => n as usize,
            _ => return,
        };
        // Only named pilots count. An open seat has nobody to wait for. Nor has a pilot who
        // is out of the race: when everyone still flying has finished, the race is over. If
        // every pilot is out, there is nobody left to wait for either.
        let named = race
            .setup
            .lineup
            .iter()
            .filter(|entry| entry.pilot.is_some());
        let mut pilots = named.clone().filter(|entry| {
            entry
                .pilot
                .as_ref()
                .is_some_and(|pilot| !self.rulings.is_out(&id, pilot))
        });
        let all = named.clone().next().is_some()
            && pilots.all(|entry| {
                self.laps
                    .seat(
                        &id,
                        &entry.adapter,
                        &entry.seat,
                        self.filters_for(race, &entry.adapter),
                    )
                    .lap_count()
                    >= target
            });
        match (all, recorded_at) {
            (true, Some(at)) => {
                self.all_finished_at.entry(id).or_insert(at);
            }
            (true, None) => {}
            (false, _) => {
                self.all_finished_at.remove(&id);
            }
        }
    }

    /// The class a phase is for, when it can be told (`docs/primitives.md` §5.3).
    ///
    /// A phase is for a class when the director said so, or its field is that class's
    /// roster. Failing that, it is for the class of a phase it takes its pilots from (a bracket seeded from
    /// qualifying). Failing that, it is for the class its own phases are for (a "Mains"
    /// that only holds heats seeded from qualifying), and failing that for the class of
    /// the phase that holds it. A phase that only names pilots, at the top of the event,
    /// is for no class.
    pub fn phase_class(&self, phase: &PhaseId) -> Option<ClassId> {
        let mut at = Some(phase.clone());
        // Up the tree: the phase itself, then each phase that holds it.
        for _ in 0..=self.tree.iter().count() {
            let id = at?;
            if let Some(class) = self.own_class(&id, &mut Vec::new()) {
                return Some(class);
            }
            at = self.tree.get(&id)?.parent.clone();
        }
        None
    }

    /// The class a phase is for by what it says itself, or by what the phases inside it
    /// say: never by where it sits.
    fn own_class(&self, phase: &PhaseId, seen: &mut Vec<PhaseId>) -> Option<ClassId> {
        // A phase can be seeded from a phase seeded from it only by a mistake in the log.
        if seen.contains(phase) {
            return None;
        }
        seen.push(phase.clone());
        let def = self.tree.get(phase)?;
        // The director said so.
        if let Some(class) = &def.class {
            return Some(class.clone());
        }
        match &def.kind {
            PhaseKind::Group { field, .. } => {
                for slice in field {
                    match slice {
                        FieldSlice::Class(class) => return Some(class.clone()),
                        FieldSlice::FromPhase { phase: from, .. } => {
                            if let Some(class) = self.sourced_class(from, seen) {
                                return Some(class);
                            }
                        }
                        FieldSlice::Pilot(_) | FieldSlice::Imported(_) => {}
                    }
                }
            }
            PhaseKind::Heat { lineup } => {
                for seat in lineup {
                    if let SeatSource::FromPhase { phase: from, .. } = &seat.source
                        && let Some(class) = self.sourced_class(from, seen)
                    {
                        return Some(class);
                    }
                }
            }
        }
        // What it holds: the first phase inside it that is for a class.
        let inside: Vec<PhaseId> = self
            .tree
            .children(phase)
            .map(|def| def.id.clone())
            .collect();
        inside.iter().find_map(|child| self.own_class(child, seen))
    }

    /// The class of a phase another one takes its pilots from: its own, or failing that
    /// the class of whatever holds it (a heat inside qualifying).
    fn sourced_class(&self, phase: &PhaseId, seen: &mut Vec<PhaseId>) -> Option<ClassId> {
        let mut at = Some(phase.clone());
        for _ in 0..=self.tree.iter().count() {
            let id = at?;
            if let Some(class) = self.own_class(&id, seen) {
                return Some(class);
            }
            at = self.tree.get(&id)?.parent.clone();
        }
        None
    }

    /// Whether a phase is ranked: it, or a heat anywhere beneath it, has a format that
    /// ranks. Practice is not.
    fn is_ranked(&self, phase: &PhaseId) -> bool {
        self.tree.iter().any(|def| {
            matches!(def.kind, PhaseKind::Heat { .. })
                && (&def.id == phase || self.tree.is_under(&def.id, phase))
                && self
                    .tree
                    .format_for(&def.id)
                    .is_some_and(|format| format.ranking.is_some())
        })
    }

    /// The phases that are a class's own, in the order they were added: each ranked phase
    /// that is for the class and is not held by another phase of the class. Qualifying
    /// with its heats is one phase here, and so is a bracket with its rounds.
    fn own_phases(&self, class: &ClassId) -> Vec<PhaseId> {
        self.tree
            .iter()
            .filter(|def| self.phase_class(&def.id).as_ref() == Some(class))
            .filter(|def| {
                def.parent
                    .as_ref()
                    .is_none_or(|parent| self.phase_class(parent).as_ref() != Some(class))
            })
            .filter(|def| self.is_ranked(&def.id))
            .map(|def| def.id.clone())
            .collect()
    }

    /// Every phase a class's standings could come from, each with whether it counts: the
    /// ones that count first, in the order they are read, then the ones the director said
    /// do not count.
    ///
    /// **Which:** the class's own ranked phases, and any phase the director listed for it
    /// by hand.
    ///
    /// **In what order:** the latest phase first, so the last thing raced decides and the
    /// phases before it place whoever it left out. Where the director set an order of
    /// their own, that order stands, and a phase added since goes ahead of it.
    pub fn class_phase_list(&self, class: &ClassId) -> Vec<(PhaseId, bool)> {
        let listed: Vec<PhaseId> = self
            .class_phases
            .get(class)
            .into_iter()
            .flatten()
            .filter(|phase| self.tree.get(phase).is_some())
            .cloned()
            .collect();
        let mut order: Vec<PhaseId> = self
            .own_phases(class)
            .into_iter()
            .rev()
            .filter(|phase| !listed.contains(phase))
            .collect();
        for phase in listed {
            if !order.contains(&phase) {
                order.push(phase);
            }
        }
        let counts = |phase: &PhaseId| !self.not_counted.contains(phase);
        let mut out: Vec<(PhaseId, bool)> = order
            .iter()
            .filter(|phase| counts(phase))
            .map(|phase| (phase.clone(), true))
            .collect();
        out.extend(
            order
                .iter()
                .filter(|phase| !counts(phase))
                .map(|phase| (phase.clone(), false)),
        );
        out
    }

    /// The phases that count toward a class's standings, the deciding one first.
    pub fn counted_phases(&self, class: &ClassId) -> Vec<PhaseId> {
        self.class_phase_list(class)
            .into_iter()
            .filter(|(_, counts)| *counts)
            .map(|(phase, _)| phase)
            .collect()
    }

    /// A class's standings: everyone on its roster, 1 to n.
    ///
    /// The class's counted phases are read in order. The first one's ranking places the
    /// pilots it holds. Each later phase places only pilots still unplaced, below everyone
    /// already placed. Pilots no counted phase holds come last, in roster order. A pilot
    /// who is not on the roster is left out.
    pub fn class_standings(
        &self,
        class: &ClassId,
        results: &BTreeMap<PhaseId, PhaseResult>,
    ) -> Vec<ClassPlace> {
        let roster = self.rosters.get(class).cloned().unwrap_or_default();
        let mut out: Vec<ClassPlace> = Vec::new();
        for phase in &self.counted_phases(class) {
            let Some(result) = results.get(phase) else {
                continue;
            };
            for placed in &result.ranking {
                let fresh = roster.contains(&placed.pilot)
                    && !out.iter().any(|place| place.pilot == placed.pilot);
                if fresh {
                    out.push(ClassPlace {
                        pilot: placed.pilot.clone(),
                        position: out.len() as u32 + 1,
                        placed_by: Some(phase.clone()),
                    });
                }
            }
        }
        for pilot in roster {
            if !out.iter().any(|place| place.pilot == pilot) {
                out.push(ClassPlace {
                    pilot,
                    position: out.len() as u32 + 1,
                    placed_by: None,
                });
            }
        }
        out
    }

    /// The race a crossing belongs to, when it is logged at `now` (Director's clock).
    ///
    /// Normally that is the race running now. But a timer reports a crossing a little after
    /// it happened (it waits for the signal to fall), so a pilot's last crossing can arrive
    /// just after the race was stopped. Such a crossing still belongs to that race, as long
    /// as the race has not been saved or discarded yet:
    ///
    /// - where the timer's clock is known, when the crossing happened at or before the stop;
    /// - where it is not, when the crossing arrives within [`Self::LATE_PASS_MICROS`] of it.
    ///
    /// Anything else belongs to no race.
    pub fn race_for_pass(&self, pass: &gridfpv_events::Pass, now: i64) -> Option<RaceId> {
        if let Some(running) = self.races.running() {
            return Some(running.setup.race.clone());
        }
        let stopped = self
            .races
            .undecided()
            .filter(|race| race.state == RaceState::Stopped)?;
        let on_this_timer = stopped
            .setup
            .lineup
            .iter()
            .any(|entry| entry.adapter == pass.adapter)
            || stopped
                .setup
                .timing
                .as_ref()
                .is_some_and(|timing| timing.other_timers().contains(&&pass.adapter));
        let stopped_at = stopped.stopped_at?;
        let in_time = match self.clock_offsets.get(&pass.adapter) {
            Some(offset) => pass.at.micros <= stopped_at + offset,
            None => now - stopped_at <= Self::LATE_PASS_MICROS,
        };
        (on_this_timer && in_time).then(|| stopped.setup.race.clone())
    }

    /// How long after a stop a crossing is still taken for the stopped race, on a timer
    /// whose clock is not known.
    pub const LATE_PASS_MICROS: i64 = 1_000_000;

    /// The heats that can be raced now: every seat resolved, somebody to race, not complete,
    /// not locked. In tree order.
    fn ready_heats(&self, results: &BTreeMap<PhaseId, PhaseResult>) -> Vec<PhaseId> {
        self.tree
            .iter()
            .filter(|def| matches!(def.kind, PhaseKind::Heat { .. }))
            .filter(|def| {
                results.get(&def.id).is_some_and(|result| {
                    !result.waiting
                        && !result.complete
                        && result
                            .lineup
                            .iter()
                            .any(|seat| matches!(seat.who, SeatWho::Pilot(_) | SeatWho::Open))
                }) && !self.rulings.is_locked(&self.tree, &def.id)
            })
            .map(|def| def.id.clone())
            .collect()
    }

    /// The run queue: the heats that can be raced now, in the order suggested. Heats the
    /// director put in order come first, in that order; the rest follow in the order the
    /// phases were set up, which runs one phase to completion before the next.
    pub fn queue(&self, results: &BTreeMap<PhaseId, PhaseResult>) -> Vec<PhaseId> {
        let mut ready = self.ready_heats(results);
        let place = |heat: &PhaseId| {
            self.queue_order
                .iter()
                .position(|queued| queued == heat)
                .unwrap_or(usize::MAX)
        };
        // Stable: heats the director did not place keep their tree order.
        ready.sort_by_key(place);
        ready
    }

    /// A helper order for the run queue that spaces pilots out: the heat whose pilots have
    /// waited longest goes first, so nobody flies back to back when it can be avoided. The
    /// director asks for this; it is never applied by itself.
    pub fn queue_spaced(&self, results: &BTreeMap<PhaseId, PhaseResult>) -> Vec<PhaseId> {
        // Each pilot's latest race, by its place in the order races were flown.
        let mut last_flew: BTreeMap<&PilotId, usize> = BTreeMap::new();
        for (index, race) in self.races.iter().enumerate() {
            for entry in &race.setup.lineup {
                if let Some(pilot) = &entry.pilot {
                    last_flew.insert(pilot, index);
                }
            }
        }
        let mut waiting: Vec<PhaseId> = self.ready_heats(results);
        let mut out = Vec::new();
        let mut next = self.races.iter().count();
        // Pick one heat at a time, then count its pilots as having just flown.
        while !waiting.is_empty() {
            let rested = |heat: &PhaseId| -> Option<usize> {
                results[heat]
                    .field
                    .iter()
                    .filter_map(|pilot| last_flew.get(pilot).copied())
                    .max()
            };
            let pick = (0..waiting.len())
                .min_by_key(|index| rested(&waiting[*index]))
                .unwrap_or(0);
            let heat = waiting.remove(pick);
            for pilot in &results[&heat].field {
                last_flew.insert(pilot, next);
            }
            next += 1;
            out.push(heat);
        }
        out
    }

    /// The stretch of the log that holds a race's signal: from its first fact up to the
    /// first fact of the next race to begin (or the end of the log). `None` for a race that
    /// does not exist.
    pub fn race_log_range(&self, race: &RaceId) -> Option<(u64, u64)> {
        let from = *self.race_log_start.get(race)?;
        let to = self
            .race_log_start
            .values()
            .copied()
            .filter(|start| *start > from)
            .min()
            .unwrap_or(self.applied);
        Some((from, to))
    }

    /// Put each started race's start on the clocks of its timers, where that is known and
    /// not yet placed. A placed start is never moved: laps must not shift under a later,
    /// slightly different measurement.
    fn place_starts(&mut self) {
        for race in self.races.iter() {
            let Some(started_at) = race.started_at else {
                continue;
            };
            // The lineup's timers, and the race's other timers: an alternate's signal is
            // laid beside the primary's by the two starts.
            let others = race
                .setup
                .timing
                .iter()
                .flat_map(|timing| timing.other_timers());
            for adapter in race
                .setup
                .lineup
                .iter()
                .map(|entry| &entry.adapter)
                .chain(others)
            {
                let Some(offset) = self.clock_offsets.get(adapter) else {
                    continue;
                };
                let placed = *self
                    .starts_on_timer
                    .entry((race.setup.race.clone(), adapter.clone()))
                    .or_insert((
                        SourceTime::from_micros(started_at + offset),
                        self.laps.clock_run(adapter),
                    ));
                self.laps
                    .note_start(&race.setup.race, adapter, placed.0, placed.1);
            }
        }
    }

    /// Work out every phase: fields, lineups, rankings and what is complete.
    pub fn results(&self) -> BTreeMap<PhaseId, PhaseResult> {
        self.tree.evaluate(self)
    }

    /// The lap filters one timer's seats in a race are read under: the rules of the format
    /// in force, and the race's start on that timer's clock where it is known.
    pub fn filters_for(&self, race: &Race, adapter: &AdapterId) -> LapFilters {
        let rules = self
            .tree
            .format_for(&race.setup.heat)
            .map(|format| &format.race);
        let start = self
            .starts_on_timer
            .get(&(race.setup.race.clone(), adapter.clone()));
        LapFilters {
            min_lap_micros: rules
                .and_then(|rules| rules.min_lap_micros)
                .or(self.lap_rules.min_lap_micros),
            lap_reset_micros: rules.and_then(|rules| rules.lap_reset_micros),
            ignore_before_micros: self.lap_rules.ignore_before_micros,
            start_at: start.map(|(at, _)| *at),
            first_lap: rules.map(|rules| rules.first_lap).unwrap_or_default(),
            start_clock_run: start.map_or(0, |(_, run)| *run),
        }
    }

    /// The format in force for a heat, if any phase at or above it sets one.
    pub fn format_for(&self, heat: &PhaseId) -> Option<&Format> {
        self.tree.format_for(heat)
    }

    /// The facts time alone has made true by `now` (server clock, microseconds), each with
    /// the moment it fell due. Append them, in order, stamped with that moment.
    pub fn due(&self, now: i64) -> Vec<(i64, Event)> {
        let mut out = Vec::new();
        for race in self.races.iter() {
            match race.state {
                RaceState::Staging => {
                    if let Some(tone_at) = race.tone_at.filter(|at| *at <= now) {
                        out.push((
                            tone_at,
                            Event::RaceStarted {
                                setup: race.setup.clone(),
                            },
                        ));
                        // The race may also have run out already, if nobody looked for a
                        // long time.
                        if let Some(end) = self.runs_out(race, tone_at).filter(|at| *at <= now) {
                            out.push((
                                end,
                                Event::RaceStopped {
                                    race: race.setup.race.clone(),
                                },
                            ));
                        }
                    }
                }
                RaceState::Running => {
                    let end = race
                        .started_at
                        .and_then(|started| self.runs_out(race, started));
                    // A seat left idle is dropped, unless the race ended first.
                    for (at, adapter, seat) in self.idle_seats(race) {
                        if at <= now && end.is_none_or(|end| at < end) {
                            out.push((
                                at,
                                Event::SeatDropped {
                                    race: race.setup.race.clone(),
                                    adapter,
                                    seat,
                                },
                            ));
                        }
                    }
                    if let Some((at, timer)) = self.switch_due(race)
                        && at <= now
                        && end.is_none_or(|end| at < end)
                    {
                        out.push((
                            at,
                            Event::LapTimerSet {
                                race: race.setup.race.clone(),
                                timer,
                                auto: true,
                            },
                        ));
                    }
                    if let Some(end) = end.filter(|at| *at <= now) {
                        out.push((
                            end,
                            Event::RaceStopped {
                                race: race.setup.race.clone(),
                            },
                        ));
                    }
                }
                _ => {}
            }
        }
        out.sort_by_key(|(at, _)| *at);
        out
    }

    /// When a running race's laps go over to an alternate by themselves, and which one.
    ///
    /// - The primary's link dropped **during this race** and has been down for
    ///   [`PRIMARY_AWAY_MICROS`]. A primary that was already away at the start is the
    ///   director's to deal with: this log may simply not have heard it come back.
    /// - The alternate is known to be there: its start of this race was placed on its
    ///   clock (so it was measured, and its laps can be read), and its link is not down.
    /// - Nobody, and nothing, has set the race's lap timer yet: it happens once, and from
    ///   then on the choice is a person's.
    fn switch_due(&self, race: &Race) -> Option<(i64, AdapterId)> {
        let timing = race.setup.timing.as_ref()?;
        let id = &race.setup.race;
        if self.laps.lap_timer_was_set(id) {
            return None;
        }
        let started = race.started_at?;
        let away = *self.away_since.get(&timing.primary)?;
        if away < started {
            return None;
        }
        let timer = timing
            .alternates
            .iter()
            .map(|source| &source.adapter)
            .find(|adapter| {
                !self.away_since.contains_key(*adapter)
                    && self
                        .starts_on_timer
                        .contains_key(&(id.clone(), (*adapter).clone()))
            })?;
        Some((away + PRIMARY_AWAY_MICROS, timer.clone()))
    }

    /// The next moment [`EventState::due`] will have something new, if any.
    pub fn next_due(&self) -> Option<i64> {
        self.races
            .iter()
            .filter_map(|race| match race.state {
                RaceState::Staging => race.tone_at,
                RaceState::Running => {
                    let end = race
                        .started_at
                        .and_then(|started| self.runs_out(race, started));
                    let idle = self.idle_seats(race).into_iter().map(|(at, _, _)| at).min();
                    let switch = self.switch_due(race).map(|(at, _)| at);
                    [end, idle, switch].into_iter().flatten().min()
                }
                _ => None,
            })
            .min()
    }

    /// The taken seats of a running race that its format drops when idle, each with the
    /// moment it is dropped: the format's wait after the seat last showed life.
    fn idle_seats(&self, race: &Race) -> Vec<(i64, AdapterId, gridfpv_events::SeatRef)> {
        let Some(wait) = self
            .tree
            .format_for(&race.setup.heat)
            .and_then(|format| format.race.drop_idle_seat_micros)
        else {
            return Vec::new();
        };
        self.check_ins
            .held(&race.setup.race)
            .filter_map(|(adapter, seat, stint)| {
                Some((stint.active_at? + wait, adapter.clone(), seat.clone()))
            })
            .collect()
    }

    /// When a race that started at `started` stops by itself, if it does.
    ///
    /// - A timed race: after its time and its grace window.
    /// - A first-to-N race whose format asks for it: a set wait after every pilot finished.
    /// - A first-to-N or open race with a time limit: at the limit.
    ///
    /// Whichever comes first. With none of these the director stops it.
    fn runs_out(&self, race: &Race, started: i64) -> Option<i64> {
        let rules = &self.tree.format_for(&race.setup.heat)?.race;
        let limit = rules.max_micros.map(|max| started + max);
        match rules.end {
            EndCondition::Timed {
                micros,
                grace_micros,
            } => Some(started + micros + grace_micros),
            EndCondition::FirstToLaps(_) => {
                let all_done = rules.stop_after_all_finish_micros.and_then(|wait| {
                    let finished = self.all_finished_at.get(&race.setup.race)?;
                    Some(finished + wait)
                });
                match (all_done, limit) {
                    (Some(a), Some(b)) => Some(a.min(b)),
                    (a, b) => a.or(b),
                }
            }
            EndCondition::Open => limit,
        }
    }

    fn heat(&self, id: &PhaseId) -> Result<(), Refusal> {
        match self.tree.get(id).map(|def| &def.kind) {
            None => Err(Refusal::UnknownPhase(id.clone())),
            Some(PhaseKind::Group { .. }) => Err(Refusal::NotAHeat(id.clone())),
            Some(PhaseKind::Heat { .. }) => Ok(()),
        }
    }

    /// Whether a race that counts has been saved in `phase` or anywhere beneath it, in a
    /// heat that is ranked. An unranked heat (practice) has no result to protect, so it
    /// can be reshaped however often it was flown.
    fn has_saved_ranked_race(&self, phase: &PhaseId) -> bool {
        self.races.iter().any(|race| {
            let heat = &race.setup.heat;
            race.counts()
                && (heat == phase || self.tree.is_under(heat, phase))
                && self
                    .tree
                    .format_for(heat)
                    .is_some_and(|format| format.ranking.is_some())
        })
    }

    fn unlocked(&self, phase: &PhaseId) -> Result<(), Refusal> {
        if self.tree.get(phase).is_none() {
            return Err(Refusal::UnknownPhase(phase.clone()));
        }
        if self.rulings.is_locked(&self.tree, phase) {
            return Err(Refusal::Locked(phase.clone()));
        }
        Ok(())
    }

    /// A race that exists and is not under a lock.
    fn open_race(&self, race: &RaceId) -> Result<&Race, Refusal> {
        let found = self
            .races
            .get(race)
            .ok_or_else(|| RaceError::UnknownRace(race.clone()))?;
        if self.rulings.race_is_locked(&self.tree, &self.races, race) {
            return Err(Refusal::Locked(found.setup.heat.clone()));
        }
        Ok(found)
    }

    /// Check a command at `now` (server clock, microseconds). Gives the facts to append, in
    /// order, or the reason it is refused.
    pub fn check(&self, command: Command, now: i64) -> Result<Vec<Event>, Refusal> {
        match command {
            Command::StartRace { heat } => self.start(heat, now),
            Command::StopRace { race } => Ok(self.races.check(RaceCommand::Stop { race })?),
            Command::SaveRace {
                race,
                needs_marshal,
                note,
            } => Ok(self.races.check(RaceCommand::Save {
                race,
                needs_marshal,
                note,
            })?),
            Command::DiscardRace { race, reason, note } => {
                self.open_race(&race)?;
                Ok(self
                    .races
                    .check(RaceCommand::Discard { race, reason, note })?)
            }
            Command::FileProtest { race, by, note } => {
                self.open_race(&race)?;
                Ok(vec![Event::ProtestFiled {
                    // The log offset this fact will land on is unique for all time.
                    protest: ProtestId(format!("protest-{}", self.applied)),
                    race,
                    by,
                    note,
                }])
            }
            Command::Record(fact) => {
                self.check_fact(&fact)?;
                Ok(vec![*fact])
            }
            Command::Signup(command) => self.signup(command),
            Command::PutOnTimer { heat } => {
                self.heat(&heat)?;
                if let Some(on) = self.races.undecided()
                    && on.setup.heat != heat
                {
                    return Err(Refusal::RaceStillOn(on.setup.heat.clone()));
                }
                if self.on_timer().as_ref() == Some(&heat) {
                    return Ok(Vec::new());
                }
                let mut facts = vec![Event::HeatOnTimer { heat: heat.clone() }];
                // A sign-up heat on the timer is closed to pilots, so the next may open.
                facts.extend(self.signup_after_on_timer(&heat));
                Ok(facts)
            }
        }
    }

    /// The heat that is **on the timer**: the one being run now. A race that is counting
    /// down, running or stopped decides it. Otherwise it is the heat the director last put
    /// there or last started, as long as it is still a heat of the event. `None` before
    /// the director has put anything on the timer.
    pub fn on_timer(&self) -> Option<PhaseId> {
        if let Some(on) = self.races.undecided() {
            return Some(on.setup.heat.clone());
        }
        self.put_on_timer
            .clone()
            .filter(|heat| self.heat(heat).is_ok())
    }

    fn start(&self, heat: PhaseId, now: i64) -> Result<Vec<Event>, Refusal> {
        self.heat(&heat)?;
        self.unlocked(&heat)?;
        let results = self.results();
        let result = results.get(&heat).cloned().unwrap_or_default();
        if let Some(on) = result.lineup.iter().find_map(|seat| match &seat.who {
            SeatWho::Waiting { phase, .. } => Some(phase.clone()),
            _ => None,
        }) {
            return Err(Refusal::HeatWaiting { heat, on });
        }
        if result.complete {
            return Err(Refusal::HeatComplete(heat));
        }
        let lineup: Vec<LineupEntry> = result
            .lineup
            .iter()
            .filter_map(|seat| {
                let pilot = match &seat.who {
                    SeatWho::Pilot(pilot) => Some(pilot.clone()),
                    SeatWho::Open => None,
                    SeatWho::Nobody | SeatWho::Waiting { .. } => return None,
                };
                Some(LineupEntry {
                    adapter: seat.adapter.clone(),
                    seat: seat.seat.clone(),
                    pilot,
                })
            })
            .collect();
        if lineup.is_empty() {
            return Err(Refusal::NobodyToRace(heat));
        }
        if lineup.iter().any(|entry| entry.adapter.is_event_timing()) {
            return Err(Refusal::NoEventTimer(heat));
        }
        // "‹heat›#N": the Nth race of this heat, discarded ones included.
        let number = self.races.of_heat(&heat).count() + 1;
        let staging = self
            .tree
            .format_for(&heat)
            .map_or(0, |format| format.race.staging_micros);
        let setup = RaceSetup {
            race: RaceId(format!("{}#{number}", heat.0)),
            heat,
            lineup,
            owner: StartOwner::Grid,
            timing: None,
        };
        let starting = setup.heat.clone();
        let mut facts = self.races.check(if staging > 0 {
            RaceCommand::Stage {
                setup,
                tone_at: now + staging,
            }
        } else {
            RaceCommand::Start { setup }
        })?;
        // A sign-up heat that starts is no longer open to pilots, so the next one may open.
        facts.extend(self.signup_after_start(&starting));
        Ok(facts)
    }

    /// Whether a setup fact or ruling may be recorded as it stands.
    fn check_fact(&self, fact: &Event) -> Result<(), Refusal> {
        match fact {
            Event::PhaseDefined { def } => {
                if let Some(parent) = &def.parent {
                    if self.tree.get(parent).is_none() {
                        return Err(Refusal::UnknownPhase(parent.clone()));
                    }
                    if parent == &def.id || self.tree.is_under(parent, &def.id) {
                        return Err(Refusal::ParentLoop);
                    }
                    if self.rulings.is_locked(&self.tree, parent) {
                        return Err(Refusal::Locked(parent.clone()));
                    }
                }
                if let Some(now) = self.tree.get(&def.id) {
                    self.unlocked(&def.id)?;
                    // A phase's name, its layout hint and its false start limit can change
                    // at any time. Its shape (what kind it is, its pilots, its format and
                    // where it sits) decides results, so it is fixed once a ranked race
                    // beneath it has been saved.
                    let reshaped =
                        now.parent != def.parent || now.kind != def.kind || now.format != def.format;
                    if reshaped && self.has_saved_ranked_race(&def.id) {
                        return Err(Refusal::Raced(def.id.clone()));
                    }
                }
                Ok(())
            }
            Event::PhaseRemoved { phase } => {
                self.unlocked(phase)?;
                if self.tree.children(phase).next().is_some() {
                    return Err(Refusal::HasChildren(phase.clone()));
                }
                if self.races.of_heat(phase).next().is_some() {
                    return Err(Refusal::HasRaces(phase.clone()));
                }
                Ok(())
            }
            Event::RosterSet { .. } | Event::RosterRemoved { .. } => Ok(()),
            // Taking a pilot off the list never takes them out of a class or a heat.
            Event::EventPilotsSet { .. } => Ok(()),
            // The Director checks a timing against its timers before it records one.
            Event::TimingSet { .. } => Ok(()),
            Event::LapRulesSet { rules } => {
                let negative = |value: Option<i64>| value.is_some_and(|micros| micros < 0);
                if negative(rules.min_lap_micros)
                    || negative(rules.ignore_before_micros)
                    || negative(rules.pass_window_micros)
                {
                    Err(Refusal::NegativeLapRule)
                } else if rules
                    .pass_window_micros
                    .is_some_and(|micros| micros > gridfpv_events::PASS_WINDOW_MAX_MICROS)
                {
                    Err(Refusal::PassWindowTooLong)
                } else {
                    Ok(())
                }
            }
            Event::QueueSet { heats } => heats.iter().try_for_each(|heat| self.heat(heat)),
            Event::StandingsSet { phases, .. } => phases.iter().try_for_each(|phase| {
                if self.tree.get(phase).is_none() {
                    return Err(Refusal::UnknownPhase(phase.clone()));
                }
                Ok(())
            }),
            Event::PhaseCounts { phase, .. } => {
                if self.tree.get(phase).is_none() {
                    return Err(Refusal::UnknownPhase(phase.clone()));
                }
                Ok(())
            }

            Event::LapRemoved { race, crossing, .. }
            | Event::LapRestored { race, crossing }
            | Event::LapCounted { race, crossing }
            | Event::LapAdjusted { race, crossing, .. }
            | Event::RestartMarked { race, crossing }
            | Event::RestartUnmarked { race, crossing } => {
                self.open_race(race)?;
                if !self.laps.is_crossing_of(race, crossing) {
                    return Err(Refusal::NotACrossing(race.clone()));
                }
                Ok(())
            }
            Event::LapTimerSet { race, timer, .. } => {
                let found = self.open_race(race)?;
                let timed = found.setup.timing.as_ref().is_some_and(|timing| {
                    &timing.primary == timer
                        || timing.alternates.iter().any(|a| &a.adapter == timer)
                });
                if !timed {
                    return Err(Refusal::NotALapTimer(race.clone()));
                }
                let now = self
                    .laps
                    .lap_timer(race)
                    .or(found.setup.timing.as_ref().map(|timing| &timing.primary));
                if now == Some(timer) {
                    return Err(Refusal::LapTimerUnchanged(race.clone()));
                }
                Ok(())
            }
            Event::LapInserted {
                race,
                adapter,
                seat,
                ..
            } => {
                let found = self.open_race(race)?;
                let seated = found
                    .setup
                    .lineup
                    .iter()
                    .any(|entry| &entry.adapter == adapter && &entry.seat == seat);
                if !seated {
                    return Err(Refusal::SeatNotInRace(race.clone()));
                }
                Ok(())
            }

            Event::MarshalFlagSet {
                race,
                needs_marshal,
            } => {
                let found = self.open_race(race)?;
                if found.state != RaceState::Saved {
                    return Err(Refusal::Race(RaceError::WrongState {
                        race: race.clone(),
                        state: found.state,
                        wanted: "flag",
                    }));
                }
                if found.needs_marshal == *needs_marshal {
                    return Err(Refusal::NothingToUndo);
                }
                Ok(())
            }
            Event::SeatTaken {
                race,
                adapter,
                seat,
                pilot,
            } => {
                let found = self.open_race(race)?;
                // A seat is taken in a race that is being flown. Before the start there is
                // nothing to fly, and afterwards the laps are what they are.
                if !matches!(found.state, RaceState::Staging | RaceState::Running) {
                    return Err(Refusal::Race(RaceError::WrongState {
                        race: race.clone(),
                        state: found.state,
                        wanted: "take a seat in",
                    }));
                }
                let entry = found
                    .setup
                    .lineup
                    .iter()
                    .find(|entry| &entry.adapter == adapter && &entry.seat == seat)
                    .ok_or_else(|| Refusal::SeatNotInRace(race.clone()))?;
                // Only an open seat can be taken. A seat with a pilot named on it is theirs.
                if entry.pilot.is_some() {
                    return Err(Refusal::SeatNotOpen(race.clone()));
                }
                let named = found
                    .setup
                    .lineup
                    .iter()
                    .any(|entry| entry.pilot.as_ref() == Some(pilot));
                if named {
                    return Err(Refusal::AlreadyInRace {
                        race: race.clone(),
                        pilot: pilot.clone(),
                    });
                }
                if self.check_ins.holder(race, adapter, seat) == Some(pilot) {
                    return Err(Refusal::AlreadyOnSeat {
                        race: race.clone(),
                        pilot: pilot.clone(),
                    });
                }
                Ok(())
            }
            Event::SeatDropped {
                race,
                adapter,
                seat,
            } => {
                self.open_race(race)?;
                if self.check_ins.holder(race, adapter, seat).is_none() {
                    return Err(Refusal::NothingToUndo);
                }
                Ok(())
            }
            Event::HeatDone { heat } | Event::HeatReopened { heat } => {
                self.heat(heat)?;
                self.unlocked(heat)
            }
            Event::FalseStart { race, pilot } => {
                let found = self.open_race(race)?;
                let flying = found
                    .setup
                    .lineup
                    .iter()
                    .any(|entry| entry.pilot.as_ref() == Some(pilot));
                if !flying {
                    return Err(Refusal::PilotNotInRace {
                        race: race.clone(),
                        pilot: pilot.clone(),
                    });
                }
                Ok(())
            }
            Event::FalseStartCleared { race, pilot } => {
                self.open_race(race)?;
                if !self.rulings.has_false_start(race, pilot) {
                    return Err(Refusal::NothingToUndo);
                }
                Ok(())
            }
            Event::PilotOut { race, pilot } => {
                let found = self.open_race(race)?;
                // A pilot goes out of a race that is being flown or has just been flown.
                // Once it is saved or thrown out, the laps are what they are.
                if !matches!(
                    found.state,
                    RaceState::Staging | RaceState::Running | RaceState::Stopped
                ) {
                    return Err(Refusal::Race(RaceError::WrongState {
                        race: race.clone(),
                        state: found.state,
                        wanted: "mark a pilot out of",
                    }));
                }
                let flying = found
                    .setup
                    .lineup
                    .iter()
                    .any(|entry| entry.pilot.as_ref() == Some(pilot));
                if !flying {
                    return Err(Refusal::PilotNotInRace {
                        race: race.clone(),
                        pilot: pilot.clone(),
                    });
                }
                if self.rulings.is_out(race, pilot) {
                    return Err(Refusal::AlreadyOut {
                        race: race.clone(),
                        pilot: pilot.clone(),
                    });
                }
                Ok(())
            }
            Event::PilotBackIn { race, pilot } => {
                self.open_race(race)?;
                if !self.rulings.is_out(race, pilot) {
                    return Err(Refusal::NothingToUndo);
                }
                Ok(())
            }
            Event::Disqualified { phase, .. } => self.unlocked(phase),
            Event::Reinstated { phase, pilot } => {
                self.unlocked(phase)?;
                if !self.rulings.is_disqualified_from(phase, pilot) {
                    return Err(Refusal::NothingToUndo);
                }
                Ok(())
            }
            Event::PositionSet {
                heat,
                pilot,
                position,
                ..
            } => {
                self.heat(heat)?;
                self.unlocked(heat)?;
                if *position == 0 {
                    return Err(Refusal::BadPosition);
                }
                let results = self.results();
                let in_heat = results
                    .get(heat)
                    .is_some_and(|result| result.field.contains(pilot));
                if !in_heat {
                    return Err(Refusal::PilotNotInPhase {
                        phase: heat.clone(),
                        pilot: pilot.clone(),
                    });
                }
                Ok(())
            }
            Event::PositionCleared { heat, pilot } => {
                self.unlocked(heat)?;
                let set = self.rulings.positions_set(heat);
                if !set.iter().any(|(who, _)| who == pilot) {
                    return Err(Refusal::NothingToUndo);
                }
                Ok(())
            }
            Event::PhaseLocked { phase } => {
                Ok(self.rulings.check_lock(&self.tree, &self.races, phase)?)
            }
            Event::PhaseUnlocked { phase } => {
                if !self.rulings.is_locked_here(phase) {
                    return Err(Refusal::NotLocked(phase.clone()));
                }
                Ok(())
            }
            Event::ProtestResolved { protest, .. } => {
                let open = self
                    .rulings
                    .protest(protest)
                    .is_some_and(|found| found.outcome.is_none());
                if !open {
                    return Err(Refusal::NoOpenProtest(protest.clone()));
                }
                Ok(())
            }

            // A protest gets its id from the Director: use `Command::FileProtest`.
            Event::ProtestFiled { .. }
            // Observations and race facts are logged by a timer or by the Director itself.
            | Event::AdapterConnected { .. }
            | Event::AdapterDisconnected { .. }
            | Event::SessionStarted { .. }
            | Event::SessionEnded { .. }
            | Event::SeatSeen { .. }
            | Event::Pass(_)
            | Event::VideoRecorded { .. }
            | Event::VideoRendered { .. }
            | Event::VideoRemoved { .. }
            | Event::ClockOffset { .. }
            | Event::SignalChunk(_)
            | Event::SignalThresholds(_)
            | Event::SignalHistory(_)
            | Event::RaceStarting { .. }
            | Event::RaceStarted { .. }
            | Event::RaceStopped { .. }
            | Event::RaceSaved { .. }
            | Event::RaceDiscarded { .. }
            // Sign-up facts come from sign-up commands, which check the rules first.
            | Event::SignupSet { .. }
            | Event::SignupRunsSet { .. }
            | Event::SignupCharged { .. }
            | Event::SignupHeatClosed { .. }
            // Putting a heat on the timer is a command of its own, which checks the race.
            | Event::HeatOnTimer { .. } => Err(Refusal::NotACommand),
        }
    }
}

impl Inputs for EventState {
    fn roster(&self, class: &ClassId) -> Vec<PilotId> {
        self.rosters.get(class).cloned().unwrap_or_default()
    }

    fn saved_races(&self, heat: &PhaseId) -> Vec<Vec<RaceEntry>> {
        self.races
            .of_heat(heat)
            .filter(|race| race.counts())
            .map(|race| {
                race.setup
                    .lineup
                    .iter()
                    .filter_map(|entry| {
                        let pilot = entry.pilot.clone()?;
                        let laps = self.laps.seat(
                            &race.setup.race,
                            &entry.adapter,
                            &entry.seat,
                            self.filters_for(race, &entry.adapter),
                        );
                        Some(RaceEntry { pilot, laps })
                    })
                    // Then each pilot who took an open seat, with the laps of their stints.
                    .chain(
                        self.check_ins
                            .pilots(&race.setup.race)
                            .into_iter()
                            .map(|pilot| {
                                let stints = self.check_ins.stints_of(&race.setup.race, &pilot);
                                let seats: Vec<_> = stints
                                    .iter()
                                    .map(|(adapter, seat, _)| {
                                        self.laps.seat(
                                            &race.setup.race,
                                            adapter,
                                            seat,
                                            self.filters_for(race, adapter),
                                        )
                                    })
                                    .collect();
                                let laps = crate::checkin::laps_across(
                                    stints.iter().map(|(_, _, stint)| *stint).zip(&seats),
                                );
                                RaceEntry { pilot, laps }
                            }),
                    )
                    .collect()
            })
            .collect()
    }

    fn checked_in(&self, heat: &PhaseId) -> Vec<PilotId> {
        let mut pilots = Vec::new();
        for race in self.races.of_heat(heat).filter(|race| race.counts()) {
            for pilot in self.check_ins.pilots(&race.setup.race) {
                if !pilots.contains(&pilot) {
                    pilots.push(pilot);
                }
            }
        }
        pilots
    }

    fn director_done(&self, heat: &PhaseId) -> bool {
        self.rulings.director_done(heat)
    }

    fn event_seat(
        &self,
        seat: &gridfpv_events::SeatRef,
    ) -> Option<(AdapterId, gridfpv_events::SeatRef)> {
        self.timing.as_ref()?.primary_seat(seat)
    }

    fn last_seat(&self, pilot: &PilotId) -> Option<(AdapterId, gridfpv_events::SeatRef)> {
        // The latest race the pilot was in, whatever became of it: the seat was theirs.
        self.races
            .iter()
            .filter_map(|race| {
                race.setup
                    .lineup
                    .iter()
                    .find(|entry| entry.pilot.as_ref() == Some(pilot))
                    .map(|entry| (entry.adapter.clone(), entry.seat.clone()))
            })
            .last()
    }

    fn disqualified(&self, phase: &PhaseId) -> Vec<PilotId> {
        self.rulings.disqualified_from(phase)
    }

    fn places_kept_empty(&self, phase: &PhaseId) -> Vec<PilotId> {
        self.rulings.places_kept_empty(phase)
    }

    fn positions_set(&self, heat: &PhaseId) -> Vec<(PilotId, u32)> {
        self.rulings.positions_set(heat)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::presets::{Bracket, Elimination, bracket};
    use gridfpv_events::{
        AdapterId, CompletionRule, FieldSlice, FirstLap, GateIndex, HeatSeat, LogRef, Measure,
        Pass, PhaseDef, RaceRules, RankingRule, SeatRef, SeatSource, SourceTime,
    };

    const S: i64 = 1_000_000;

    fn pid(id: &str) -> PhaseId {
        PhaseId(id.into())
    }
    fn pilot(name: &str) -> PilotId {
        PilotId(name.into())
    }
    fn rid(id: &str) -> RaceId {
        RaceId(id.into())
    }
    fn oft() -> AdapterId {
        AdapterId("oft".into())
    }

    fn format(end: EndCondition, staging_micros: i64) -> Format {
        Format {
            name: "test".into(),
            race: RaceRules {
                lap_reset_micros: None,
                end,
                staging_micros,
                min_lap_micros: None,
                first_lap: FirstLap::default(),
                stop_after_all_finish_micros: None,
                max_micros: None,
                drop_idle_seat_micros: None,
            },
            completion: CompletionRule::SavedRaces(1),
            ranking: Some(RankingRule {
                sort: vec![Measure::LastFinish],
            }),
            points: Vec::new(),
        }
    }

    /// A Director in miniature: a log, the state folded from it, and a clock.
    #[derive(Default)]
    struct Director {
        log: Vec<(Option<i64>, Event)>,
        state: EventState,
        now: i64,
    }

    impl Director {
        fn append(&mut self, at: i64, event: Event) {
            self.state.apply(self.log.len() as u64, Some(at), &event);
            self.log.push((Some(at), event));
        }
        /// What the real Director does before anything else: log what time made true.
        fn catch_up(&mut self) {
            for (at, fact) in self.state.due(self.now) {
                self.append(at, fact);
            }
        }
        fn send(&mut self, command: Command) -> Result<(), Refusal> {
            self.catch_up();
            for fact in self.state.check(command, self.now)? {
                self.append(self.now, fact);
            }
            Ok(())
        }
        fn record(&mut self, fact: Event) -> Result<(), Refusal> {
            self.send(Command::Record(Box::new(fact)))
        }
        /// A crossing on a seat, stamped with the running race as the Director stamps it.
        fn cross(&mut self, seat: &str, at: i64) -> LogRef {
            self.catch_up();
            let race = self.state.races.running().map(|r| r.setup.race.clone());
            let offset = self.log.len() as u64;
            self.append(
                self.now,
                Event::Pass(Pass {
                    adapter: oft(),
                    seat: SeatRef(seat.into()),
                    at: SourceTime::from_micros(at),
                    sequence: None,
                    gate: GateIndex::LAP,
                    signal: None,
                    race,
                }),
            );
            LogRef(offset)
        }
        /// The state folded again from the whole log, to prove catching up loses nothing.
        fn replayed(&self) -> EventState {
            let mut state = EventState::new();
            for (offset, (at, event)) in self.log.iter().enumerate() {
                state.apply(offset as u64, *at, event);
            }
            state
        }
    }

    /// An eight-pilot double elimination bracket, first to one lap, no countdown.
    fn bracket_event() -> Director {
        let pilots: Vec<PilotId> = (1..=8).map(|i| pilot(&format!("p{i}"))).collect();
        let mut director = Director::default();
        for def in bracket(Bracket {
            id: pid("bracket"),
            label: "Bracket".into(),
            parent: None,
            field: vec![FieldSlice::Imported(pilots.clone())],
            entrants: pilots.into_iter().map(SeatSource::Pilot).collect(),
            seats: (0..4)
                .map(|i| (oft(), SeatRef(format!("seat-{i}"))))
                .collect(),
            advance: 2,
            elimination: Elimination::Double,
            format: format(EndCondition::FirstToLaps(1), 0),
            final_format: None,
        })
        .unwrap()
        {
            director.record(Event::PhaseDefined { def }).unwrap();
        }
        director
    }

    /// Fly one race of a heat: the seats finish in seat order.
    fn fly(director: &mut Director, heat: &str) -> RaceId {
        director
            .send(Command::StartRace { heat: pid(heat) })
            .unwrap();
        let race = director.state.races.running().unwrap().setup.clone();
        for (i, entry) in race.lineup.iter().enumerate() {
            director.cross(&entry.seat.0, i as i64 * 1000);
        }
        for (i, entry) in race.lineup.iter().enumerate() {
            director.cross(&entry.seat.0, 10 * S + i as i64 * 1000);
        }
        director
            .send(Command::StopRace {
                race: race.race.clone(),
            })
            .unwrap();
        director
            .send(Command::SaveRace {
                race: race.race.clone(),
                needs_marshal: false,
                note: None,
            })
            .unwrap();
        race.race
    }

    #[test]
    fn a_whole_bracket_runs_through_commands_and_replays_to_the_same_state() {
        let mut director = bracket_event();
        // The final cannot start before the heats that feed it.
        assert!(matches!(
            director.send(Command::StartRace {
                heat: pid("bracket/final/heat-1")
            }),
            Err(Refusal::HeatWaiting { .. })
        ));
        let first = fly(&mut director, "bracket/winners-1/heat-1");
        assert_eq!(first, rid("bracket/winners-1/heat-1#1"));
        // A finished heat is not raced again by accident.
        assert_eq!(
            director.send(Command::StartRace {
                heat: pid("bracket/winners-1/heat-1")
            }),
            Err(Refusal::HeatComplete(pid("bracket/winners-1/heat-1")))
        );
        for heat in [
            "bracket/winners-1/heat-2",
            "bracket/losers-1/heat-1",
            "bracket/winners-final/heat-1",
            "bracket/losers-final/heat-1",
            "bracket/final/heat-1",
        ] {
            fly(&mut director, heat);
        }
        let results = director.state.results();
        let bracket = &results[&pid("bracket")];
        assert!(bracket.complete);
        assert_eq!(bracket.ranking.len(), 8);
        // Seat order wins every heat, and seeds are dealt in seat order, so p1 wins.
        assert_eq!(bracket.ranking[0].pilot, pilot("p1"));
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_discarded_race_is_followed_by_the_next_race_of_the_same_heat() {
        let mut director = bracket_event();
        let heat = "bracket/winners-1/heat-1";
        director
            .send(Command::StartRace { heat: pid(heat) })
            .unwrap();
        // Nothing else can start while a race is undecided.
        assert!(matches!(
            director.send(Command::StartRace {
                heat: pid("bracket/winners-1/heat-2")
            }),
            Err(Refusal::Race(RaceError::AnotherRaceUndecided { .. }))
        ));
        director
            .send(Command::DiscardRace {
                race: rid(&format!("{heat}#1")),
                reason: Some(gridfpv_events::DiscardReason::FalseStart),
                note: None,
            })
            .unwrap();
        director
            .record(Event::FalseStart {
                race: rid(&format!("{heat}#1")),
                pilot: pilot("p1"),
            })
            .unwrap();
        assert_eq!(fly(&mut director, heat), rid(&format!("{heat}#2")));
    }

    #[test]
    fn a_countdown_becomes_a_start_at_the_tone_however_late_anyone_looks() {
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Heat".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![HeatSeat {
                            adapter: oft(),
                            seat: SeatRef("seat-0".into()),
                            source: SeatSource::Pilot(pilot("ana")),
                        }],
                    },
                    format: Some(format(
                        EndCondition::Timed {
                            micros: 60 * S,
                            grace_micros: 5 * S,
                        },
                        3 * S,
                    )),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director.now = 100 * S;
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        let race = rid("heat#1");
        assert_eq!(
            director.state.races.get(&race).unwrap().state,
            RaceState::Staging
        );
        assert_eq!(director.state.next_due(), Some(103 * S));
        // A crossing during the countdown belongs to no race.
        director.now = 101 * S;
        director.cross("seat-0", 0);

        // Nobody looks until a second after the tone. The start is still logged at the tone.
        director.now = 104 * S;
        director.catch_up();
        let running = director.state.races.get(&race).unwrap();
        assert_eq!(running.state, RaceState::Running);
        assert_eq!(running.started_at, Some(103 * S));
        assert_eq!(director.state.next_due(), Some(168 * S));
        director.cross("seat-0", 5 * S);
        director.cross("seat-0", 15 * S);

        // The race runs out by itself: 60 seconds and 5 of grace after the tone.
        director.now = 500 * S;
        director.catch_up();
        let stopped = director.state.races.get(&race).unwrap();
        assert_eq!(stopped.state, RaceState::Stopped);
        assert_eq!(stopped.stopped_at, Some(168 * S));
        assert_eq!(director.state.next_due(), None);
        // It still waits for the director to save it.
        assert!(!director.state.results()[&pid("heat")].complete);
        director
            .send(Command::SaveRace {
                race: race.clone(),
                needs_marshal: false,
                note: None,
            })
            .unwrap();
        let results = director.state.results();
        assert!(results[&pid("heat")].complete);
        // The countdown crossing was not part of the race: one lap, not two.
        assert_eq!(results[&pid("heat")].ranking[0].result.laps, 1);
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_race_that_ran_out_before_anyone_looked_is_started_and_stopped_in_order() {
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Heat".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![HeatSeat {
                            adapter: oft(),
                            seat: SeatRef("seat-0".into()),
                            source: SeatSource::Open,
                        }],
                    },
                    format: Some(format(
                        EndCondition::Timed {
                            micros: 10 * S,
                            grace_micros: 0,
                        },
                        S,
                    )),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director.now = 1000 * S;
        director.catch_up();
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        assert_eq!(race.state, RaceState::Stopped);
        assert_eq!(race.started_at, Some(S));
        assert_eq!(race.stopped_at, Some(11 * S));
    }

    #[test]
    fn rulings_are_recorded_as_facts_and_checked_first() {
        let mut director = bracket_event();
        let heat = "bracket/winners-1/heat-1";
        let race = fly(&mut director, heat);

        // A lap ruling must target a crossing of that race.
        assert_eq!(
            director.record(Event::LapRemoved {
                race: race.clone(),
                crossing: LogRef(0),
                reason: None,
                note: None,
            }),
            Err(Refusal::NotACrossing(race.clone()))
        );
        // A position can only be set for a pilot in the heat.
        assert!(matches!(
            director.record(Event::PositionSet {
                heat: pid(heat),
                pilot: pilot("p2"),
                position: 1,
                note: None,
            }),
            Err(Refusal::PilotNotInPhase { .. })
        ));
        director
            .record(Event::PositionSet {
                heat: pid(heat),
                pilot: pilot("p8"),
                position: 1,
                note: None,
            })
            .unwrap();
        assert_eq!(
            director.state.results()[&pid(heat)].ranking[0].pilot,
            pilot("p8")
        );

        // Only a timer or the Director logs a pass or a race fact.
        assert_eq!(
            director.record(Event::RaceStopped { race: race.clone() }),
            Err(Refusal::NotACommand)
        );
        // Undoing something that was never done is refused.
        assert_eq!(
            director.record(Event::Reinstated {
                phase: pid("bracket"),
                pilot: pilot("p1"),
            }),
            Err(Refusal::NothingToUndo)
        );
    }

    #[test]
    fn a_protest_blocks_the_lock_and_a_lock_blocks_rulings() {
        let mut director = bracket_event();
        let heat = "bracket/winners-1/heat-1";
        let race = fly(&mut director, heat);
        director
            .send(Command::FileProtest {
                race: race.clone(),
                by: Some(pilot("p4")),
                note: None,
            })
            .unwrap();
        let (protest, _) = director.state.rulings.open_protests().next().unwrap();
        let protest = protest.clone();
        assert!(matches!(
            director.record(Event::PhaseLocked { phase: pid(heat) }),
            Err(Refusal::Lock(_))
        ));
        director
            .record(Event::ProtestResolved {
                protest: protest.clone(),
                outcome: gridfpv_events::ProtestOutcome::Denied,
                note: None,
            })
            .unwrap();
        // Resolved once.
        assert_eq!(
            director.record(Event::ProtestResolved {
                protest: protest.clone(),
                outcome: gridfpv_events::ProtestOutcome::Upheld,
                note: None,
            }),
            Err(Refusal::NoOpenProtest(protest))
        );
        director
            .record(Event::PhaseLocked { phase: pid(heat) })
            .unwrap();
        // Locked: the race cannot be discarded or protested, the heat cannot be ruled on.
        assert_eq!(
            director.send(Command::DiscardRace {
                race: race.clone(),
                reason: None,
                note: None,
            }),
            Err(Refusal::Locked(pid(heat)))
        );
        assert_eq!(
            director.record(Event::HeatReopened { heat: pid(heat) }),
            Err(Refusal::Locked(pid(heat)))
        );
        // Unlocking is a ruling, and opens it again.
        assert_eq!(
            director.record(Event::PhaseUnlocked {
                phase: pid("bracket")
            }),
            Err(Refusal::NotLocked(pid("bracket")))
        );
        director
            .record(Event::PhaseUnlocked { phase: pid(heat) })
            .unwrap();
        director
            .send(Command::DiscardRace {
                race,
                reason: None,
                note: None,
            })
            .unwrap();
    }

    #[test]
    fn the_tree_is_guarded_against_orphans_loops_and_losing_raced_heats() {
        let mut director = bracket_event();
        let orphan = PhaseDef {
            id: pid("orphan"),
            label: "Orphan".into(),
            parent: Some(pid("nowhere")),
            kind: PhaseKind::Group {
                field: Vec::new(),
                combine: gridfpv_events::CombineRule::Stack,
            },
            format: None,
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        assert_eq!(
            director.record(Event::PhaseDefined {
                def: orphan.clone()
            }),
            Err(Refusal::UnknownPhase(pid("nowhere")))
        );
        // Moving the bracket beneath one of its own rounds would make a loop.
        let mut looped = director.state.tree.get(&pid("bracket")).unwrap().clone();
        looped.parent = Some(pid("bracket/winners-1"));
        assert_eq!(
            director.record(Event::PhaseDefined { def: looped }),
            Err(Refusal::ParentLoop)
        );
        assert_eq!(
            director.record(Event::PhaseRemoved {
                phase: pid("bracket")
            }),
            Err(Refusal::HasChildren(pid("bracket")))
        );
        fly(&mut director, "bracket/winners-1/heat-1");
        assert_eq!(
            director.record(Event::PhaseRemoved {
                phase: pid("bracket/winners-1/heat-1")
            }),
            Err(Refusal::HasRaces(pid("bracket/winners-1/heat-1")))
        );
        director
            .record(Event::PhaseRemoved {
                phase: pid("bracket/final/heat-1"),
            })
            .unwrap();
    }

    #[test]
    fn a_class_roster_feeds_a_field() {
        let mut director = Director::default();
        let open = ClassId("open".into());
        director
            .record(Event::RosterSet {
                class: open.clone(),
                pilots: vec![pilot("ana"), pilot("ben")],
            })
            .unwrap();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("qualifying"),
                    label: "Qualifying".into(),
                    parent: None,
                    kind: PhaseKind::Group {
                        field: vec![FieldSlice::Class(open.clone())],
                        combine: gridfpv_events::CombineRule::Stack,
                    },
                    format: None,
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        assert_eq!(
            director.state.results()[&pid("qualifying")].field,
            vec![pilot("ana"), pilot("ben")]
        );
        director
            .record(Event::RosterRemoved { class: open })
            .unwrap();
        assert!(
            director.state.results()[&pid("qualifying")]
                .field
                .is_empty()
        );
    }

    fn solo_heat(first_lap: FirstLap) -> Director {
        let mut format = format(EndCondition::Open, 3 * S);
        format.race.first_lap = first_lap;
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Heat".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![HeatSeat {
                            adapter: oft(),
                            seat: SeatRef("seat-0".into()),
                            source: SeatSource::Pilot(pilot("ana")),
                        }],
                    },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
    }

    /// A heat timed by the event's timing: its one seat is seat 0 of whatever timer the
    /// event's primary is.
    fn event_timed_heat() -> Director {
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Heat".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![HeatSeat {
                            adapter: AdapterId::event_timing(),
                            seat: SeatRef("0".into()),
                            source: SeatSource::Pilot(pilot("ana")),
                        }],
                    },
                    format: Some(format(EndCondition::Open, 0)),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
    }

    fn timing_on(primary: &str) -> Event {
        Event::TimingSet {
            timing: gridfpv_events::EventTiming {
                primary: Some(AdapterId(primary.into())),
                ..Default::default()
            },
        }
    }

    #[test]
    fn a_heat_timed_by_the_event_cannot_start_until_the_event_has_a_primary() {
        let mut director = event_timed_heat();
        assert!(matches!(
            director.send(Command::StartRace { heat: pid("heat") }),
            Err(Refusal::NoEventTimer(heat)) if heat == pid("heat")
        ));
        // Until then its seat is on no timer: it carries the stand-in.
        assert!(
            director.state.results()[&pid("heat")].lineup[0]
                .adapter
                .is_event_timing()
        );
        director.record(timing_on("gate")).unwrap();
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        assert_eq!(race.setup.lineup[0].adapter, AdapterId("gate".into()));
        assert_eq!(race.setup.lineup[0].seat, SeatRef("0".into()));
    }

    #[test]
    fn a_heat_made_before_the_events_timing_changed_is_flown_on_the_new_primary() {
        let mut director = event_timed_heat();
        director.record(timing_on("gate")).unwrap();
        let on = |director: &Director| {
            director.state.results()[&pid("heat")].lineup[0]
                .adapter
                .clone()
        };
        assert_eq!(on(&director), AdapterId("gate".into()));
        // One race is flown on the first primary, then thrown away to fly again.
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director
            .send(Command::StopRace {
                race: rid("heat#1"),
            })
            .unwrap();
        director
            .send(Command::DiscardRace {
                race: rid("heat#1"),
                reason: None,
                note: None,
            })
            .unwrap();
        // The primary breaks down and the event's timing is moved to the backup.
        director.record(timing_on("backup")).unwrap();
        assert_eq!(on(&director), AdapterId("backup".into()));
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        let races = &director.state.races;
        // The race already flown keeps the timer it was flown on.
        assert_eq!(
            races.get(&rid("heat#1")).unwrap().setup.lineup[0].adapter,
            AdapterId("gate".into())
        );
        assert_eq!(
            races.get(&rid("heat#2")).unwrap().setup.lineup[0].adapter,
            AdapterId("backup".into())
        );
    }

    #[test]
    fn a_primary_that_names_its_seats_gives_an_event_timed_heat_its_own_seat_handle() {
        let mut director = event_timed_heat();
        director
            .record(Event::TimingSet {
                timing: gridfpv_events::EventTiming {
                    primary: Some(AdapterId("sim".into())),
                    seats: vec![SeatRef("red".into()), SeatRef("blue".into())],
                    ..Default::default()
                },
            })
            .unwrap();
        let seat = &director.state.results()[&pid("heat")].lineup[0];
        assert_eq!(seat.adapter, AdapterId("sim".into()));
        assert_eq!(seat.seat, SeatRef("red".into()));
    }

    #[test]
    fn a_measured_timer_clock_lets_lap_one_be_timed_from_the_tone() {
        let mut director = solo_heat(FirstLap::FromTone);
        // The timer booted 100 seconds after the Director's clock started.
        director.append(
            0,
            Event::ClockOffset {
                adapter: oft(),
                offset_micros: -100 * S,
                error_micros: 200,
            },
        );
        director.now = 100 * S;
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director.now = 110 * S;
        // The tone was at 103 s on the Director's clock: 3 s on the timer's.
        director.cross("seat-0", 5 * S);
        director.cross("seat-0", 15 * S);
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        let laps = director.state.laps.seat(
            &rid("heat#1"),
            &oft(),
            &SeatRef("seat-0".into()),
            director.state.filters_for(race, &oft()),
        );
        let times: Vec<i64> = laps.laps().map(|lap| lap.micros()).collect();
        assert_eq!(times, vec![2 * S, 10 * S]);

        // A later, slightly different measurement does not move laps already timed.
        director.append(
            director.now,
            Event::ClockOffset {
                adapter: oft(),
                offset_micros: -100 * S + 900,
                error_micros: 100,
            },
        );
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        assert_eq!(
            director.state.filters_for(race, &oft()).start_at,
            Some(SourceTime::from_micros(3 * S))
        );
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_timer_that_was_never_measured_falls_back_to_the_hole_shot() {
        let mut director = solo_heat(FirstLap::FromTone);
        director.now = 100 * S;
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director.now = 110 * S;
        director.cross("seat-0", 5 * S);
        director.cross("seat-0", 15 * S);
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        let filters = director.state.filters_for(race, &oft());
        assert_eq!(filters.start_at, None);
        let laps =
            director
                .state
                .laps
                .seat(&rid("heat#1"), &oft(), &SeatRef("seat-0".into()), filters);
        assert_eq!(laps.lap_count(), 1);
        assert!(laps.hole_shot.is_some());
    }

    #[test]
    fn the_events_lap_rules_hold_for_every_race_and_a_formats_own_minimum_lap_wins() {
        use gridfpv_events::LapRules;
        let mut director = solo_heat(FirstLap::HoleShot);
        director.append(
            0,
            Event::ClockOffset {
                adapter: oft(),
                offset_micros: 0,
                error_micros: 200,
            },
        );
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        // Staging is 3 s, so the tone is at 3 s on the timer's clock too.
        director.now = 60 * S;
        // A take-off under the gate, the hole shot, a bounce, then two laps.
        for at in [4, 10, 11, 20, 30] {
            director.cross("seat-0", at * S);
        }
        let times = |director: &Director| -> Vec<i64> {
            let race = director.state.races.get(&rid("heat#1")).unwrap();
            director
                .state
                .laps
                .seat(
                    &rid("heat#1"),
                    &oft(),
                    &SeatRef("seat-0".into()),
                    director.state.filters_for(race, &oft()),
                )
                .laps()
                .map(|lap| lap.micros())
                .collect()
        };
        // No rules: every crossing after the tone counts.
        assert_eq!(times(&director), vec![6 * S, S, 9 * S, 10 * S]);
        // The rules are set after the laps were flown, and still apply to them.
        director
            .record(Event::LapRulesSet {
                rules: LapRules {
                    min_lap_micros: Some(5 * S),
                    ignore_before_micros: Some(2 * S),
                    pass_window_micros: Some(S),
                },
            })
            .unwrap();
        assert_eq!(times(&director), vec![10 * S, 10 * S]);
        assert_eq!(director.replayed(), director.state);
        // A negative time is refused.
        assert_eq!(
            director.record(Event::LapRulesSet {
                rules: LapRules {
                    min_lap_micros: Some(-1),
                    ignore_before_micros: None,
                    pass_window_micros: None,
                },
            }),
            Err(Refusal::NegativeLapRule)
        );
        // So is a negative pass window, and one longer than a timer can be given.
        let window = |micros: i64| Event::LapRulesSet {
            rules: LapRules {
                min_lap_micros: Some(5 * S),
                ignore_before_micros: Some(2 * S),
                pass_window_micros: Some(micros),
            },
        };
        assert_eq!(director.record(window(-1)), Err(Refusal::NegativeLapRule));
        assert_eq!(
            director.record(window(10 * S + 1)),
            Err(Refusal::PassWindowTooLong)
        );
        // The pass window is the timer's to apply: it changes no lap Grid has.
        let before = times(&director);
        director.record(window(10 * S)).unwrap();
        assert_eq!(director.state.lap_rules.pass_window_micros, Some(10 * S));
        assert_eq!(times(&director), before);

        // A format that carries its own minimum lap keeps it.
        let mut own = format(EndCondition::Open, 0);
        own.race.min_lap_micros = Some(20 * S);
        let race = director.state.races.get(&rid("heat#1")).unwrap().clone();
        let mut state = director.state.clone();
        let mut def = state.tree.get(&pid("heat")).unwrap().clone();
        def.format = Some(own);
        state.tree.apply(&Event::PhaseDefined { def });
        assert_eq!(
            state.filters_for(&race, &oft()).min_lap_micros,
            Some(20 * S)
        );
    }

    /// Two pilots, first to one lap, stopping `wait` after both finish (or never).
    fn two_pilot_heat(wait: Option<i64>) -> Director {
        let mut format = format(EndCondition::FirstToLaps(1), 0);
        format.race.stop_after_all_finish_micros = wait;
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Heat".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: ["ana", "ben"]
                            .iter()
                            .enumerate()
                            .map(|(i, name)| HeatSeat {
                                adapter: oft(),
                                seat: SeatRef(format!("seat-{i}")),
                                source: SeatSource::Pilot(pilot(name)),
                            })
                            .collect(),
                    },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director
    }

    /// A group "quali" holding one heat of ana and ben, first to one lap, under `format`.
    fn phase_with_a_heat(format: Format) -> Director {
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("quali"),
                    label: "Qualifying".into(),
                    parent: None,
                    kind: PhaseKind::Group {
                        field: vec![],
                        combine: gridfpv_events::CombineRule::Stack,
                    },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("quali/heat-1"),
                    label: "Heat 1".into(),
                    parent: Some(pid("quali")),
                    kind: PhaseKind::Heat {
                        lineup: ["ana", "ben"]
                            .iter()
                            .enumerate()
                            .map(|(i, name)| HeatSeat {
                                adapter: oft(),
                                seat: SeatRef(format!("seat-{i}")),
                                source: SeatSource::Pilot(pilot(name)),
                            })
                            .collect(),
                    },
                    format: None,
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
    }

    fn def_of(director: &Director, id: &str) -> PhaseDef {
        director.state.tree.get(&pid(id)).unwrap().clone()
    }

    #[test]
    fn a_phase_is_edited_freely_until_a_ranked_race_beneath_it_is_saved() {
        let mut director = phase_with_a_heat(format(EndCondition::FirstToLaps(1), 0));
        // Before anything is flown: the name, the format, the pilots, all of it.
        let mut quali = def_of(&director, "quali");
        quali.label = "Qualifying rounds".into();
        quali.format = Some(format(EndCondition::FirstToLaps(3), 0));
        director
            .record(Event::PhaseDefined { def: quali.clone() })
            .unwrap();
        let mut heat = def_of(&director, "quali/heat-1");
        if let PhaseKind::Heat { lineup } = &mut heat.kind {
            lineup.pop();
        }
        director
            .record(Event::PhaseDefined { def: heat.clone() })
            .unwrap();
        // A race that is flown and discarded protects nothing.
        director
            .send(Command::StartRace {
                heat: pid("quali/heat-1"),
            })
            .unwrap();
        let race = director.state.races.running().unwrap().setup.race.clone();
        director
            .send(Command::StopRace { race: race.clone() })
            .unwrap();
        director
            .send(Command::DiscardRace {
                race,
                reason: None,
                note: None,
            })
            .unwrap();
        quali.format = Some(format(EndCondition::FirstToLaps(1), 0));
        director.record(Event::PhaseDefined { def: quali }).unwrap();
    }

    #[test]
    fn once_a_ranked_race_is_saved_only_the_name_of_the_phases_above_it_can_change() {
        let mut director = phase_with_a_heat(format(EndCondition::FirstToLaps(1), 0));
        fly(&mut director, "quali/heat-1");
        let quali = def_of(&director, "quali");
        let heat = def_of(&director, "quali/heat-1");

        // The name, the layout hint and the false start limit: still free, on both.
        for mut def in [quali.clone(), heat.clone()] {
            def.label = format!("{} (renamed)", def.label);
            def.display_hint = Some("anything".into());
            def.false_start_limit = Some(2);
            director.record(Event::PhaseDefined { def }).unwrap();
        }
        let quali = def_of(&director, "quali");
        let heat = def_of(&director, "quali/heat-1");
        assert_eq!(quali.label, "Qualifying (renamed)");

        // The format, on the phase the heat takes it from.
        let mut reformatted = quali.clone();
        reformatted.format = Some(format(EndCondition::FirstToLaps(5), 0));
        assert_eq!(
            director.record(Event::PhaseDefined { def: reformatted }),
            Err(Refusal::Raced(pid("quali")))
        );
        // A format of its own on the heat.
        let mut own = heat.clone();
        own.format = Some(format(EndCondition::FirstToLaps(5), 0));
        assert_eq!(
            director.record(Event::PhaseDefined { def: own }),
            Err(Refusal::Raced(pid("quali/heat-1")))
        );
        // The pilots.
        let mut fewer = heat.clone();
        if let PhaseKind::Heat { lineup } = &mut fewer.kind {
            lineup.pop();
        }
        assert_eq!(
            director.record(Event::PhaseDefined { def: fewer }),
            Err(Refusal::Raced(pid("quali/heat-1")))
        );
        // How the phase combines its heats.
        let mut combined = quali.clone();
        combined.kind = PhaseKind::Group {
            field: vec![FieldSlice::Pilot(pilot("ana"))],
            combine: gridfpv_events::CombineRule::Stack,
        };
        assert_eq!(
            director.record(Event::PhaseDefined { def: combined }),
            Err(Refusal::Raced(pid("quali")))
        );
        // Where it sits.
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("other"),
                    label: "Other".into(),
                    parent: None,
                    kind: PhaseKind::Group {
                        field: vec![],
                        combine: gridfpv_events::CombineRule::Stack,
                    },
                    format: None,
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        let mut moved = heat.clone();
        moved.parent = Some(pid("other"));
        assert_eq!(
            director.record(Event::PhaseDefined { def: moved }),
            Err(Refusal::Raced(pid("quali/heat-1")))
        );
        // Nothing was changed by any refused edit, and the phase beside it is still free.
        assert_eq!(def_of(&director, "quali"), quali);
        assert_eq!(def_of(&director, "quali/heat-1"), heat);
        let mut other = def_of(&director, "other");
        other.format = Some(format(EndCondition::FirstToLaps(2), 0));
        director.record(Event::PhaseDefined { def: other }).unwrap();
        // The same definition sent again is no change, and is taken.
        director.record(Event::PhaseDefined { def: quali }).unwrap();
    }

    #[test]
    fn an_unranked_heat_can_be_reshaped_however_often_it_was_flown() {
        // Practice has no result to protect: pilots come and go between races.
        let mut practice = format(EndCondition::FirstToLaps(1), 0);
        practice.ranking = None;
        let mut director = phase_with_a_heat(practice);
        fly(&mut director, "quali/heat-1");
        let mut heat = def_of(&director, "quali/heat-1");
        if let PhaseKind::Heat { lineup } = &mut heat.kind {
            lineup.pop();
        }
        director.record(Event::PhaseDefined { def: heat }).unwrap();
        let mut quali = def_of(&director, "quali");
        quali.label = "Open practice".into();
        director.record(Event::PhaseDefined { def: quali }).unwrap();
    }

    fn state_of(director: &Director) -> RaceState {
        director.state.races.get(&rid("heat#1")).unwrap().state
    }

    #[test]
    fn a_first_to_n_race_can_stop_itself_a_set_wait_after_everyone_finishes() {
        let mut director = two_pilot_heat(Some(60 * S));
        for (now, seat, at) in [
            (S, "seat-0", 0),
            (S, "seat-1", 0),
            (11 * S, "seat-0", 10 * S),
        ] {
            director.now = now;
            director.cross(seat, at);
        }
        // Ana has finished; Ben has not. Nothing is due.
        assert_eq!(director.state.next_due(), None);
        director.now = 14 * S;
        director.cross("seat-1", 13 * S);
        // Both have finished, 14 s in. The race stops 60 s later.
        assert_eq!(director.state.next_due(), Some(74 * S));
        director.now = 73 * S;
        director.catch_up();
        assert_eq!(state_of(&director), RaceState::Running);
        director.now = 200 * S;
        director.catch_up();
        assert_eq!(state_of(&director), RaceState::Stopped);
        assert_eq!(
            director.state.races.get(&rid("heat#1")).unwrap().stopped_at,
            Some(74 * S)
        );
        assert_eq!(director.replayed(), director.state);
    }

    fn out(director: &mut Director, name: &str) -> Result<(), Refusal> {
        director
            .record(Event::PilotOut {
                race: rid("heat#1"),
                pilot: pilot(name),
            })
            .map(|_| ())
    }

    fn back_in(director: &mut Director, name: &str) -> Result<(), Refusal> {
        director
            .record(Event::PilotBackIn {
                race: rid("heat#1"),
                pilot: pilot(name),
            })
            .map(|_| ())
    }

    #[test]
    fn a_race_does_not_wait_for_a_pilot_who_is_out() {
        let mut director = two_pilot_heat(Some(60 * S));
        director.now = S;
        director.cross("seat-0", 0);
        director.cross("seat-1", 0);
        director.now = 11 * S;
        director.cross("seat-0", 10 * S);
        // Ana has finished; Ben is still flying. Nothing is due.
        assert_eq!(director.state.next_due(), None);
        // Ben crashes 20 s in. Everyone still flying has finished, as of now.
        director.now = 20 * S;
        out(&mut director, "ben").unwrap();
        assert!(director.state.rulings.is_out(&rid("heat#1"), &pilot("ben")));
        assert_eq!(director.state.next_due(), Some(80 * S));
        director.now = 200 * S;
        director.catch_up();
        assert_eq!(state_of(&director), RaceState::Stopped);
        assert_eq!(
            director.state.races.get(&rid("heat#1")).unwrap().stopped_at,
            Some(80 * S)
        );
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn marking_a_pilot_out_before_the_others_finish_starts_the_wait_at_the_last_finish() {
        let mut director = two_pilot_heat(Some(60 * S));
        director.now = S;
        director.cross("seat-0", 0);
        director.cross("seat-1", 0);
        director.now = 5 * S;
        out(&mut director, "ben").unwrap();
        // Ana is still flying, so nothing is due yet.
        assert_eq!(director.state.next_due(), None);
        director.now = 11 * S;
        director.cross("seat-0", 10 * S);
        assert_eq!(director.state.next_due(), Some(71 * S));
    }

    #[test]
    fn a_pilot_back_in_is_waited_for_again() {
        let mut director = two_pilot_heat(Some(60 * S));
        director.now = S;
        director.cross("seat-0", 0);
        director.cross("seat-1", 0);
        director.now = 11 * S;
        director.cross("seat-0", 10 * S);
        director.now = 20 * S;
        out(&mut director, "ben").unwrap();
        assert_eq!(director.state.next_due(), Some(80 * S));
        // Ben was only stuck in a gate. He is flying again.
        director.now = 25 * S;
        back_in(&mut director, "ben").unwrap();
        assert!(!director.state.rulings.is_out(&rid("heat#1"), &pilot("ben")));
        assert_eq!(director.state.next_due(), None);
        director.now = 500 * S;
        director.catch_up();
        assert_eq!(state_of(&director), RaceState::Running);
        // He finishes, and the wait starts from then.
        director.cross("seat-1", 40 * S);
        assert_eq!(director.state.next_due(), Some(560 * S));
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn when_every_pilot_is_out_the_race_waits_for_nobody() {
        let mut director = two_pilot_heat(Some(60 * S));
        director.now = 5 * S;
        out(&mut director, "ana").unwrap();
        assert_eq!(director.state.next_due(), None);
        director.now = 8 * S;
        out(&mut director, "ben").unwrap();
        assert_eq!(director.state.next_due(), Some(68 * S));
    }

    #[test]
    fn with_no_wait_set_a_pilot_out_changes_nothing_about_when_the_race_stops() {
        let mut director = two_pilot_heat(None);
        director.now = S;
        director.cross("seat-0", 0);
        director.now = 11 * S;
        director.cross("seat-0", 10 * S);
        out(&mut director, "ben").unwrap();
        // The director still stops this race.
        assert_eq!(director.state.next_due(), None);
    }

    #[test]
    fn a_pilot_who_is_out_keeps_the_laps_they_flew() {
        let mut director = two_pilot_heat(None);
        director.now = S;
        director.cross("seat-0", 0);
        director.cross("seat-1", 0);
        director.now = 11 * S;
        director.cross("seat-1", 10 * S);
        out(&mut director, "ben").unwrap();
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        let laps = director.state.laps.seat(
            &rid("heat#1"),
            &oft(),
            &SeatRef("seat-1".into()),
            director.state.filters_for(race, &oft()),
        );
        assert_eq!(laps.lap_count(), 1);
    }

    #[test]
    fn marking_out_is_refused_when_it_makes_no_sense() {
        let mut director = two_pilot_heat(None);
        // Not in the race.
        assert!(matches!(
            out(&mut director, "cat"),
            Err(Refusal::PilotNotInRace { .. })
        ));
        // Not out, so nothing to take back.
        assert!(matches!(
            back_in(&mut director, "ben"),
            Err(Refusal::NothingToUndo)
        ));
        out(&mut director, "ben").unwrap();
        // Already out.
        assert!(matches!(
            out(&mut director, "ben"),
            Err(Refusal::AlreadyOut { .. })
        ));
        // An unknown race.
        assert!(
            director
                .record(Event::PilotOut {
                    race: rid("nope#1"),
                    pilot: pilot("ana"),
                })
                .is_err()
        );
        // A stopped race still takes the mark: the director may add it before saving.
        director
            .send(Command::StopRace {
                race: rid("heat#1"),
            })
            .unwrap();
        out(&mut director, "ana").unwrap();
        back_in(&mut director, "ana").unwrap();
        // A saved race does not.
        director
            .send(Command::SaveRace {
                race: rid("heat#1"),
                needs_marshal: false,
                note: None,
            })
            .unwrap();
        assert!(matches!(
            out(&mut director, "ana"),
            Err(Refusal::Race(RaceError::WrongState { .. }))
        ));
        // The mark made before the save stays on the record.
        assert!(director.state.rulings.is_out(&rid("heat#1"), &pilot("ben")));
    }

    #[test]
    fn removing_a_finishing_lap_during_the_wait_keeps_the_race_going() {
        let mut director = two_pilot_heat(Some(60 * S));
        director.now = S;
        director.cross("seat-0", 0);
        director.cross("seat-1", 0);
        director.now = 11 * S;
        director.cross("seat-0", 10 * S);
        // A false reading "finishes" Ben.
        let stray = director.cross("seat-1", 10 * S + 1);
        assert_eq!(director.state.next_due(), Some(71 * S));
        director.now = 20 * S;
        director
            .record(Event::LapRemoved {
                race: rid("heat#1"),
                crossing: stray,
                reason: None,
                note: None,
            })
            .unwrap();
        assert_eq!(director.state.next_due(), None);
        director.now = 500 * S;
        director.catch_up();
        assert_eq!(state_of(&director), RaceState::Running);
        // Ben really finishes; the wait starts from then.
        director.cross("seat-1", 40 * S);
        assert_eq!(director.state.next_due(), Some(560 * S));
    }

    // --- Check-in: taking an open seat part-way through a race ---------------------

    /// Open practice as one long heat: two open seats and one with Cat named on it.
    fn practice(idle: Option<i64>) -> Director {
        let mut format = format(EndCondition::Open, 0);
        format.race.drop_idle_seat_micros = idle;
        format.ranking = None;
        let mut director = Director::default();
        let seat = |i: usize, source: SeatSource| HeatSeat {
            adapter: oft(),
            seat: SeatRef(format!("seat-{i}")),
            source,
        };
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Practice".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![
                            seat(0, SeatSource::Open),
                            seat(1, SeatSource::Open),
                            seat(2, SeatSource::Pilot(pilot("cat"))),
                        ],
                    },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director
    }

    fn take(director: &mut Director, seat: &str, name: &str) -> Result<(), Refusal> {
        director
            .record(Event::SeatTaken {
                race: rid("heat#1"),
                adapter: oft(),
                seat: SeatRef(seat.into()),
                pilot: pilot(name),
            })
            .map(|_| ())
    }

    fn drop_seat(director: &mut Director, seat: &str) -> Result<(), Refusal> {
        director
            .record(Event::SeatDropped {
                race: rid("heat#1"),
                adapter: oft(),
                seat: SeatRef(seat.into()),
            })
            .map(|_| ())
    }

    /// Each stint on a seat as (pilot, still open, its lap times in seconds).
    fn stints_of(director: &Director, seat: &str) -> Vec<(String, bool, Vec<i64>)> {
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        let seat = SeatRef(seat.into());
        let laps = director.state.laps.seat(
            &rid("heat#1"),
            &oft(),
            &seat,
            director.state.filters_for(race, &oft()),
        );
        director
            .state
            .check_ins
            .stints(&rid("heat#1"), &oft(), &seat)
            .iter()
            .map(|stint| {
                (
                    stint.pilot.0.clone(),
                    stint.is_open(),
                    stint.laps(&laps).map(|lap| lap.micros() / S).collect(),
                )
            })
            .collect()
    }

    #[test]
    fn a_pilot_who_takes_a_seat_gets_the_laps_from_their_first_crossing_on() {
        let mut director = practice(None);
        // Somebody is already lapping on seat 0 with no name.
        director.cross("seat-0", 0);
        director.cross("seat-0", 20 * S);
        take(&mut director, "seat-0", "ana").unwrap();
        // The lap that was under way when Ana took the seat is not hers.
        director.cross("seat-0", 45 * S);
        assert_eq!(
            stints_of(&director, "seat-0"),
            vec![("ana".into(), true, vec![])]
        );
        // That crossing was her first, so it starts her first lap.
        director.cross("seat-0", 60 * S);
        director.cross("seat-0", 72 * S);
        assert_eq!(
            stints_of(&director, "seat-0"),
            vec![("ana".into(), true, vec![15, 12])]
        );
        assert_eq!(
            director
                .state
                .check_ins
                .holder(&rid("heat#1"), &oft(), &SeatRef("seat-0".into())),
            Some(&pilot("ana"))
        );
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_stint_ends_when_someone_else_takes_the_seat_or_the_pilot_drops_it() {
        let mut director = practice(None);
        take(&mut director, "seat-0", "ana").unwrap();
        director.cross("seat-0", 0);
        director.cross("seat-0", 10 * S);
        // Ben takes the seat from Ana. Her lap stays hers.
        take(&mut director, "seat-0", "ben").unwrap();
        director.cross("seat-0", 30 * S);
        director.cross("seat-0", 41 * S);
        drop_seat(&mut director, "seat-0").unwrap();
        // Nobody has the seat now, so this lap is nobody's.
        director.cross("seat-0", 55 * S);
        assert_eq!(
            stints_of(&director, "seat-0"),
            vec![
                ("ana".into(), false, vec![10]),
                ("ben".into(), false, vec![11])
            ]
        );
        assert_eq!(
            director
                .state
                .check_ins
                .holder(&rid("heat#1"), &oft(), &SeatRef("seat-0".into())),
            None
        );
        // Ana comes back for a second go: a new stint, and the first is untouched.
        take(&mut director, "seat-0", "ana").unwrap();
        director.cross("seat-0", 70 * S);
        director.cross("seat-0", 79 * S);
        assert_eq!(
            stints_of(&director, "seat-0"),
            vec![
                ("ana".into(), false, vec![10]),
                ("ben".into(), false, vec![11]),
                ("ana".into(), true, vec![9])
            ]
        );
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_pilot_who_takes_another_seat_leaves_the_one_they_had() {
        let mut director = practice(None);
        take(&mut director, "seat-0", "ana").unwrap();
        take(&mut director, "seat-1", "ana").unwrap();
        assert_eq!(
            stints_of(&director, "seat-0"),
            vec![("ana".into(), false, vec![])]
        );
        assert_eq!(
            stints_of(&director, "seat-1"),
            vec![("ana".into(), true, vec![])]
        );
        assert_eq!(
            director
                .state
                .check_ins
                .seat_of(&rid("heat#1"), &pilot("ana")),
            Some((&oft(), &SeatRef("seat-1".into())))
        );
    }

    #[test]
    fn taking_or_dropping_a_seat_is_refused_when_it_makes_no_sense() {
        let mut director = practice(None);
        // Cat's seat has her name on it.
        assert!(matches!(
            take(&mut director, "seat-2", "ana"),
            Err(Refusal::SeatNotOpen(_))
        ));
        // Cat has her own seat, so she cannot take another.
        assert!(matches!(
            take(&mut director, "seat-0", "cat"),
            Err(Refusal::AlreadyInRace { .. })
        ));
        // No such seat in the race.
        assert!(matches!(
            take(&mut director, "seat-9", "ana"),
            Err(Refusal::SeatNotInRace(_))
        ));
        // Nobody on the seat to drop.
        assert!(matches!(
            drop_seat(&mut director, "seat-0"),
            Err(Refusal::NothingToUndo)
        ));
        take(&mut director, "seat-0", "ana").unwrap();
        assert!(matches!(
            take(&mut director, "seat-0", "ana"),
            Err(Refusal::AlreadyOnSeat { .. })
        ));
        // Once the race has stopped, nobody new can take a seat.
        director
            .send(Command::StopRace {
                race: rid("heat#1"),
            })
            .unwrap();
        assert!(matches!(
            take(&mut director, "seat-1", "ben"),
            Err(Refusal::Race(RaceError::WrongState { .. }))
        ));
    }

    #[test]
    fn an_idle_seat_is_dropped_after_the_formats_wait_and_a_crossing_starts_the_wait_again() {
        let mut director = practice(Some(120 * S));
        director.now = 10 * S;
        take(&mut director, "seat-0", "ana").unwrap();
        // Two minutes from when she took the seat.
        assert_eq!(director.state.next_due(), Some(130 * S));
        director.now = 100 * S;
        director.cross("seat-0", 90 * S);
        // Her crossing shows the seat is in use: two minutes from then.
        assert_eq!(director.state.next_due(), Some(220 * S));
        director.now = 219 * S;
        director.catch_up();
        assert!(stints_of(&director, "seat-0")[0].1);
        director.now = 400 * S;
        director.catch_up();
        assert_eq!(
            stints_of(&director, "seat-0"),
            vec![("ana".into(), false, vec![])]
        );
        assert_eq!(director.state.next_due(), None);
        // The race itself keeps running: only the seat was dropped.
        assert_eq!(state_of(&director), RaceState::Running);
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_pilot_whose_laps_only_the_alternate_hears_is_not_dropped_as_idle() {
        use gridfpv_events::{RaceTiming, SeatPair, TimingSource};
        let mut format = format(EndCondition::Open, 0);
        format.race.drop_idle_seat_micros = Some(120 * S);
        format.ranking = None;
        let mut director = Director::default();
        let lineup = vec![HeatSeat {
            adapter: oft(),
            seat: SeatRef("seat-0".into()),
            source: SeatSource::Open,
        }];
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Practice".into(),
                    parent: None,
                    kind: PhaseKind::Heat { lineup },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        // The race as the Director starts it: told its alternate.
        let alt = AdapterId("alt".into());
        director.append(
            0,
            Event::RaceStarted {
                setup: RaceSetup {
                    race: rid("heat#1"),
                    heat: pid("heat"),
                    lineup: vec![LineupEntry {
                        adapter: oft(),
                        seat: SeatRef("seat-0".into()),
                        pilot: None,
                    }],
                    owner: StartOwner::Grid,
                    timing: Some(RaceTiming {
                        primary: oft(),
                        alternates: vec![TimingSource {
                            adapter: alt.clone(),
                            gate: GateIndex::LAP,
                            seats: vec![SeatPair {
                                seat: SeatRef("seat-0".into()),
                                theirs: SeatRef("0".into()),
                            }],
                        }],
                        splits: Vec::new(),
                        traps: Vec::new(),
                        speed_unit: Default::default(),
                    }),
                },
            },
        );
        director.now = 10 * S;
        take(&mut director, "seat-0", "ana").unwrap();
        assert_eq!(director.state.next_due(), Some(130 * S));
        // The primary has gone quiet. The alternate hears her on its own seat "0".
        let heard = |director: &mut Director, seat: &str| {
            let at = director.now;
            director.append(
                at,
                Event::Pass(Pass {
                    adapter: alt.clone(),
                    seat: SeatRef(seat.into()),
                    at: SourceTime::from_micros(at),
                    sequence: None,
                    gate: GateIndex::LAP,
                    signal: None,
                    race: Some(rid("heat#1")),
                }),
            );
        };
        director.now = 100 * S;
        heard(&mut director, "0");
        // Her seat is in use: two minutes from that pass, not from when she took it.
        assert_eq!(director.state.next_due(), Some(220 * S));
        // A pass on another seat of the alternate says nothing about hers.
        director.now = 150 * S;
        heard(&mut director, "1");
        assert_eq!(director.state.next_due(), Some(220 * S));
        director.now = 219 * S;
        director.catch_up();
        assert!(stints_of(&director, "seat-0")[0].1);
        assert_eq!(director.replayed(), director.state);
    }

    /// An open race on `oft`, told its alternates as the Director starts it, at time 0.
    fn race_with_alternates(alternates: &[&str]) -> Director {
        use gridfpv_events::{RaceTiming, SeatPair, TimingSource};
        let mut format = format(EndCondition::Open, 0);
        format.ranking = None;
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Practice".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![HeatSeat {
                            adapter: oft(),
                            seat: SeatRef("seat-0".into()),
                            source: SeatSource::Open,
                        }],
                    },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director.append(
            0,
            Event::RaceStarted {
                setup: RaceSetup {
                    race: rid("heat#1"),
                    heat: pid("heat"),
                    lineup: vec![LineupEntry {
                        adapter: oft(),
                        seat: SeatRef("seat-0".into()),
                        pilot: None,
                    }],
                    owner: StartOwner::Grid,
                    timing: Some(RaceTiming {
                        primary: oft(),
                        alternates: alternates
                            .iter()
                            .map(|name| TimingSource {
                                adapter: AdapterId((*name).into()),
                                gate: GateIndex::LAP,
                                seats: vec![SeatPair {
                                    seat: SeatRef("seat-0".into()),
                                    theirs: SeatRef("0".into()),
                                }],
                            })
                            .collect(),
                        splits: Vec::new(),
                        traps: Vec::new(),
                        speed_unit: Default::default(),
                    }),
                },
            },
        );
        // Each alternate is connected and measured, so its start of the race is placed.
        for name in alternates {
            director.append(
                0,
                Event::ClockOffset {
                    adapter: AdapterId((*name).into()),
                    offset_micros: 0,
                    error_micros: 500,
                },
            );
        }
        director
    }

    fn away(director: &mut Director, adapter: &str, at: i64) {
        director.append(
            at,
            Event::AdapterDisconnected {
                adapter: AdapterId(adapter.into()),
            },
        );
    }

    fn back(director: &mut Director, adapter: &str, at: i64) {
        director.append(
            at,
            Event::AdapterConnected {
                adapter: AdapterId(adapter.into()),
            },
        );
    }

    /// Every lap timer switch in the log: the timer, whether Grid did it, and when.
    fn switches(director: &Director) -> Vec<(String, bool, i64)> {
        director
            .log
            .iter()
            .filter_map(|(at, event)| match event {
                Event::LapTimerSet { timer, auto, .. } => {
                    Some((timer.0.clone(), *auto, at.unwrap()))
                }
                _ => None,
            })
            .collect()
    }

    fn count_from(director: &mut Director, timer: &str) -> Result<(), Refusal> {
        director.record(Event::LapTimerSet {
            race: rid("heat#1"),
            timer: AdapterId(timer.into()),
            auto: false,
        })
    }

    #[test]
    fn a_primary_away_for_three_seconds_mid_race_hands_the_laps_to_the_alternate() {
        let mut director = race_with_alternates(&["alt"]);
        away(&mut director, "oft", 20 * S);
        assert_eq!(director.state.next_due(), Some(23 * S));
        director.now = 22 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
        director.now = 40 * S;
        director.catch_up();
        // Stamped with the moment it fell due, however late anyone looked.
        assert_eq!(switches(&director), vec![("alt".to_owned(), true, 23 * S)]);
        let race = rid("heat#1");
        assert_eq!(
            director.state.laps.lap_timer(&race),
            Some(&AdapterId("alt".into()))
        );
        assert!(director.state.laps.lap_timer_is_auto(&race));
        // Once is all: nothing more falls due, and looking again adds nothing.
        assert_eq!(director.state.next_due(), None);
        director.now = 100 * S;
        director.catch_up();
        assert_eq!(switches(&director).len(), 1);
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_primary_that_is_back_inside_three_seconds_keeps_the_laps() {
        let mut director = race_with_alternates(&["alt"]);
        away(&mut director, "oft", 20 * S);
        back(&mut director, "oft", 22 * S);
        assert_eq!(director.state.next_due(), None);
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
        // It drops again: the three seconds start again from there.
        away(&mut director, "oft", 70 * S);
        assert_eq!(director.state.next_due(), Some(73 * S));
    }

    #[test]
    fn the_laps_go_to_the_first_alternate_that_is_still_there() {
        let mut director = race_with_alternates(&["alt", "alt2"]);
        away(&mut director, "alt", 5 * S);
        away(&mut director, "oft", 20 * S);
        director.now = 30 * S;
        director.catch_up();
        assert_eq!(switches(&director), vec![("alt2".to_owned(), true, 23 * S)]);
    }

    #[test]
    fn with_every_alternate_away_too_nothing_is_switched_until_one_is_back() {
        let mut director = race_with_alternates(&["alt"]);
        away(&mut director, "alt", 5 * S);
        away(&mut director, "oft", 20 * S);
        assert_eq!(director.state.next_due(), None);
        director.now = 30 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
        back(&mut director, "alt", 31 * S);
        director.now = 32 * S;
        director.catch_up();
        // The primary has been away long enough already.
        assert_eq!(switches(&director), vec![("alt".to_owned(), true, 23 * S)]);
    }

    #[test]
    fn a_primary_that_was_already_away_at_the_start_is_left_to_the_director() {
        // This log heard the primary drop long ago. It may have come back while another
        // event was open, so that is no reason to take a race away from it.
        let mut director = Director::default();
        away(&mut director, "oft", -60 * S);
        let started = race_with_alternates(&["alt"]);
        for (at, event) in started.log {
            director.append(at.unwrap_or(0), event);
        }
        assert_eq!(director.state.next_due(), None);
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
    }

    #[test]
    fn an_alternate_nobody_has_heard_from_is_not_switched_to() {
        use gridfpv_events::{SeatPair, TimingSource};
        // The alternate is named by the race and was never connected or measured.
        let mut director = race_with_alternates(&[]);
        let mut log = std::mem::take(&mut director.log);
        for (_, event) in &mut log {
            if let Event::RaceStarted { setup } = event {
                setup.timing.as_mut().unwrap().alternates = vec![TimingSource {
                    adapter: AdapterId("alt".into()),
                    gate: GateIndex::LAP,
                    seats: vec![SeatPair {
                        seat: SeatRef("seat-0".into()),
                        theirs: SeatRef("0".into()),
                    }],
                }];
            }
        }
        let mut director = Director::default();
        for (at, event) in log {
            director.append(at.unwrap_or(0), event);
        }
        away(&mut director, "oft", 20 * S);
        assert_eq!(director.state.next_due(), None);
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
    }

    #[test]
    fn a_timer_that_says_anything_is_not_away_whatever_the_log_last_heard() {
        let mut director = race_with_alternates(&["alt"]);
        away(&mut director, "oft", 20 * S);
        // No word that it connected again reached this log, but it is plainly there.
        director.now = 21 * S;
        director.cross("seat-0", 21 * S);
        assert_eq!(director.state.next_due(), None);
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
    }

    #[test]
    fn once_a_person_has_chosen_the_lap_timer_grid_never_switches_it() {
        let mut director = race_with_alternates(&["alt"]);
        count_from(&mut director, "alt").unwrap();
        count_from(&mut director, "oft").unwrap();
        away(&mut director, "oft", 20 * S);
        assert_eq!(director.state.next_due(), None);
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).iter().all(|(_, auto, _)| !auto));
        assert_eq!(director.state.laps.lap_timer(&rid("heat#1")), None);
    }

    #[test]
    fn a_person_can_switch_back_after_grid_switched_and_grid_leaves_it_there() {
        let mut director = race_with_alternates(&["alt"]);
        away(&mut director, "oft", 20 * S);
        director.now = 30 * S;
        director.catch_up();
        count_from(&mut director, "oft").unwrap();
        let race = rid("heat#1");
        assert_eq!(director.state.laps.lap_timer(&race), None);
        assert!(!director.state.laps.lap_timer_is_auto(&race));
        director.now = 90 * S;
        director.catch_up();
        assert_eq!(switches(&director).len(), 2);
    }

    #[test]
    fn a_race_that_stops_before_the_three_seconds_are_up_is_not_switched() {
        let mut director = race_with_alternates(&["alt"]);
        away(&mut director, "oft", 20 * S);
        director.append(
            21 * S,
            Event::RaceStopped {
                race: rid("heat#1"),
            },
        );
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
    }

    #[test]
    fn a_race_with_no_alternate_has_nowhere_to_switch_to() {
        let mut director = race_with_alternates(&[]);
        away(&mut director, "oft", 20 * S);
        assert_eq!(director.state.next_due(), None);
        director.now = 60 * S;
        director.catch_up();
        assert!(switches(&director).is_empty());
    }

    #[test]
    fn the_lap_timer_can_only_be_set_to_a_timer_at_the_races_start_finish_and_must_change() {
        let mut director = race_with_alternates(&["alt"]);
        assert_eq!(
            count_from(&mut director, "oft"),
            Err(Refusal::LapTimerUnchanged(rid("heat#1")))
        );
        assert_eq!(
            count_from(&mut director, "somewhere"),
            Err(Refusal::NotALapTimer(rid("heat#1")))
        );
        count_from(&mut director, "alt").unwrap();
        assert_eq!(
            count_from(&mut director, "alt"),
            Err(Refusal::LapTimerUnchanged(rid("heat#1")))
        );
        count_from(&mut director, "oft").unwrap();
        // A race with no alternates has only its primary.
        let mut plain = race_with_alternates(&[]);
        assert_eq!(
            count_from(&mut plain, "alt"),
            Err(Refusal::NotALapTimer(rid("heat#1")))
        );
        assert!(matches!(
            plain.record(Event::LapTimerSet {
                race: rid("nope"),
                timer: oft(),
                auto: false,
            }),
            Err(Refusal::Race(RaceError::UnknownRace(_)))
        ));
    }

    #[test]
    fn switched_to_the_alternate_its_crossings_are_the_laps_on_the_races_clock() {
        let mut director = race_with_alternates(&["alt"]);
        // The two clocks are a thousand seconds apart, measured before any pass: the
        // alternate's is the Director's, the primary's a thousand seconds ahead.
        director.append(
            0,
            Event::ClockOffset {
                adapter: oft(),
                offset_micros: 1_000 * S,
                error_micros: 500,
            },
        );
        for at in [10, 21, 33] {
            director.append(
                at * S,
                Event::Pass(Pass {
                    adapter: AdapterId("alt".into()),
                    seat: SeatRef("0".into()),
                    at: SourceTime::from_micros(at * S),
                    sequence: None,
                    gate: GateIndex::LAP,
                    signal: None,
                    race: Some(rid("heat#1")),
                }),
            );
        }
        let read = |director: &Director| {
            let race = director.state.races.get(&rid("heat#1")).unwrap();
            director.state.laps.seat(
                &rid("heat#1"),
                &oft(),
                &SeatRef("seat-0".into()),
                director.state.filters_for(race, &oft()),
            )
        };
        assert_eq!(read(&director).lap_count(), 0);
        count_from(&mut director, "alt").unwrap();
        let laps = read(&director);
        let times: Vec<i64> = laps.laps().map(|lap| lap.micros()).collect();
        assert_eq!(times, vec![11 * S, 12 * S]);
        // On the primary's clock, where the race's start is.
        assert_eq!(
            laps.hole_shot.unwrap().1,
            SourceTime::from_micros(1_010 * S)
        );
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn with_no_wait_set_nobody_is_ever_dropped_for_being_idle() {
        let mut director = practice(None);
        director.now = 10 * S;
        take(&mut director, "seat-0", "ana").unwrap();
        assert_eq!(director.state.next_due(), None);
        director.now = 100_000 * S;
        director.catch_up();
        assert!(stints_of(&director, "seat-0")[0].1);
    }

    /// Open practice ranked on the fastest lap, flown and saved after `fly` has run.
    fn ranked_practice(fly: impl FnOnce(&mut Director)) -> Director {
        let mut director = Director::default();
        let mut format = format(EndCondition::Open, 0);
        format.ranking = Some(RankingRule {
            sort: vec![Measure::BestLap],
        });
        let seat = |i: usize, source: SeatSource| HeatSeat {
            adapter: oft(),
            seat: SeatRef(format!("seat-{i}")),
            source,
        };
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Practice".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![
                            seat(0, SeatSource::Open),
                            seat(1, SeatSource::Open),
                            seat(2, SeatSource::Pilot(pilot("cat"))),
                        ],
                    },
                    format: Some(format),
                    false_start_limit: None,
                    class: None,
                    display_hint: None,
                },
            })
            .unwrap();
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        fly(&mut director);
        director
            .send(Command::StopRace {
                race: rid("heat#1"),
            })
            .unwrap();
        director
            .send(Command::SaveRace {
                race: rid("heat#1"),
                needs_marshal: false,
                note: None,
            })
            .unwrap();
        director
    }

    /// The heat's ranking as (pilot, flew, best lap in seconds).
    fn practice_ranking(director: &Director) -> Vec<(String, bool, Option<i64>)> {
        director.state.results()[&pid("heat")]
            .ranking
            .iter()
            .map(|placed| {
                (
                    placed.pilot.0.clone(),
                    placed.result.flew,
                    placed.result.best_lap_micros.map(|micros| micros / S),
                )
            })
            .collect()
    }

    #[test]
    fn a_pilot_who_took_a_seat_is_ranked_on_the_laps_they_flew_while_they_had_it() {
        let director = ranked_practice(|director| {
            // Cat flies her own seat: laps of 14 and 13.
            director.cross("seat-2", 0);
            director.cross("seat-2", 14 * S);
            director.cross("seat-2", 27 * S);
            // Ana takes seat 0: laps of 15 and 12.
            take(director, "seat-0", "ana").unwrap();
            director.cross("seat-0", 30 * S);
            director.cross("seat-0", 45 * S);
            director.cross("seat-0", 57 * S);
            // Ben takes it from her: one lap of 11.
            take(director, "seat-0", "ben").unwrap();
            director.cross("seat-0", 70 * S);
            director.cross("seat-0", 81 * S);
        });
        assert_eq!(
            practice_ranking(&director),
            vec![
                ("ben".into(), true, Some(11)),
                ("ana".into(), true, Some(12)),
                ("cat".into(), true, Some(13)),
            ]
        );
        // The field is the named pilot, then the pilots who checked in, in that order.
        assert_eq!(
            director.state.results()[&pid("heat")].field,
            vec![pilot("cat"), pilot("ana"), pilot("ben")]
        );
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn laps_on_a_seat_nobody_had_rank_nobody() {
        let director = ranked_practice(|director| {
            // A fast lap of 5 on seat 0 before anyone took it.
            director.cross("seat-0", 0);
            director.cross("seat-0", 5 * S);
            take(director, "seat-0", "ana").unwrap();
            // The 6 second lap was under way when she took the seat: not hers either.
            director.cross("seat-0", 11 * S);
            director.cross("seat-0", 31 * S);
            drop_seat(director, "seat-0").unwrap();
            // And a lap of 4 after she dropped it.
            director.cross("seat-0", 35 * S);
        });
        assert_eq!(
            practice_ranking(&director),
            // Cat never crossed, so she is below Ana, who flew.
            vec![("ana".into(), true, Some(20)), ("cat".into(), false, None)]
        );
    }

    #[test]
    fn a_pilot_who_took_a_seat_and_never_crossed_is_in_the_field_and_did_not_fly() {
        let director = ranked_practice(|director| {
            take(director, "seat-0", "ana").unwrap();
            director.cross("seat-2", 0);
            director.cross("seat-2", 9 * S);
        });
        assert_eq!(
            practice_ranking(&director),
            vec![("cat".into(), true, Some(9)), ("ana".into(), false, None)]
        );
    }

    #[test]
    fn two_stints_by_one_pilot_are_ranked_together_and_no_lap_spans_the_gap() {
        let director = ranked_practice(|director| {
            // Ana on seat 0: one lap of 10.
            take(director, "seat-0", "ana").unwrap();
            director.cross("seat-0", 0);
            director.cross("seat-0", 10 * S);
            drop_seat(director, "seat-0").unwrap();
            // Later she takes seat 1: laps of 12 and 9.
            take(director, "seat-1", "ana").unwrap();
            director.cross("seat-1", 100 * S);
            director.cross("seat-1", 112 * S);
            director.cross("seat-1", 121 * S);
        });
        let results = director.state.results();
        let ana = results[&pid("heat")]
            .ranking
            .iter()
            .find(|placed| placed.pilot == pilot("ana"))
            .unwrap();
        assert_eq!(ana.result.laps, 3);
        assert_eq!(ana.result.best_lap_micros, Some(9 * S));
        let laps = &ana.result.races[0];
        // The 90 seconds between the stints is not a lap, and no run of laps crosses it.
        assert_eq!(
            laps.laps().map(|lap| lap.micros() / S).collect::<Vec<_>>(),
            vec![10, 12, 9]
        );
        assert_eq!(laps.best_consecutive_micros(2), Some(21 * S));
        assert_eq!(laps.best_consecutive_micros(3), None);
    }

    #[test]
    fn a_practice_race_that_is_thrown_out_ranks_nobody_who_checked_in() {
        let mut director = practice(None);
        take(&mut director, "seat-0", "ana").unwrap();
        director.cross("seat-0", 0);
        director.cross("seat-0", 10 * S);
        director
            .send(Command::DiscardRace {
                race: rid("heat#1"),
                reason: None,
                note: None,
            })
            .unwrap();
        let results = director.state.results();
        assert_eq!(results[&pid("heat")].field, vec![pilot("cat")]);
    }

    #[test]
    fn each_idle_seat_is_dropped_at_its_own_time() {
        let mut director = practice(Some(60 * S));
        director.now = 10 * S;
        take(&mut director, "seat-0", "ana").unwrap();
        director.now = 30 * S;
        take(&mut director, "seat-1", "ben").unwrap();
        assert_eq!(director.state.next_due(), Some(70 * S));
        director.now = 75 * S;
        director.catch_up();
        assert!(!stints_of(&director, "seat-0")[0].1);
        assert!(stints_of(&director, "seat-1")[0].1);
        assert_eq!(director.state.next_due(), Some(90 * S));
    }

    #[test]
    fn by_default_a_first_to_n_race_waits_for_the_director() {
        let mut director = two_pilot_heat(None);
        director.now = S;
        for (seat, at) in [
            ("seat-0", 0),
            ("seat-1", 0),
            ("seat-0", 10 * S),
            ("seat-1", 11 * S),
        ] {
            director.cross(seat, at);
        }
        assert_eq!(director.state.next_due(), None);
        director.now = 10_000 * S;
        director.catch_up();
        assert_eq!(state_of(&director), RaceState::Running);
    }

    #[test]
    fn a_race_that_is_not_timed_can_carry_a_time_limit() {
        // Open, with a five minute limit.
        let mut format = format(EndCondition::Open, 0);
        format.race.max_micros = Some(300 * S);
        let mut director = Director::default();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("heat"),
                    label: "Heat".into(),
                    parent: None,
                    kind: PhaseKind::Heat {
                        lineup: vec![HeatSeat {
                            adapter: oft(),
                            seat: SeatRef("seat-0".into()),
                            source: SeatSource::Pilot(pilot("ana")),
                        }],
                    },
                    format: Some(format),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        director.now = 10 * S;
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        assert_eq!(director.state.next_due(), Some(310 * S));
        director.now = 1000 * S;
        director.catch_up();
        let race = director.state.races.get(&rid("heat#1")).unwrap();
        assert_eq!(race.state, RaceState::Stopped);
        assert_eq!(race.stopped_at, Some(310 * S));
    }

    #[test]
    fn a_first_to_n_race_stops_at_whichever_comes_first_the_wait_or_the_limit() {
        // Everyone finishes at 14 s; a 60 s wait would stop it at 74 s, but the limit is 30 s.
        let mut director = two_pilot_heat(Some(60 * S));
        let mut def = director.state.tree.get(&pid("heat")).unwrap().clone();
        def.format.as_mut().unwrap().race.max_micros = Some(30 * S);
        director.record(Event::PhaseDefined { def }).unwrap();
        // Nobody has finished: only the limit is due.
        assert_eq!(director.state.next_due(), Some(30 * S));
        for (now, seat, at) in [
            (S, "seat-0", 0),
            (S, "seat-1", 0),
            (11 * S, "seat-0", 10 * S),
            (14 * S, "seat-1", 13 * S),
        ] {
            director.now = now;
            director.cross(seat, at);
        }
        assert_eq!(director.state.next_due(), Some(30 * S));
        director.now = 100 * S;
        director.catch_up();
        assert_eq!(
            director.state.races.get(&rid("heat#1")).unwrap().stopped_at,
            Some(30 * S)
        );
    }

    #[test]
    fn the_run_queue_lists_ready_heats_and_follows_the_directors_order() {
        let mut director = bracket_event();
        let results = director.state.results();
        // Only round 1 can be raced: everything else waits on it.
        assert_eq!(
            director.state.queue(&results),
            vec![
                pid("bracket/winners-1/heat-1"),
                pid("bracket/winners-1/heat-2")
            ]
        );
        director
            .record(Event::QueueSet {
                heats: vec![pid("bracket/winners-1/heat-2")],
            })
            .unwrap();
        let results = director.state.results();
        assert_eq!(
            director.state.queue(&results),
            vec![
                pid("bracket/winners-1/heat-2"),
                pid("bracket/winners-1/heat-1")
            ]
        );
        // A queue can only name heats that exist.
        assert_eq!(
            director.record(Event::QueueSet {
                heats: vec![pid("bracket")]
            }),
            Err(Refusal::NotAHeat(pid("bracket")))
        );
        // A heat that has been raced leaves the queue; what it unlocks joins it.
        fly(&mut director, "bracket/winners-1/heat-2");
        fly(&mut director, "bracket/winners-1/heat-1");
        let results = director.state.results();
        assert_eq!(
            director.state.queue(&results),
            vec![
                pid("bracket/losers-1/heat-1"),
                pid("bracket/winners-final/heat-1")
            ]
        );
    }

    #[test]
    fn the_spacing_helper_puts_the_heat_whose_pilots_waited_longest_first() {
        // Three one-pilot heats, then a heat with the pilot who just flew.
        let mut director = Director::default();
        let solo = |id: &str, who: &str| PhaseDef {
            id: pid(id),
            label: id.into(),
            parent: None,
            kind: PhaseKind::Heat {
                lineup: vec![HeatSeat {
                    adapter: oft(),
                    seat: SeatRef("seat-0".into()),
                    source: SeatSource::Pilot(pilot(who)),
                }],
            },
            format: Some(format(EndCondition::FirstToLaps(1), 0)),
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        for (id, who) in [("a1", "ana"), ("a2", "ana"), ("b1", "ben"), ("c1", "cat")] {
            director
                .record(Event::PhaseDefined { def: solo(id, who) })
                .unwrap();
        }
        fly(&mut director, "a1");
        let results = director.state.results();
        // By default the queue runs in the order the heats were set up: Ana again first.
        assert_eq!(
            director.state.queue(&results),
            vec![pid("a2"), pid("b1"), pid("c1")]
        );
        // Spaced out, the pilots who have not flown go first and Ana rests.
        assert_eq!(
            director.state.queue_spaced(&results),
            vec![pid("b1"), pid("c1"), pid("a2")]
        );
    }

    /// An event with one class, "open" (ana, ben, cat, dee), and the phases a director
    /// would make for it: Qualifying (the class's roster) with one heat, then Finals (the
    /// top two of Qualifying) with one heat, and a Practice heat that ranks nobody.
    fn class_event() -> (Director, ClassId) {
        let mut director = Director::default();
        let open = ClassId("open".into());
        director
            .record(Event::RosterSet {
                class: open.clone(),
                pilots: ["ana", "ben", "cat", "dee"]
                    .iter()
                    .map(|n| pilot(n))
                    .collect(),
            })
            .unwrap();
        let ranked = format(EndCondition::FirstToLaps(1), 0);
        let mut unranked = ranked.clone();
        unranked.ranking = None;
        let group = |id: &str, field: Vec<FieldSlice>, format: Format| PhaseDef {
            id: pid(id),
            label: id.into(),
            parent: None,
            kind: PhaseKind::Group {
                field,
                combine: gridfpv_events::CombineRule::Stack,
            },
            format: Some(format),
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        let heat = |id: &str, parent: &str, sources: Vec<SeatSource>| PhaseDef {
            id: pid(id),
            label: id.into(),
            parent: Some(pid(parent)),
            kind: PhaseKind::Heat {
                lineup: sources
                    .into_iter()
                    .enumerate()
                    .map(|(i, source)| HeatSeat {
                        adapter: oft(),
                        seat: SeatRef(format!("seat-{i}")),
                        source,
                    })
                    .collect(),
            },
            format: None,
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        let named = |names: &[&str]| names.iter().map(|n| SeatSource::Pilot(pilot(n))).collect();
        for def in [
            group("practice", vec![], unranked),
            heat("practice/heat", "practice", named(&["ana", "ben"])),
            group(
                "quali",
                vec![FieldSlice::Class(open.clone())],
                ranked.clone(),
            ),
            heat("quali/heat", "quali", named(&["dee", "cat", "ben", "ana"])),
            group(
                "finals",
                vec![FieldSlice::FromPhase {
                    phase: pid("quali"),
                    from: 1,
                    to: 2,
                }],
                ranked,
            ),
            heat(
                "finals/heat",
                "finals",
                (1..=2)
                    .map(|position| SeatSource::FromPhase {
                        phase: pid("quali"),
                        position,
                    })
                    .collect(),
            ),
        ] {
            director.record(Event::PhaseDefined { def }).unwrap();
        }
        (director, open)
    }

    fn ids(phases: &[PhaseId]) -> Vec<&str> {
        phases.iter().map(|phase| phase.0.as_str()).collect()
    }

    #[test]
    fn a_phase_is_for_the_class_whose_roster_is_its_field_or_whose_phase_seeds_it() {
        let (director, open) = class_event();
        let class = |id: &str| director.state.phase_class(&pid(id));
        // Its field is the class's roster.
        assert_eq!(class("quali"), Some(open.clone()));
        // It is held by a phase of the class.
        assert_eq!(class("quali/heat"), Some(open.clone()));
        // It takes its pilots from a phase of the class.
        assert_eq!(class("finals"), Some(open.clone()));
        assert_eq!(class("finals/heat"), Some(open.clone()));
        // It only names pilots: it is for no class, though they are all in one.
        assert_eq!(class("practice"), None);
        assert_eq!(class("practice/heat"), None);
        assert_eq!(class("nope"), None);
    }

    #[test]
    fn with_nothing_set_a_class_counts_its_ranked_phases_latest_first() {
        let (director, open) = class_event();
        // Finals was added last, so it decides. Qualifying places whoever it leaves out.
        // Each is one phase: its heats are not listed apart. Practice never counts.
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["finals", "quali"]
        );
        assert_eq!(
            director.state.class_phase_list(&open),
            vec![(pid("finals"), true), (pid("quali"), true)]
        );
        // Another class has none of them.
        assert!(
            director
                .state
                .counted_phases(&ClassId("spec".into()))
                .is_empty()
        );
    }

    #[test]
    fn the_standings_come_out_right_with_nothing_set_by_hand() {
        let (mut director, open) = class_event();
        // Seat order wins each heat: Dee, Cat, Ben, Ana in qualifying; then Dee and Cat
        // meet in the finals, where the seats are qualifying's first and second.
        fly(&mut director, "quali/heat");
        fly(&mut director, "finals/heat");
        let results = director.state.results();
        let order: Vec<(String, Option<String>)> = director
            .state
            .class_standings(&open, &results)
            .into_iter()
            .map(|place| (place.pilot.0, place.placed_by.map(|phase| phase.0)))
            .collect();
        assert_eq!(
            order,
            vec![
                ("dee".into(), Some("finals".into())),
                ("cat".into(), Some("finals".into())),
                ("ben".into(), Some("quali".into())),
                ("ana".into(), Some("quali".into())),
            ]
        );
    }

    #[test]
    fn a_phase_the_director_says_does_not_count_is_left_out_until_they_say_it_does() {
        let (mut director, open) = class_event();
        assert_eq!(
            director.record(Event::PhaseCounts {
                phase: pid("nope"),
                counts: false,
            }),
            Err(Refusal::UnknownPhase(pid("nope")))
        );
        director
            .record(Event::PhaseCounts {
                phase: pid("finals"),
                counts: false,
            })
            .unwrap();
        assert_eq!(ids(&director.state.counted_phases(&open)), ["quali"]);
        // It is still listed, after the ones that count, so it can be counted again.
        assert_eq!(
            director.state.class_phase_list(&open),
            vec![(pid("quali"), true), (pid("finals"), false)]
        );
        // The standings then come from qualifying alone.
        fly(&mut director, "quali/heat");
        fly(&mut director, "finals/heat");
        let results = director.state.results();
        let placed_by: Vec<Option<String>> = director
            .state
            .class_standings(&open, &results)
            .into_iter()
            .map(|place| place.placed_by.map(|phase| phase.0))
            .collect();
        assert!(placed_by.iter().all(|by| by.as_deref() == Some("quali")));
        // Said twice, it is the same. Said to count again, it is back where it was.
        for counts in [false, true, true] {
            director
                .record(Event::PhaseCounts {
                    phase: pid("finals"),
                    counts,
                })
                .unwrap();
        }
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["finals", "quali"]
        );
    }

    #[test]
    fn an_order_the_director_set_stands_and_a_phase_added_since_goes_ahead_of_it() {
        let (mut director, open) = class_event();
        director
            .record(Event::StandingsSet {
                class: open.clone(),
                phases: vec![pid("quali"), pid("finals")],
            })
            .unwrap();
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["quali", "finals"]
        );
        // A consolation race is added afterwards, seeded from qualifying.
        let consolation = PhaseDef {
            id: pid("consolation"),
            label: "Consolation".into(),
            parent: None,
            kind: PhaseKind::Heat {
                lineup: vec![HeatSeat {
                    adapter: oft(),
                    seat: SeatRef("seat-0".into()),
                    source: SeatSource::FromPhase {
                        phase: pid("quali"),
                        position: 3,
                    },
                }],
            },
            format: Some(format(EndCondition::FirstToLaps(1), 0)),
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        director
            .record(Event::PhaseDefined { def: consolation })
            .unwrap();
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["consolation", "quali", "finals"]
        );
        // The order set again, with it in its place.
        director
            .record(Event::StandingsSet {
                class: open.clone(),
                phases: vec![pid("finals"), pid("quali"), pid("consolation")],
            })
            .unwrap();
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["finals", "quali", "consolation"]
        );
        // A phase that is removed drops out of the order without a word.
        director
            .record(Event::PhaseRemoved {
                phase: pid("consolation"),
            })
            .unwrap();
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["finals", "quali"]
        );
    }

    #[test]
    fn a_class_phase_with_no_ranked_heat_yet_is_not_listed() {
        let (mut director, open) = class_event();
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("mains"),
                    label: "Mains".into(),
                    parent: None,
                    kind: PhaseKind::Group {
                        field: vec![FieldSlice::Class(open.clone())],
                        combine: gridfpv_events::CombineRule::Stack,
                    },
                    format: Some(format(EndCondition::FirstToLaps(1), 0)),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        // It holds no heat, so there is nothing in it to rank by.
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["finals", "quali"]
        );
    }

    #[test]
    fn a_phase_that_only_holds_heats_seeded_from_a_class_phase_is_one_phase_of_that_class() {
        // "Mains" is made by hand: an empty phase with no class picked, and two heats in it
        // whose seats come from qualifying. It is the class's, and it counts as one phase,
        // not as two heats.
        let (mut director, open) = class_event();
        let ranked = format(EndCondition::FirstToLaps(1), 0);
        director
            .record(Event::PhaseDefined {
                def: PhaseDef {
                    id: pid("mains"),
                    label: "Mains".into(),
                    parent: None,
                    kind: PhaseKind::Group {
                        field: vec![],
                        combine: gridfpv_events::CombineRule::Stack,
                    },
                    format: Some(ranked),
                    false_start_limit: None,
                    display_hint: None,
                    class: None,
                },
            })
            .unwrap();
        for (id, positions) in [("mains/a", [1, 2]), ("mains/b", [3, 4])] {
            director
                .record(Event::PhaseDefined {
                    def: PhaseDef {
                        id: pid(id),
                        label: id.into(),
                        parent: Some(pid("mains")),
                        kind: PhaseKind::Heat {
                            lineup: positions
                                .iter()
                                .enumerate()
                                .map(|(i, position)| HeatSeat {
                                    adapter: oft(),
                                    seat: SeatRef(format!("seat-{i}")),
                                    source: SeatSource::FromPhase {
                                        // Seeded from a heat inside qualifying, not from
                                        // qualifying itself: its class is found all the same.
                                        phase: pid("quali/heat"),
                                        position: *position,
                                    },
                                })
                                .collect(),
                        },
                        format: None,
                        false_start_limit: None,
                        display_hint: None,
                        class: None,
                    },
                })
                .unwrap();
        }
        assert_eq!(
            director.state.phase_class(&pid("mains")),
            Some(open.clone())
        );
        assert_eq!(
            director.state.phase_class(&pid("mains/a")),
            Some(open.clone())
        );
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["mains", "finals", "quali"]
        );
        // Practice holds only heats that name pilots: still for no class.
        assert_eq!(director.state.phase_class(&pid("practice")), None);
        // Until the director says it is for one. Its name does not make it ranked, though:
        // it still ranks nobody, so it still does not count.
        let mut practice = director.state.tree.get(&pid("practice")).unwrap().clone();
        practice.class = Some(open.clone());
        director
            .record(Event::PhaseDefined { def: practice })
            .unwrap();
        assert_eq!(
            director.state.phase_class(&pid("practice")),
            Some(open.clone())
        );
        assert_eq!(
            ids(&director.state.counted_phases(&open)),
            ["mains", "finals", "quali"]
        );
    }

    #[test]
    fn phases_seeded_from_each_other_do_not_hang_the_director() {
        let mut director = Director::default();
        let seeded = |id: &str, from: &str| PhaseDef {
            id: pid(id),
            label: id.into(),
            parent: None,
            kind: PhaseKind::Group {
                field: vec![FieldSlice::FromPhase {
                    phase: pid(from),
                    from: 1,
                    to: 2,
                }],
                combine: gridfpv_events::CombineRule::Stack,
            },
            format: None,
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        director
            .record(Event::PhaseDefined {
                def: seeded("a", "b"),
            })
            .unwrap();
        director
            .record(Event::PhaseDefined {
                def: seeded("b", "a"),
            })
            .unwrap();
        assert_eq!(director.state.phase_class(&pid("a")), None);
        assert_eq!(director.state.phase_class(&pid("b")), None);
    }

    #[test]
    fn class_standings_take_the_first_counted_phase_and_reach_back_for_the_rest() {
        let mut director = Director::default();
        let open = ClassId("open".into());
        let roster: Vec<PilotId> = ["ana", "ben", "cat", "dee", "eli"]
            .iter()
            .map(|name| pilot(name))
            .collect();
        director
            .record(Event::RosterSet {
                class: open.clone(),
                pilots: roster.clone(),
            })
            .unwrap();
        let heat = |id: &str, who: &[&str]| PhaseDef {
            id: pid(id),
            label: id.into(),
            parent: None,
            kind: PhaseKind::Heat {
                lineup: who
                    .iter()
                    .enumerate()
                    .map(|(i, name)| HeatSeat {
                        adapter: oft(),
                        seat: SeatRef(format!("seat-{i}")),
                        source: SeatSource::Pilot(pilot(name)),
                    })
                    .collect(),
            },
            format: Some(format(EndCondition::FirstToLaps(1), 0)),
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        // Qualifying has four of the five; the final has the two who made it.
        director
            .record(Event::PhaseDefined {
                def: heat("qualifying", &["dee", "cat", "ben", "ana"]),
            })
            .unwrap();
        director
            .record(Event::PhaseDefined {
                def: heat("final", &["ben", "dee"]),
            })
            .unwrap();
        assert_eq!(
            director.record(Event::StandingsSet {
                class: open.clone(),
                phases: vec![pid("nope")],
            }),
            Err(Refusal::UnknownPhase(pid("nope")))
        );
        director
            .record(Event::StandingsSet {
                class: open.clone(),
                phases: vec![pid("final"), pid("qualifying")],
            })
            .unwrap();
        // Seat order wins each heat.
        fly(&mut director, "qualifying");
        fly(&mut director, "final");
        let results = director.state.results();
        let standings = director.state.class_standings(&open, &results);
        let order: Vec<(&str, u32, Option<&str>)> = standings
            .iter()
            .map(|place| {
                (
                    place.pilot.0.as_str(),
                    place.position,
                    place.placed_by.as_ref().map(|phase| phase.0.as_str()),
                )
            })
            .collect();
        assert_eq!(
            order,
            vec![
                // The final decides its two.
                ("ben", 1, Some("final")),
                ("dee", 2, Some("final")),
                // Qualifying is reached back to for the pilots who never made the final,
                // in qualifying order (Dee and Ben are already placed).
                ("cat", 3, Some("qualifying")),
                ("ana", 4, Some("qualifying")),
                // Eli is on the roster and flew nothing: last.
                ("eli", 5, None),
            ]
        );
    }

    #[test]
    fn the_marshals_flag_can_be_cleared_and_set_on_a_saved_race() {
        let mut director = bracket_event();
        let heat = "bracket/winners-1/heat-1";
        director
            .send(Command::StartRace { heat: pid(heat) })
            .unwrap();
        let race = rid(&format!("{heat}#1"));
        let flag = |needs_marshal| Event::MarshalFlagSet {
            race: rid(&format!("{heat}#1")),
            needs_marshal,
        };
        // Not while it is still running.
        assert!(matches!(
            director.record(flag(true)),
            Err(Refusal::Race(RaceError::WrongState { .. }))
        ));
        director
            .send(Command::StopRace { race: race.clone() })
            .unwrap();
        director
            .send(Command::SaveRace {
                race: race.clone(),
                needs_marshal: true,
                note: None,
            })
            .unwrap();
        assert!(director.state.races.get(&race).unwrap().needs_marshal);
        director.record(flag(false)).unwrap();
        assert!(!director.state.races.get(&race).unwrap().needs_marshal);
        // Clearing it twice is nothing to do.
        assert_eq!(director.record(flag(false)), Err(Refusal::NothingToUndo));
        director.record(flag(true)).unwrap();
        assert!(director.state.races.get(&race).unwrap().needs_marshal);
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_race_that_needs_a_look_counts_but_blocks_the_lock_until_it_is_cleared() {
        let mut director = bracket_event();
        let heat = "bracket/winners-1/heat-1";
        director
            .send(Command::StartRace { heat: pid(heat) })
            .unwrap();
        let race = rid(&format!("{heat}#1"));
        director
            .send(Command::StopRace { race: race.clone() })
            .unwrap();
        director
            .send(Command::SaveRace {
                race: race.clone(),
                needs_marshal: true,
                note: None,
            })
            .unwrap();
        // It counts while it waits.
        assert!(director.state.races.get(&race).unwrap().counts());
        // Neither the heat nor anything above it can be locked.
        for phase in [heat, "bracket/winners-1", "bracket"] {
            assert_eq!(
                director.record(Event::PhaseLocked { phase: pid(phase) }),
                Err(Refusal::Lock(LockError::NeedsMarshal(race.clone()))),
                "{phase}"
            );
        }
        // A heat beside it is not held up.
        director
            .record(Event::PhaseLocked {
                phase: pid("bracket/winners-1/heat-2"),
            })
            .unwrap();
        // Looked at: the lock goes through, and the flag cannot be set under it.
        let flag = |needs_marshal| Event::MarshalFlagSet {
            race: rid(&format!("{heat}#1")),
            needs_marshal,
        };
        director.record(flag(false)).unwrap();
        director
            .record(Event::PhaseLocked { phase: pid(heat) })
            .unwrap();
        assert_eq!(director.record(flag(true)), Err(Refusal::Locked(pid(heat))));
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_discarded_race_that_was_flagged_does_not_block_the_lock() {
        let mut director = bracket_event();
        let heat = "bracket/winners-1/heat-1";
        director
            .send(Command::StartRace { heat: pid(heat) })
            .unwrap();
        let race = rid(&format!("{heat}#1"));
        director
            .send(Command::StopRace { race: race.clone() })
            .unwrap();
        director
            .send(Command::SaveRace {
                race: race.clone(),
                needs_marshal: true,
                note: None,
            })
            .unwrap();
        director
            .send(Command::DiscardRace {
                race: race.clone(),
                reason: None,
                note: None,
            })
            .unwrap();
        director
            .record(Event::PhaseLocked { phase: pid(heat) })
            .unwrap();
    }

    #[test]
    fn a_crossing_that_arrives_just_after_the_stop_still_belongs_to_the_race() {
        fn pass(at: i64) -> Pass {
            Pass {
                adapter: oft(),
                seat: SeatRef("seat-0".into()),
                at: SourceTime::from_micros(at),
                sequence: None,
                gate: GateIndex::LAP,
                signal: None,
                race: None,
            }
        }
        let race = Some(rid("heat#1"));

        // A timer whose clock is known: the crossing's own time decides.
        let mut director = solo_heat(FirstLap::HoleShot);
        director.append(
            0,
            Event::ClockOffset {
                adapter: oft(),
                offset_micros: -100 * S,
                error_micros: 200,
            },
        );
        director.now = 100 * S;
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director.now = 120 * S;
        director.catch_up();
        assert_eq!(
            director.state.race_for_pass(&pass(15 * S), director.now),
            race
        );
        director
            .send(Command::StopRace {
                race: rid("heat#1"),
            })
            .unwrap();
        // Stopped at 120 s, which is 20 s on the timer. A crossing at 19.9 s is in.
        director.now = 125 * S;
        assert_eq!(
            director
                .state
                .race_for_pass(&pass(19_900_000), director.now),
            race
        );
        // One that happened after the stop is not, however soon it arrives.
        assert_eq!(
            director.state.race_for_pass(&pass(20_100_000), 120 * S + 1),
            None
        );
        // Another timer's crossing is not.
        let mut other = pass(19_900_000);
        other.adapter = gridfpv_events::AdapterId("elsewhere".into());
        assert_eq!(director.state.race_for_pass(&other, director.now), None);
        // Once the race is saved, nothing more joins it.
        director
            .send(Command::SaveRace {
                race: rid("heat#1"),
                needs_marshal: false,
                note: None,
            })
            .unwrap();
        assert_eq!(
            director
                .state
                .race_for_pass(&pass(19_900_000), director.now),
            None
        );

        // A timer whose clock is not known: only arrival time can decide.
        let mut director = solo_heat(FirstLap::HoleShot);
        director.now = 100 * S;
        director
            .send(Command::StartRace { heat: pid("heat") })
            .unwrap();
        director.now = 120 * S;
        director
            .send(Command::StopRace {
                race: rid("heat#1"),
            })
            .unwrap();
        assert_eq!(
            director.state.race_for_pass(&pass(0), 120 * S + 500_000),
            race
        );
        assert_eq!(director.state.race_for_pass(&pass(0), 122 * S), None);
    }

    #[test]
    fn a_pilot_keeps_their_seat_into_the_next_heat_and_the_higher_seed_wins_a_clash() {
        let mut director = bracket_event();
        // Round 1: seeds 1-4-5-8 on seats 0-3 of heat 1, seeds 2-3-6-7 on heat 2.
        fly(&mut director, "bracket/winners-1/heat-1");
        fly(&mut director, "bracket/winners-1/heat-2");
        let results = director.state.results();
        let on = |heat: &str| -> Vec<(String, String)> {
            results[&pid(heat)]
                .lineup
                .iter()
                .map(|seat| {
                    let who = match &seat.who {
                        SeatWho::Pilot(pilot) => pilot.0.clone(),
                        other => format!("{other:?}"),
                    };
                    (seat.seat.0.clone(), who)
                })
                .collect()
        };
        // The winners final takes the top two of each heat. Seat order won, so p1 (seat 0)
        // and p4 (seat 1) come from heat 1, and p2 (seat 0) and p3 (seat 1) from heat 2.
        // The lineup's seeds are p1, p2, p4, p3 (winners first). p1 and p2 both flew seat
        // 0: p1 is seeded higher and keeps it. p4 and p3 both flew seat 1: p4 keeps it.
        // The two who had to move take the seats nobody asked for, in seed order.
        assert_eq!(
            on("bracket/winners-final/heat-1"),
            vec![
                ("seat-0".to_owned(), "p1".to_owned()),
                ("seat-1".to_owned(), "p4".to_owned()),
                ("seat-2".to_owned(), "p2".to_owned()),
                ("seat-3".to_owned(), "p3".to_owned()),
            ]
        );
        // The losers heat takes 3rd and 4th of each: p5 and p8 flew seats 2 and 3 in heat
        // 1 and are seeded above p6 and p7, so they keep them.
        let losers = on("bracket/losers-1/heat-1");
        assert!(
            losers.contains(&("seat-2".to_owned(), "p5".to_owned())),
            "{losers:?}"
        );
        assert!(
            losers.contains(&("seat-3".to_owned(), "p8".to_owned())),
            "{losers:?}"
        );
        // The field (the seed order) is not changed by where pilots sit.
        assert_eq!(
            results[&pid("bracket/winners-final/heat-1")].field,
            vec![pilot("p1"), pilot("p2"), pilot("p4"), pilot("p3")]
        );

        // Once the heat has been flown its lineup stays as it was flown.
        fly(&mut director, "bracket/winners-final/heat-1");
        let results = director.state.results();
        let after: Vec<String> = results[&pid("bracket/winners-final/heat-1")]
            .lineup
            .iter()
            .map(|seat| match &seat.who {
                SeatWho::Pilot(pilot) => pilot.0.clone(),
                other => format!("{other:?}"),
            })
            .collect();
        assert_eq!(after, vec!["p1", "p4", "p2", "p3"]);
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn pilots_keep_their_seats_when_the_events_primary_is_swapped_between_heats() {
        let pilots: Vec<PilotId> = (1..=8).map(|i| pilot(&format!("p{i}"))).collect();
        let mut director = Director::default();
        // The same bracket as `bracket_event`, timed by the event's timing: its seats
        // name no timer, only seat numbers.
        for def in bracket(Bracket {
            id: pid("bracket"),
            label: "Bracket".into(),
            parent: None,
            field: vec![FieldSlice::Imported(pilots.clone())],
            entrants: pilots.into_iter().map(SeatSource::Pilot).collect(),
            seats: (0..4)
                .map(|i| (AdapterId::event_timing(), SeatRef(i.to_string())))
                .collect(),
            advance: 2,
            elimination: Elimination::Double,
            format: format(EndCondition::FirstToLaps(1), 0),
            final_format: None,
        })
        .unwrap()
        {
            director.record(Event::PhaseDefined { def }).unwrap();
        }
        director.record(timing_on("oft")).unwrap();
        fly(&mut director, "bracket/winners-1/heat-1");
        fly(&mut director, "bracket/winners-1/heat-2");
        let on = |director: &Director, heat: &str| -> Vec<(String, String, String)> {
            director.state.results()[&pid(heat)]
                .lineup
                .iter()
                .map(|seat| {
                    let who = match &seat.who {
                        SeatWho::Pilot(pilot) => pilot.0.clone(),
                        other => format!("{other:?}"),
                    };
                    (seat.adapter.0.clone(), seat.seat.0.clone(), who)
                })
                .collect()
        };
        let kept = |timer: &str| -> Vec<(String, String, String)> {
            [("0", "p1"), ("1", "p4"), ("2", "p2"), ("3", "p3")]
                .iter()
                .map(|(seat, who)| (timer.to_owned(), (*seat).to_owned(), (*who).to_owned()))
                .collect()
        };
        // As on a named timer: p1 and p4 keep seats 0 and 1, the two who clash move.
        assert_eq!(on(&director, "bracket/winners-final/heat-1"), kept("oft"));

        // The primary breaks down between rounds. Every seat is on the backup now, and
        // every pilot is on the seat number they had: their channel does not change.
        director.record(timing_on("backup")).unwrap();
        assert_eq!(
            on(&director, "bracket/winners-final/heat-1"),
            kept("backup")
        );
        // The heat is flown on the backup with that lineup.
        director
            .send(Command::StartRace {
                heat: pid("bracket/winners-final/heat-1"),
            })
            .unwrap();
        let race = director.state.races.running().unwrap().setup.clone();
        let flown: Vec<(String, String, String)> = race
            .lineup
            .iter()
            .map(|entry| {
                (
                    entry.adapter.0.clone(),
                    entry.seat.0.clone(),
                    entry.pilot.clone().unwrap().0,
                )
            })
            .collect();
        assert_eq!(flown, kept("backup"));
        assert_eq!(director.replayed(), director.state);
    }

    #[test]
    fn a_seat_the_director_gave_to_a_named_pilot_is_never_moved() {
        let mut director = Director::default();
        let heat = |id: &str, who: [&str; 2]| PhaseDef {
            id: pid(id),
            label: id.into(),
            parent: None,
            kind: PhaseKind::Heat {
                lineup: who
                    .iter()
                    .enumerate()
                    .map(|(i, name)| HeatSeat {
                        adapter: oft(),
                        seat: SeatRef(format!("seat-{i}")),
                        source: SeatSource::Pilot(pilot(name)),
                    })
                    .collect(),
            },
            format: Some(format(EndCondition::FirstToLaps(1), 0)),
            false_start_limit: None,
            display_hint: None,
            class: None,
        };
        director
            .record(Event::PhaseDefined {
                def: heat("one", ["ana", "ben"]),
            })
            .unwrap();
        // The director puts them the other way round in the second heat, on purpose.
        director
            .record(Event::PhaseDefined {
                def: heat("two", ["ben", "ana"]),
            })
            .unwrap();
        fly(&mut director, "one");
        let results = director.state.results();
        let two: Vec<&SeatWho> = results[&pid("two")].lineup.iter().map(|s| &s.who).collect();
        assert_eq!(
            two,
            vec![&SeatWho::Pilot(pilot("ben")), &SeatWho::Pilot(pilot("ana"))]
        );
    }
}

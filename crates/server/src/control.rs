//! The competition over HTTP: commands in, facts logged, a snapshot and a change feed out.
//!
//! The rules live in `gridfpv-engine` and are pure. This module is the plumbing around
//! them, and it keeps to one pattern:
//!
//! 1. Lock the event's log, then its folded [`EventState`].
//! 2. **Catch up**: apply any log entries the state has not seen, then append the facts
//!    that time alone has made true (a countdown reaching its tone, a timed race running
//!    out), each stamped with the moment it fell due.
//! 3. Do the one thing asked: read a snapshot, or check a command and append its facts.
//! 4. Tell the change feed the log grew.
//!
//! Every read and every write goes through [`with_event`], so nothing ever sees a state
//! that is behind its log or behind the clock.
//!
//! | route | what |
//! |-------|------|
//! | `GET /events/{id}/state` | the [`EventView`] snapshot |
//! | `POST /events/{id}/commands` | one [`Command`]; refused with `Refused` (409) and a reason |
//! | `POST /events/{id}/presets/bracket` | generate a bracket's phases |
//! | `POST /events/{id}/presets/mains` | generate stacked mains |
//! | `POST /events/{id}/presets/round-robin` | generate a round robin |
//! | `POST /events/{id}/passes` | a gate crossing from outside |
//! | `GET /events/{id}/changes` | server-sent `cursor` events |
//! | `GET /events/{id}/signal?race=…` | a race's logged signal, for the marshal |
//!
//! **The change feed** carries no data, only the log cursor. A console that hears a new
//! cursor reads the snapshot again. That is simple and cannot drift; the snapshot is small
//! at club scale. Deltas can come later without changing this contract.

use std::convert::Infallible;
use std::time::Duration;

use axum::Json;
use axum::extract::{Path, State};
use axum::response::sse::{Event as SseEvent, KeepAlive, Sse};
use futures_util::stream::{self, Stream};
use gridfpv_engine::presets::{self, Bracket, Elimination, Mains, RoundRobin};
use gridfpv_engine::state::EventState;
use gridfpv_events::{
    AdapterId, Command, Event, FieldSlice, Format, GateIndex, Measure, Pass, PhaseDef, PhaseId,
    RaceId, RankingRule, SeatRef, SeatSource, SignalChunk, SignalThresholds, SourceTime,
};
use serde::{Deserialize, Serialize};
use tokio::sync::watch;
use ts_rs::TS;

use crate::app::now_micros;
use crate::auth::ControlAuth;
use crate::error::{ErrorCode, ProtocolError};
use crate::events::{EventId, EventRegistry, EventSource};
use crate::view::EventView;

/// One event, locked and caught up, for the length of one request.
pub struct Session<'a> {
    log: &'a mut (dyn EventSource + Send),
    state: &'a mut EventState,
    changed: &'a watch::Sender<u64>,
    race_on: &'a std::sync::atomic::AtomicBool,
    race_now: &'a std::sync::Mutex<Option<crate::events::RaceNow>>,
    registry: &'a EventRegistry,
    /// The Director's clock for this request, in epoch microseconds.
    pub now: i64,
}

fn internal(what: impl std::fmt::Display) -> ProtocolError {
    ProtocolError::new(ErrorCode::Internal, what.to_string())
}

fn unknown_event(id: &EventId) -> ProtocolError {
    ProtocolError::new(
        ErrorCode::UnknownScope,
        format!("no event with id {:?}", id.0),
    )
}

/// Lock an event, catch its state up to its log and to the clock, and run `f` on it.
pub fn with_event<R>(
    registry: &EventRegistry,
    id: &EventId,
    f: impl FnOnce(&mut Session<'_>) -> Result<R, ProtocolError>,
) -> Result<R, ProtocolError> {
    let log = registry.log(id).ok_or_else(|| unknown_event(id))?;
    let live = registry.live(id).ok_or_else(|| unknown_event(id))?;
    // Always the log first, then the state.
    let mut log = log
        .lock()
        .map_err(|_| internal("the event log is poisoned"))?;
    let mut state = live
        .state
        .lock()
        .map_err(|_| internal("the event state is poisoned"))?;
    let mut session = Session {
        log: &mut *log,
        state: &mut state,
        changed: &live.changed,
        race_on: &live.race_on,
        race_now: &live.race_now,
        registry,
        now: now_micros(),
    };
    session.catch_up()?;
    f(&mut session)
}

impl Session<'_> {
    /// The event's state, caught up.
    pub fn state(&self) -> &EventState {
        self.state
    }

    fn catch_up(&mut self) -> Result<(), ProtocolError> {
        for stored in self.log.read_from(self.state.applied).map_err(internal)? {
            self.state
                .apply(stored.offset, stored.recorded_at, &stored.event);
        }
        for (at, fact) in self.state.due(self.now) {
            self.append(at, fact)?;
        }
        self.note_race_on();
        Ok(())
    }

    fn note_race_on(&self) {
        use gridfpv_engine::race::RaceState;
        let now = self
            .state
            .races
            .undecided()
            .filter(|race| matches!(race.state, RaceState::Staging | RaceState::Running))
            .and_then(|race| {
                let mut timers: Vec<AdapterId> = race
                    .setup
                    .lineup
                    .iter()
                    .map(|entry| entry.adapter.clone())
                    .collect();
                // A timer that has to be told when to listen is told as an alternate
                // or a split gate too.
                if let Some(timing) = &race.setup.timing {
                    timers.extend(timing.other_timers().into_iter().cloned());
                }
                timers.sort();
                timers.dedup();
                Some(crate::events::RaceNow {
                    race: race.setup.race.clone(),
                    starts_at: race.started_at.or(race.tone_at)?,
                    timers,
                })
            });
        self.race_on
            .store(now.is_some(), std::sync::atomic::Ordering::Relaxed);
        if let Ok(mut held) = self.race_now.lock() {
            *held = now;
        }
    }

    fn append(&mut self, at: i64, event: Event) -> Result<(), ProtocolError> {
        self.append_quietly(at, event)?;
        self.changed.send_replace(self.state.applied);
        Ok(())
    }

    /// Append without waking the change feed.
    fn append_quietly(&mut self, at: i64, event: Event) -> Result<(), ProtocolError> {
        let offset = self.log.append(event.clone(), Some(at)).map_err(internal)?;
        self.state.apply(offset, Some(at), &event);
        self.note_race_on();
        Ok(())
    }

    /// Check commands in order, each against the state the ones before it would leave, and
    /// append the facts of all of them — or none, if any is refused.
    pub fn commands(&mut self, commands: Vec<Command>) -> Result<(), ProtocolError> {
        let mut scratch;
        let mut facts = Vec::new();
        // One command needs no scratch copy of the state.
        if let [only] = &commands[..] {
            for fact in self
                .state
                .check(only.clone(), self.now)
                .map_err(|refusal| self.refused(self.state, refusal))?
            {
                facts.push(self.with_timing(self.state, fact)?);
            }
        } else {
            scratch = self.state.clone();
            for command in commands {
                let checked = scratch
                    .check(command, self.now)
                    .map_err(|refusal| self.refused(&scratch, refusal))?;
                for fact in checked {
                    // Against the state the commands before it leave: a heat defined and
                    // started in one go is timed like any other.
                    let fact = self.with_timing(&scratch, fact)?;
                    scratch.apply(scratch.applied, Some(self.now), &fact);
                    facts.push(fact);
                }
            }
        }
        for fact in facts {
            self.append(self.now, fact)?;
        }
        Ok(())
    }

    /// A race that is being started is told which other timers time it: the alternates,
    /// split gates and speed traps of the event's timing, when the heat is timed by it
    /// (`docs/primitives.md` §12.1). The engine knows nothing of timers, so this is
    /// written into the fact here, once, as the race begins. The start at the tone
    /// carries it on from the countdown.
    fn with_timing(&self, state: &EventState, fact: Event) -> Result<Event, ProtocolError> {
        let stamped = |mut setup: gridfpv_events::RaceSetup| -> Result<_, ProtocolError> {
            if setup.timing.is_none() {
                // What only the Director can see is checked first: the event's primary is
                // still a timer, and has the seats the heat uses.
                if let Some(why) = crate::timing::start_trouble(self.registry, state, &setup) {
                    return Err(ProtocolError::new(ErrorCode::Refused, why));
                }
                setup.timing = crate::timing::race_timing_now(self.registry, state, &setup);
            }
            Ok(setup)
        };
        Ok(match fact {
            Event::RaceStarting { setup, tone_at } => Event::RaceStarting {
                setup: stamped(setup)?,
                tone_at,
            },
            // The start at the tone carries the countdown's setup on, already stamped.
            Event::RaceStarted { setup } => Event::RaceStarted {
                setup: stamped(setup)?,
            },
            other => other,
        })
    }

    /// Log an observation from a timer. A pass is stamped with the race it belongs to: the
    /// one running now, or one stopped a moment ago that the crossing was part of (see
    /// `EventState::race_for_pass`). Otherwise it belongs to no race.
    pub fn observe(&mut self, mut event: Event) -> Result<(), ProtocolError> {
        if let Event::Pass(pass) = &mut event {
            pass.race = self.state.race_for_pass(pass, self.now);
        }
        // Signal is logged for the marshal and shown on no live screen, so it does not
        // wake the change feed: a console must not reload once a second for it.
        if matches!(event, Event::SignalChunk(_)) {
            return self.append_quietly(self.now, event);
        }
        self.append(self.now, event)
    }

    pub(crate) fn outcome(&self) -> CommandOutcome {
        CommandOutcome {
            cursor: self.state.applied,
        }
    }
}

impl Session<'_> {
    /// A refusal as the sentence a director reads. The engine names things by id, because
    /// ids are all it has. A raw id must never reach a screen, so each quoted id is swapped
    /// here for its name: a race for "race N of ‹heat›", a phase for its label, a pilot for
    /// their callsign. `state` is the state the command was checked against.
    fn refused(&self, state: &EventState, refusal: impl std::fmt::Display) -> ProtocolError {
        let mut message = refusal.to_string();
        // An id appears as the engine's debug form, `RaceId("…")`, or as a bare `"…"`.
        let swap = |message: String, kind: &str, id: &str, name: &str| {
            message
                .replace(&format!("{kind}({id:?})"), name)
                .replace(&format!("{id:?}"), name)
        };
        let label = |phase: &PhaseId| {
            state.tree.get(phase).map_or_else(
                || "a phase that no longer exists".to_owned(),
                |def| def.label.clone(),
            )
        };
        // Races first: a race id contains its heat's id.
        for race in state.races.iter() {
            let number = state
                .races
                .of_heat(&race.setup.heat)
                .position(|other| other.setup.race == race.setup.race)
                .map_or(1, |index| index + 1);
            let name = format!("{number} of {}", label(&race.setup.heat));
            message = swap(message, "RaceId", &race.setup.race.0, &name);
        }
        // Longest ids first, so a phase is never swapped inside a longer id that holds it.
        let mut phases: Vec<&PhaseDef> = state.tree.iter().collect();
        phases.sort_by_key(|def| std::cmp::Reverse(def.id.0.len()));
        for def in phases {
            message = swap(message, "PhaseId", &def.id.0, &def.label);
        }
        for pilot in self.registry.pilots().list() {
            message = swap(message, "PilotId", &pilot.id.0, &pilot.callsign);
        }
        ProtocolError::new(ErrorCode::Refused, message)
    }
}

/// What a write answers: where the log is now. The snapshot at this cursor (or later)
/// shows the change.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct CommandOutcome {
    #[ts(type = "number")]
    pub cursor: u64,
}

/// `GET /events/{event_id}/state` — the competition snapshot. An open read.
pub async fn get_state(
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
) -> Result<Json<EventView>, ProtocolError> {
    let mut view = with_event(&registry, &event_id, |session| {
        Ok(EventView::build(session.state(), session.now))
    })?;
    // The log may still name a timer that has since been removed. Nobody is shown one.
    let known: Vec<AdapterId> = registry
        .timers()
        .records()
        .into_iter()
        .map(|timer| timer.id)
        .collect();
    view.timing = view
        .timing
        .map(|timing| crate::timing::known_only(&timing, &known));
    Ok(Json(view))
}

/// `POST /events/{event_id}/commands` — one [`Command`], RD-gated. Allowed: its facts are
/// logged and the new cursor returned. Not allowed: `Refused` (409) with the reason, and
/// nothing is logged.
pub async fn post_command(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    Json(command): Json<Command>,
) -> Result<Json<CommandOutcome>, ProtocolError> {
    // The event's pass window is the timer's to apply. Whenever it may have changed, or a
    // race is about to be flown, the timers are brought into step with it.
    let syncs = match &command {
        Command::Record(fact) => matches!(**fact, Event::LapRulesSet { .. }),
        Command::PutOnTimer { .. } | Command::StartRace { .. } => true,
        _ => false,
    };
    let outcome = with_event(&registry, &event_id, |session| {
        session.commands(vec![command])?;
        Ok(Json(session.outcome()))
    })?;
    if syncs && registry.active().is_some_and(|open| open.id == event_id) {
        crate::timers::spawn_pass_window_sync(&registry);
    }
    Ok(outcome)
}

/// A seat every heat of a generated bracket is flown on.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct PresetSeat {
    pub adapter: AdapterId,
    pub seat: SeatRef,
}

/// Single or double elimination.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub enum EliminationKind {
    Single,
    Double,
}

impl From<EliminationKind> for Elimination {
    fn from(kind: EliminationKind) -> Self {
        match kind {
            EliminationKind::Single => Elimination::Single,
            EliminationKind::Double => Elimination::Double,
        }
    }
}

/// What `POST /events/{id}/presets/bracket` takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct BracketRequest {
    /// The id for the bracket phase. Its rounds and heats get ids beneath it.
    pub id: PhaseId,
    /// The director's name for it.
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<PhaseId>,
    /// The class the phase is for, when the director picked one. Its results then count
    /// toward that class's standings, whatever pilots were picked in the end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub class: Option<gridfpv_events::ClassId>,
    /// The bracket's field, in seed order.
    pub field: Vec<FieldSlice>,
    /// Who starts on each seeded place, top seed first.
    pub entrants: Vec<SeatSource>,
    /// The seats every heat is flown on. How many there are is the heat size.
    pub seats: Vec<PresetSeat>,
    /// How many pilots move on from each heat (at most half of it).
    pub advance: u32,
    pub elimination: EliminationKind,
    pub format: Format,
    /// A different format for the final only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub final_format: Option<Format>,
}

/// What `POST /events/{id}/presets/mains` takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct MainsRequest {
    /// The id for the phase that holds every main.
    pub id: PhaseId,
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<PhaseId>,
    /// The phase the mains are seeded from (qualifying).
    pub seeded_from: PhaseId,
    /// How many pilots that phase ranks.
    pub pilots: u32,
    /// The names of the mains, best first. Left out: as many as the field needs, named
    /// "A-Main", "B-Main", and so on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub names: Option<Vec<String>>,
    /// How many pilots start in each main, bump-ups included.
    pub per_main: u32,
    /// How many pilots bump up from each main into the one above.
    pub bump: u32,
    pub seats: Vec<PresetSeat>,
    pub advance: u32,
    pub elimination: EliminationKind,
    pub format: Format,
    /// A different format for the top main's final only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub top_final_format: Option<Format>,
}

fn seats(seats: Vec<PresetSeat>) -> Vec<(AdapterId, SeatRef)> {
    seats.into_iter().map(|s| (s.adapter, s.seat)).collect()
}

/// "A-Main", "B-Main", … and past Z, "Main 27".
fn main_names(count: usize) -> Vec<String> {
    (0..count)
        .map(|index| match u8::try_from(index) {
            Ok(letter) if letter < 26 => format!("{}-Main", char::from(b'A' + letter)),
            _ => format!("Main {}", index + 1),
        })
        .collect()
}

/// Log generated phases, all or none.
fn define(session: &mut Session<'_>, defs: Vec<PhaseDef>) -> Result<(), ProtocolError> {
    session.commands(
        defs.into_iter()
            .map(|def| Command::Record(Box::new(Event::PhaseDefined { def })))
            .collect(),
    )
}

/// `POST /events/{event_id}/presets/bracket` — generate a bracket's phases, RD-gated.
pub async fn post_bracket(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    Json(body): Json<BracketRequest>,
) -> Result<Json<CommandOutcome>, ProtocolError> {
    let class = body.class.clone();
    let mut defs = presets::bracket(Bracket {
        id: body.id,
        label: body.label,
        parent: body.parent,
        field: body.field,
        entrants: body.entrants,
        seats: seats(body.seats),
        advance: body.advance,
        elimination: body.elimination.into(),
        format: body.format,
        final_format: body.final_format,
    })
    .map_err(|e| ProtocolError::new(ErrorCode::BadRequest, e.to_string()))?;
    // The first phase made is the bracket itself: it carries the class.
    if let Some(top) = defs.first_mut() {
        top.class = class;
    }
    with_event(&registry, &event_id, |session| {
        define(session, defs)?;
        Ok(Json(session.outcome()))
    })
}

/// `POST /events/{event_id}/presets/mains` — generate stacked mains, RD-gated.
pub async fn post_mains(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    Json(body): Json<MainsRequest>,
) -> Result<Json<CommandOutcome>, ProtocolError> {
    let names = body.names.unwrap_or_else(|| {
        main_names(presets::mains_needed(body.pilots, body.per_main, body.bump))
    });
    let defs = presets::mains(Mains {
        id: body.id,
        label: body.label,
        parent: body.parent,
        seeded_from: body.seeded_from,
        pilots: body.pilots,
        names,
        per_main: body.per_main,
        bump: body.bump,
        seats: seats(body.seats),
        advance: body.advance,
        elimination: body.elimination.into(),
        format: body.format,
        top_final_format: body.top_final_format,
    })
    .map_err(|e| ProtocolError::new(ErrorCode::BadRequest, e.to_string()))?;
    with_event(&registry, &event_id, |session| {
        define(session, defs)?;
        Ok(Json(session.outcome()))
    })
}

/// What `POST /events/{id}/presets/round-robin` takes.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RoundRobinRequest {
    /// The id for the round robin phase. Its rounds and heats get ids beneath it.
    pub id: PhaseId,
    /// The director's name for it.
    pub label: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<PhaseId>,
    /// The class the phase is for, when the director picked one. Its results then count
    /// toward that class's standings, whatever pilots were picked in the end.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub class: Option<gridfpv_events::ClassId>,
    /// The round robin's field, in seed order.
    pub field: Vec<FieldSlice>,
    /// Who flies, top seed first.
    pub entrants: Vec<SeatSource>,
    /// The seats a heat is flown on. How many there are is the most pilots in a heat.
    pub seats: Vec<PresetSeat>,
    /// How many rounds. Every pilot flies one heat in each.
    pub rounds: u32,
    /// The format for every heat. Its points table scores each race.
    pub format: Format,
    /// How the pilots are ranked across every heat. Left out: most points, then most
    /// wins, then best lap.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub ranking: Option<RankingRule>,
}

/// `POST /events/{event_id}/presets/round-robin` — generate a round robin, RD-gated.
pub async fn post_round_robin(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    Json(body): Json<RoundRobinRequest>,
) -> Result<Json<CommandOutcome>, ProtocolError> {
    let class = body.class.clone();
    let mut defs = presets::round_robin(RoundRobin {
        id: body.id,
        label: body.label,
        parent: body.parent,
        field: body.field,
        entrants: body.entrants,
        seats: seats(body.seats),
        rounds: body.rounds,
        format: body.format,
        ranking: body.ranking.unwrap_or_else(|| RankingRule {
            sort: vec![Measure::Points, Measure::Wins, Measure::BestLap],
        }),
    })
    .map_err(|e| ProtocolError::new(ErrorCode::BadRequest, e.to_string()))?;
    // The first phase made is the round robin itself: it carries the class.
    if let Some(top) = defs.first_mut() {
        top.class = class;
    }
    with_event(&registry, &event_id, |session| {
        define(session, defs)?;
        Ok(Json(session.outcome()))
    })
}

/// A gate crossing from outside the Director (`POST /events/{id}/passes`).
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct PassRequest {
    pub adapter: AdapterId,
    pub seat: SeatRef,
    /// When, on the timer's own clock.
    pub at: SourceTime,
}

/// `POST /events/{event_id}/passes` — log one gate crossing, RD-gated.
///
/// This is the door a timer's passes come in by: the pass is stamped with the race that is
/// running now. Until the timer adapters are wired back in it is used by tools and tests.
pub async fn post_pass(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    Json(body): Json<PassRequest>,
) -> Result<Json<CommandOutcome>, ProtocolError> {
    with_event(&registry, &event_id, |session| {
        session.observe(Event::Pass(Pass {
            adapter: body.adapter,
            seat: body.seat,
            at: body.at,
            sequence: None,
            gate: GateIndex::LAP,
            signal: None,
            race: None,
        }))?;
        Ok(Json(session.outcome()))
    })
}

/// Which race `GET /events/{id}/signal` is asked about. A race id holds characters a path
/// segment cannot, so it travels as a query value.
#[derive(Debug, Clone, Deserialize)]
pub struct SignalQuery {
    pub race: RaceId,
}

/// One seat's logged signal in a race.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SeatSignal {
    pub adapter: AdapterId,
    pub seat: SeatRef,
    /// For an **alternate** timer's signal: the lineup seat this one stands for (the
    /// primary's seat with the same number). Its trace is given on the primary's clock,
    /// so it lines up with the seat's crossings. Absent for a lineup seat's own signal.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub stands_for: Option<SeatRef>,
    /// The race's start on this timer's clock, where the timer's clock was measured. The
    /// trace, the crossings and this are all on that one clock.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub start_at: Option<SourceTime>,
    /// The trace, oldest first, in the chunks it was logged in (about a second each). Each
    /// chunk has its own start time; a gap in the signal is a gap between chunks.
    pub chunks: Vec<SignalChunk>,
    /// The enter and exit levels the timer was using, oldest first. The timer logs them
    /// when the race comes on and again whenever they move by more than a dB.
    pub thresholds: Vec<SignalThresholds>,
}

/// A race's logged signal (`GET /events/{id}/signal?race=…`). Seats are in lineup order,
/// then the same seats as each alternate timer heard them ([`SeatSignal::stands_for`]). A
/// timer that reports no signal gives seats with no chunks.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RaceSignal {
    pub race: RaceId,
    pub seats: Vec<SeatSignal>,
}

/// `GET /events/{event_id}/signal?race=…` — a race's logged signal. An open read.
///
/// The signal is read from the log on request and is not kept in memory: it is large, and
/// only a marshal reviewing a race needs it.
pub async fn get_signal(
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    axum::extract::Query(query): axum::extract::Query<SignalQuery>,
) -> Result<Json<RaceSignal>, ProtocolError> {
    with_event(&registry, &event_id, |session| {
        let state = session.state();
        let unknown =
            || ProtocolError::new(ErrorCode::UnknownScope, "There is no such race.".to_owned());
        let race = state.races.get(&query.race).ok_or_else(unknown)?;
        let (from, to) = state.race_log_range(&query.race).ok_or_else(unknown)?;
        let mut seats: Vec<SeatSignal> = race
            .setup
            .lineup
            .iter()
            .map(|entry| SeatSignal {
                adapter: entry.adapter.clone(),
                seat: entry.seat.clone(),
                start_at: state
                    .starts_on_timer
                    .get(&(query.race.clone(), entry.adapter.clone()))
                    .map(|(at, _)| *at),
                stands_for: None,
                chunks: Vec::new(),
                thresholds: Vec::new(),
            })
            .collect();
        // What each alternate heard on the same seats, moved onto the primary's clock:
        // the marshal lays it under the same crossings. An alternate whose clock was not
        // measured against the primary's for this race cannot be lined up, so it is left
        // out.
        let start_on = |timer: &AdapterId| {
            state
                .starts_on_timer
                .get(&(query.race.clone(), timer.clone()))
                .map(|(at, _)| *at)
        };
        let mut shift: std::collections::BTreeMap<AdapterId, i64> = Default::default();
        if let Some(timing) = &race.setup.timing
            && let Some(primary_start) = start_on(&timing.primary)
        {
            for source in &timing.alternates {
                let Some(their_start) = start_on(&source.adapter) else {
                    continue;
                };
                shift.insert(
                    source.adapter.clone(),
                    primary_start.micros - their_start.micros,
                );
                seats.extend(source.seats.iter().map(|pair| SeatSignal {
                    adapter: source.adapter.clone(),
                    seat: pair.theirs.clone(),
                    stands_for: Some(pair.seat.clone()),
                    start_at: Some(primary_start),
                    chunks: Vec::new(),
                    thresholds: Vec::new(),
                }));
            }
        }
        for stored in session.log.read_range(from, to).map_err(internal)? {
            match stored.event {
                Event::SignalChunk(mut chunk) => {
                    let Some(seat) = seats
                        .iter_mut()
                        .find(|s| s.adapter == chunk.adapter && s.seat == chunk.seat)
                    else {
                        continue;
                    };
                    if let Some(by) = shift.get(&chunk.adapter) {
                        chunk.from.micros += by;
                    }
                    seat.chunks.push(chunk);
                }
                Event::SignalThresholds(thresholds) => {
                    if let Some(seat) = seats
                        .iter_mut()
                        .find(|s| s.adapter == thresholds.adapter && s.seat == thresholds.seat)
                    {
                        seat.thresholds.push(thresholds);
                    }
                }
                _ => {}
            }
        }
        Ok(Json(RaceSignal {
            race: query.race.clone(),
            seats,
        }))
    })
}

/// `GET /events/{event_id}/changes` — server-sent events. An open read.
///
/// Sends a `cursor` event with the log's length on connect, then again each time it moves.
/// The feed also keeps time: it wakes when a countdown or a timed race falls due, so the
/// start and the stop are logged on time while anyone is listening. (When nobody is, they
/// are logged with the same timestamps the next time anyone looks.)
pub async fn get_changes(
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
) -> Result<Sse<impl Stream<Item = Result<SseEvent, Infallible>>>, ProtocolError> {
    let live = registry
        .live(&event_id)
        .ok_or_else(|| unknown_event(&event_id))?;
    let feed = Feed {
        registry,
        event_id,
        changes: live.changed.subscribe(),
        sent: None,
    };
    let stream = stream::unfold(feed, |mut feed| async move {
        let cursor = feed.next().await?;
        let event = SseEvent::default().event("cursor").data(cursor.to_string());
        Some((Ok(event), feed))
    });
    Ok(Sse::new(stream).keep_alive(KeepAlive::default()))
}

struct Feed {
    registry: EventRegistry,
    event_id: EventId,
    changes: watch::Receiver<u64>,
    /// The last cursor sent.
    sent: Option<u64>,
}

impl Feed {
    /// The next cursor to send, once it differs from the last. `None` ends the feed: the
    /// event is gone.
    async fn next(&mut self) -> Option<u64> {
        loop {
            // Catching up here is what logs a start or a stop that has fallen due.
            let (cursor, next_due) = with_event(&self.registry, &self.event_id, |session| {
                Ok((session.state().applied, session.state().next_due()))
            })
            .ok()?;
            if self.sent != Some(cursor) {
                self.sent = Some(cursor);
                return Some(cursor);
            }
            let until_due = next_due
                .map(|at| Duration::from_micros(u64::try_from(at - now_micros()).unwrap_or(0)));
            tokio::select! {
                changed = self.changes.changed() => changed.ok()?,
                () = sleep_until_due(until_due) => {}
            }
        }
    }
}

/// Sleep for `wait`, or for ever when nothing is due.
async fn sleep_until_due(wait: Option<Duration>) {
    match wait {
        Some(wait) => tokio::time::sleep(wait).await,
        None => std::future::pending().await,
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::app::router;
    use crate::events::CreateEventRequest;
    use crate::view::{RaceStateView, SeatWhoView};
    use axum::body::Body;
    use axum::http::{Request, StatusCode};
    use gridfpv_events::{
        CompletionRule, EndCondition, FirstLap, Measure, PilotId, RaceId, RaceRules, RankingRule,
    };
    use http_body_util::BodyExt;
    use serde_json::json;
    use tower::ServiceExt;

    const S: i64 = 1_000_000;

    fn new_event(registry: &EventRegistry) -> EventId {
        registry
            .create(&CreateEventRequest::named("Test Event"))
            .unwrap()
            .id
    }

    async fn send(
        registry: &EventRegistry,
        method: &str,
        uri: &str,
        body: Option<serde_json::Value>,
        token: Option<&str>,
    ) -> (StatusCode, serde_json::Value) {
        let mut builder = Request::builder().method(method).uri(uri);
        if let Some(token) = token {
            builder = builder.header("Authorization", format!("Bearer {token}"));
        }
        let body = match body {
            Some(json) => {
                builder = builder.header("Content-Type", "application/json");
                Body::from(json.to_string())
            }
            None => Body::empty(),
        };
        let response = router(registry.clone())
            .oneshot(builder.body(body).unwrap())
            .await
            .unwrap();
        let status = response.status();
        let bytes = response.into_body().collect().await.unwrap().to_bytes();
        let value = serde_json::from_slice(&bytes).unwrap_or(serde_json::Value::Null);
        (status, value)
    }

    async fn command(registry: &EventRegistry, event: &EventId, command: Command) -> StatusCode {
        let body = serde_json::to_value(command).unwrap();
        send(
            registry,
            "POST",
            &format!("/events/{}/commands", event.0),
            Some(body),
            None,
        )
        .await
        .0
    }

    async fn state(registry: &EventRegistry, event: &EventId) -> EventView {
        let (status, body) = send(
            registry,
            "GET",
            &format!("/events/{}/state", event.0),
            None,
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        serde_json::from_value(body).unwrap()
    }

    fn format(staging_micros: i64) -> Format {
        Format {
            name: "First to 1".into(),
            race: RaceRules {
                lap_reset_micros: None,
                end: EndCondition::FirstToLaps(1),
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

    /// Four pilots in one bracket with four seats: a single final heat, "finals/final/heat-1".
    fn bracket_request(staging_micros: i64) -> serde_json::Value {
        let pilots: Vec<PilotId> = ["ana", "ben", "cat", "dee"]
            .iter()
            .map(|name| PilotId((*name).into()))
            .collect();
        serde_json::to_value(BracketRequest {
            id: PhaseId("finals".into()),
            label: "Finals".into(),
            parent: None,
            class: None,
            field: vec![FieldSlice::Imported(pilots.clone())],
            entrants: pilots.into_iter().map(SeatSource::Pilot).collect(),
            seats: (0..4)
                .map(|i| PresetSeat {
                    adapter: AdapterId("oft".into()),
                    seat: SeatRef(format!("seat-{i}")),
                })
                .collect(),
            advance: 2,
            elimination: EliminationKind::Double,
            format: format(staging_micros),
            final_format: None,
        })
        .unwrap()
    }

    async fn with_bracket(staging_micros: i64) -> (EventRegistry, EventId) {
        let registry = EventRegistry::new(None).unwrap();
        let event = new_event(&registry);
        let (status, _) = send(
            &registry,
            "POST",
            &format!("/events/{}/presets/bracket", event.0),
            Some(bracket_request(staging_micros)),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        (registry, event)
    }

    async fn pass(registry: &EventRegistry, event: &EventId, seat: &str, at: i64) {
        let (status, _) = send(
            registry,
            "POST",
            &format!("/events/{}/passes", event.0),
            Some(json!({ "adapter": "oft", "seat": seat, "at": at })),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
    }

    #[tokio::test]
    async fn a_heat_is_raced_start_to_save_over_http_and_the_snapshot_shows_it() {
        let (registry, event) = with_bracket(0).await;
        let heat = PhaseId("finals/final/heat-1".into());
        let before = state(&registry, &event).await;
        // The bracket, its final (a phase), and the final's one heat.
        assert_eq!(before.phases.len(), 3);
        assert_eq!(before.phases[2].lineup.len(), 4);
        assert_eq!(
            before.phases[2].lineup[0].who,
            SeatWhoView::Pilot(PilotId("ana".into()))
        );
        assert_eq!(before.current_race, None);

        assert_eq!(
            command(&registry, &event, Command::StartRace { heat: heat.clone() }).await,
            StatusCode::OK
        );
        let race = RaceId("finals/final/heat-1#1".into());
        // Dee (seat 3) flies the lap fastest; Ana never crosses.
        for (seat, at) in [("seat-1", 0), ("seat-2", 0), ("seat-3", 0)] {
            pass(&registry, &event, seat, at).await;
        }
        for (seat, at) in [("seat-3", 9 * S), ("seat-1", 10 * S), ("seat-2", 11 * S)] {
            pass(&registry, &event, seat, at).await;
        }
        let running = state(&registry, &event).await;
        assert_eq!(running.current_race, Some(race.clone()));
        assert_eq!(running.races[0].state, RaceStateView::Running);
        assert!(running.races[0].started_at.is_some());
        assert_eq!(running.races[0].seats[3].finish, Some(1));
        assert_eq!(running.races[0].seats[3].laps.len(), 1);
        assert_eq!(running.races[0].seats[3].laps[0].micros, 9 * S);
        assert_eq!(running.races[0].seats[0].finish, Some(4));

        assert_eq!(
            command(&registry, &event, Command::StopRace { race: race.clone() }).await,
            StatusCode::OK
        );
        assert_eq!(
            command(
                &registry,
                &event,
                Command::SaveRace {
                    race,
                    needs_marshal: false,
                    note: None
                }
            )
            .await,
            StatusCode::OK
        );
        let after = state(&registry, &event).await;
        assert_eq!(after.current_race, None);
        assert!(after.phases.iter().all(|phase| phase.complete));
        let order: Vec<&str> = after.phases[0]
            .ranking
            .iter()
            .map(|placed| placed.pilot.0.as_str())
            .collect();
        assert_eq!(order, vec!["dee", "ben", "cat", "ana"]);
        assert!(!after.phases[0].ranking[3].flew);
        assert!(after.cursor > before.cursor);
    }

    #[tokio::test]
    async fn a_refused_command_is_a_409_with_the_reason_and_logs_nothing() {
        let (registry, event) = with_bracket(0).await;
        let before = state(&registry, &event).await.cursor;
        let (status, body) = send(
            &registry,
            "POST",
            &format!("/events/{}/commands", event.0),
            Some(json!({ "StopRace": { "race": "nope" } })),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        let error: ProtocolError = serde_json::from_value(body).unwrap();
        assert_eq!(error.code, ErrorCode::Refused);
        assert!(error.message.contains("no race"), "{}", error.message);
        assert_eq!(state(&registry, &event).await.cursor, before);
    }

    #[tokio::test]
    async fn a_bracket_made_for_a_class_counts_toward_that_class_by_itself() {
        let registry = EventRegistry::new(None).unwrap();
        let event = new_event(&registry);
        let command = |body: serde_json::Value| {
            let registry = registry.clone();
            let event = event.clone();
            async move {
                let (status, raw) = send(
                    &registry,
                    "POST",
                    &format!("/events/{}/commands", event.0),
                    Some(body),
                    None,
                )
                .await;
                assert_eq!(status, StatusCode::OK, "{raw}");
            }
        };
        command(json!({"Record": {"RosterSet": {
            "class": "open", "pilots": ["ana", "ben", "cat", "dee"]
        }}}))
        .await;
        // Nothing is for the class yet.
        let view = state(&registry, &event).await;
        assert!(view.rosters[0].phases.is_empty());
        assert!(view.rosters[0].counted_phases.is_empty());

        // A bracket of pilots picked by hand, said to be for the class.
        let mut request = bracket_request(0);
        request["class"] = json!("open");
        let (status, _) = send(
            &registry,
            "POST",
            &format!("/events/{}/presets/bracket", event.0),
            Some(request),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let view = state(&registry, &event).await;
        // The bracket carries the class; its rounds and heats do not need to.
        let finals = view
            .phases
            .iter()
            .find(|phase| phase.def.id.0 == "finals")
            .unwrap();
        assert_eq!(
            finals.def.class.as_ref().map(|c| c.0.as_str()),
            Some("open")
        );
        assert!(
            view.phases
                .iter()
                .filter(|phase| phase.def.id.0 != "finals")
                .all(|phase| phase.def.class.is_none())
        );
        // It counts, as one phase, with nothing set by hand.
        let roster = &view.rosters[0];
        assert_eq!(roster.counted_phases, vec![PhaseId("finals".into())]);
        assert_eq!(roster.phases.len(), 1);
        assert!(roster.phases[0].counts);

        // The director says it does not count, and it is left out but still listed.
        command(json!({"Record": {"PhaseCounts": {"phase": "finals", "counts": false}}})).await;
        let view = state(&registry, &event).await;
        assert!(view.rosters[0].counted_phases.is_empty());
        assert_eq!(view.rosters[0].phases.len(), 1);
        assert!(!view.rosters[0].phases[0].counts);
        // A phase that is not there cannot be said to count or not.
        let (status, _) = send(
            &registry,
            "POST",
            &format!("/events/{}/commands", event.0),
            Some(json!({"Record": {"PhaseCounts": {"phase": "nope", "counts": false}}})),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);

        // The same bracket with no class said is for no class: it names its pilots.
        let other = EventRegistry::new(None).unwrap();
        let other_event = new_event(&other);
        let (status, _) = send(
            &other,
            "POST",
            &format!("/events/{}/commands", other_event.0),
            Some(json!({"Record": {"RosterSet": {"class": "open", "pilots": ["ana"]}}})),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let (status, _) = send(
            &other,
            "POST",
            &format!("/events/{}/presets/bracket", other_event.0),
            Some(bracket_request(0)),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            state(&other, &other_event).await.rosters[0]
                .phases
                .is_empty()
        );
    }

    #[tokio::test]
    async fn a_preset_is_all_or_nothing() {
        let registry = EventRegistry::new(None).unwrap();
        let event = new_event(&registry);
        let mut request = bracket_request(0);
        request["parent"] = json!("no-such-phase");
        let (status, _) = send(
            &registry,
            "POST",
            &format!("/events/{}/presets/bracket", event.0),
            Some(request),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(state(&registry, &event).await.phases.is_empty());

        // A shape that cannot work is a bad request, not a refusal.
        let mut request = bracket_request(0);
        request["advance"] = json!(3);
        let (status, _) = send(
            &registry,
            "POST",
            &format!("/events/{}/presets/bracket", event.0),
            Some(request),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
    }

    #[tokio::test]
    async fn mains_are_named_for_the_field_when_no_names_are_given() {
        let (registry, event) = with_bracket(0).await;
        let request = serde_json::to_value(MainsRequest {
            id: PhaseId("mains".into()),
            label: "Mains".into(),
            parent: None,
            seeded_from: PhaseId("finals".into()),
            pilots: 20,
            names: None,
            per_main: 8,
            bump: 2,
            seats: (0..4)
                .map(|i| PresetSeat {
                    adapter: AdapterId("oft".into()),
                    seat: SeatRef(format!("seat-{i}")),
                })
                .collect(),
            advance: 2,
            elimination: EliminationKind::Double,
            format: format(0),
            top_final_format: None,
        })
        .unwrap();
        let (status, _) = send(
            &registry,
            "POST",
            &format!("/events/{}/presets/mains", event.0),
            Some(request),
            None,
        )
        .await;
        assert_eq!(status, StatusCode::OK);
        let view = state(&registry, &event).await;
        let labels: Vec<&str> = view
            .phases
            .iter()
            .filter(|phase| phase.def.parent == Some(PhaseId("mains".into())))
            .map(|phase| phase.def.label.as_str())
            .collect();
        assert_eq!(labels, vec!["A-Main", "B-Main", "C-Main"]);
    }

    #[tokio::test]
    async fn a_round_robin_is_generated_whole_and_ranks_by_points_unless_told_otherwise() {
        let registry = EventRegistry::new(None).unwrap();
        let event = new_event(&registry);
        let pilots: Vec<PilotId> = ["ana", "ben", "cat", "dee", "eve", "fin"]
            .iter()
            .map(|name| PilotId((*name).into()))
            .collect();
        let mut request = serde_json::to_value(RoundRobinRequest {
            id: PhaseId("robin".into()),
            label: "Round Robin".into(),
            parent: None,
            class: None,
            field: vec![FieldSlice::Imported(pilots.clone())],
            entrants: pilots.into_iter().map(SeatSource::Pilot).collect(),
            seats: (0..3)
                .map(|i| PresetSeat {
                    adapter: AdapterId("oft".into()),
                    seat: SeatRef(format!("seat-{i}")),
                })
                .collect(),
            rounds: 3,
            format: format(0),
            ranking: None,
        })
        .unwrap();
        let uri = format!("/events/{}/presets/round-robin", event.0);
        let (status, _) = send(&registry, "POST", &uri, Some(request.clone()), None).await;
        assert_eq!(status, StatusCode::OK);
        let view = state(&registry, &event).await;
        let robin = &view.phases[0];
        assert_eq!(robin.def.display_hint.as_deref(), Some("round-robin"));
        assert_eq!(
            robin.def.kind,
            gridfpv_events::PhaseKind::Group {
                field: vec![FieldSlice::Imported(
                    ["ana", "ben", "cat", "dee", "eve", "fin"]
                        .iter()
                        .map(|name| PilotId((*name).into()))
                        .collect()
                )],
                combine: gridfpv_events::CombineRule::Measures(RankingRule {
                    sort: vec![Measure::Points, Measure::Wins, Measure::BestLap],
                }),
            }
        );
        // Three rounds, each a phase holding two heats of three.
        let rounds: Vec<&str> = view
            .phases
            .iter()
            .filter(|phase| phase.def.parent == Some(PhaseId("robin".into())))
            .map(|phase| phase.def.label.as_str())
            .collect();
        assert_eq!(rounds, vec!["Round 1", "Round 2", "Round 3"]);
        assert_eq!(view.phases.len(), 1 + 3 + 6);
        // Every heat can be flown from the start.
        assert_eq!(view.queue.len(), 6);

        // A shape that cannot work is a bad request, and nothing is logged.
        request["id"] = json!("robin-2");
        request["rounds"] = json!(0);
        let (status, body) = send(&registry, "POST", &uri, Some(request), None).await;
        assert_eq!(status, StatusCode::BAD_REQUEST);
        assert!(body.to_string().contains("at least one round"), "{body}");
        assert_eq!(state(&registry, &event).await.phases.len(), 10);
    }

    #[tokio::test]
    async fn a_pilot_marked_out_shows_on_the_race_and_can_be_put_back_in() {
        let (registry, event) = with_bracket(0).await;
        let uri = format!("/events/{}/commands", event.0);
        let start = json!({ "StartRace": { "heat": "finals/final/heat-1" } });
        let (status, _) = send(&registry, "POST", &uri, Some(start), None).await;
        assert_eq!(status, StatusCode::OK);
        let race = state(&registry, &event).await.races[0].race.clone();
        let out_of = |view: &EventView| -> Vec<(String, bool)> {
            view.races[0]
                .seats
                .iter()
                .map(|seat| (seat.pilot.clone().unwrap().0, seat.out))
                .collect()
        };

        let mark = json!({ "Record": { "PilotOut": { "race": race.0, "pilot": "ben" } } });
        let (status, _) = send(&registry, "POST", &uri, Some(mark.clone()), None).await;
        assert_eq!(status, StatusCode::OK);
        let view = state(&registry, &event).await;
        assert!(out_of(&view).contains(&("ben".into(), true)));
        assert_eq!(out_of(&view).iter().filter(|(_, out)| *out).count(), 1);

        // Marking the same pilot out twice is refused, in a sentence.
        let (status, body) = send(&registry, "POST", &uri, Some(mark), None).await;
        assert_eq!(status, StatusCode::CONFLICT);
        assert!(body.to_string().contains("already out"), "{body}");

        let back = json!({ "Record": { "PilotBackIn": { "race": race.0, "pilot": "ben" } } });
        let (status, _) = send(&registry, "POST", &uri, Some(back), None).await;
        assert_eq!(status, StatusCode::OK);
        assert!(
            out_of(&state(&registry, &event).await)
                .iter()
                .all(|(_, out)| !out)
        );
    }

    #[tokio::test]
    async fn writes_need_the_rd_token_and_reads_do_not() {
        let (registry, event) = with_bracket(0).await;
        let token = registry.tokens().issue_rd_token();
        let start = json!({ "StartRace": { "heat": "finals/final/heat-1" } });
        let uri = format!("/events/{}/commands", event.0);
        let (status, _) = send(&registry, "POST", &uri, Some(start.clone()), None).await;
        assert_eq!(status, StatusCode::UNAUTHORIZED);
        let (status, _) = send(&registry, "POST", &uri, Some(start), Some(&token)).await;
        assert_eq!(status, StatusCode::OK);
        // The snapshot is an open read.
        assert_eq!(state(&registry, &event).await.races.len(), 1);
    }

    #[tokio::test]
    async fn an_unknown_event_is_a_404_on_every_route() {
        let registry = EventRegistry::new(None).unwrap();
        for (method, uri, body) in [
            ("GET", "/events/nope/state", None),
            ("GET", "/events/nope/changes", None),
            (
                "POST",
                "/events/nope/commands",
                Some(json!({ "StartRace": { "heat": "h" } })),
            ),
            (
                "POST",
                "/events/nope/presets/bracket",
                Some(bracket_request(0)),
            ),
        ] {
            let (status, _) = send(&registry, method, uri, body, None).await;
            assert_eq!(status, StatusCode::NOT_FOUND, "{method} {uri}");
        }
    }

    #[tokio::test]
    async fn the_competition_is_rebuilt_from_the_log_after_a_restart() {
        let dir = std::env::temp_dir().join(format!(
            "gridfpv-control-restart-{}-{}",
            std::process::id(),
            now_micros()
        ));
        std::fs::create_dir_all(&dir).unwrap();
        let before = {
            let registry = EventRegistry::new(Some(dir.clone())).unwrap();
            let event = new_event(&registry);
            let (status, _) = send(
                &registry,
                "POST",
                &format!("/events/{}/presets/bracket", event.0),
                Some(bracket_request(0)),
                None,
            )
            .await;
            assert_eq!(status, StatusCode::OK);
            command(
                &registry,
                &event,
                Command::StartRace {
                    heat: PhaseId("finals/final/heat-1".into()),
                },
            )
            .await;
            pass(&registry, &event, "seat-0", 0).await;
            (event.clone(), state(&registry, &event).await)
        };
        let registry = EventRegistry::new(Some(dir.clone())).unwrap();
        let mut after = state(&registry, &before.0).await;
        after.now = before.1.now;
        assert_eq!(after, before.1);
        drop(registry);
        let _ = std::fs::remove_dir_all(&dir);
    }

    fn feed(registry: &EventRegistry, event: &EventId) -> Feed {
        Feed {
            registry: registry.clone(),
            event_id: event.clone(),
            changes: registry.live(event).unwrap().changed.subscribe(),
            sent: None,
        }
    }

    #[tokio::test]
    async fn the_change_feed_sends_the_cursor_on_connect_and_each_time_it_moves() {
        let (registry, event) = with_bracket(0).await;
        let mut feed = feed(&registry, &event);
        let first = feed.next().await.unwrap();
        assert_eq!(first, state(&registry, &event).await.cursor);

        let waiting = tokio::spawn(async move { feed.next().await });
        command(
            &registry,
            &event,
            Command::StartRace {
                heat: PhaseId("finals/final/heat-1".into()),
            },
        )
        .await;
        let second = tokio::time::timeout(Duration::from_secs(5), waiting)
            .await
            .expect("the feed did not wake")
            .unwrap()
            .unwrap();
        assert_eq!(second, first + 1);
    }

    #[tokio::test]
    async fn the_change_feed_logs_the_start_when_the_countdown_ends() {
        // A 50 ms countdown.
        let (registry, event) = with_bracket(50_000).await;
        command(
            &registry,
            &event,
            Command::StartRace {
                heat: PhaseId("finals/final/heat-1".into()),
            },
        )
        .await;
        let mut feed = feed(&registry, &event);
        let staged = feed.next().await.unwrap();
        // Nothing else happens; the feed wakes by itself at the tone.
        let started = tokio::time::timeout(Duration::from_secs(5), feed.next())
            .await
            .expect("the feed did not wake at the tone")
            .unwrap();
        assert_eq!(started, staged + 1);
        let view = state(&registry, &event).await;
        assert_eq!(view.races[0].state, RaceStateView::Running);
        // Logged at the tone itself, not at the moment the feed woke.
        assert_eq!(view.races[0].started_at, view.races[0].tone_at);
    }

    #[tokio::test]
    async fn the_change_feed_ends_when_its_event_is_deleted() {
        let (registry, event) = with_bracket(0).await;
        let mut feed = feed(&registry, &event);
        feed.next().await.unwrap();
        registry.delete(&event).unwrap();
        let ended = tokio::time::timeout(Duration::from_secs(5), feed.next())
            .await
            .expect("the feed did not end");
        assert_eq!(ended, None);
    }

    #[tokio::test]
    async fn a_refusal_names_things_by_their_names_never_by_id() {
        let (registry, event) = with_bracket(0).await;
        let heat = PhaseId("finals/final/heat-1".into());
        command(&registry, &event, Command::StartRace { heat: heat.clone() }).await;
        let refuse = |body: serde_json::Value| {
            let registry = registry.clone();
            let uri = format!("/events/{}/commands", event.0);
            async move {
                let (status, body) = send(&registry, "POST", &uri, Some(body), None).await;
                assert_eq!(status, StatusCode::CONFLICT);
                serde_json::from_value::<ProtocolError>(body)
                    .unwrap()
                    .message
            }
        };
        // Saving a race that is still running.
        let message = refuse(json!({ "SaveRace": { "race": "finals/final/heat-1#1" } })).await;
        assert_eq!(message, "cannot save race 1 of Final while it is Running");
        // Starting again while it runs.
        let message = refuse(json!({ "StartRace": { "heat": "finals/final/heat-1" } })).await;
        assert!(message.contains("race 1 of Final"), "{message}");
        assert!(!message.contains("finals"), "{message}");
        assert!(!message.contains('#'), "{message}");
    }

    #[tokio::test]
    async fn a_races_logged_signal_is_read_back_and_kept_apart_from_the_next_race() {
        use gridfpv_events::{SignalChunk, SignalThresholds, SignalUnit};
        let (registry, event) = with_bracket(0).await;
        let heat = PhaseId("finals/final/heat-1".into());
        let chunk = |from: i64, level: i32| {
            Event::SignalChunk(SignalChunk {
                adapter: AdapterId("oft".into()),
                seat: SeatRef("seat-0".into()),
                from: SourceTime::from_micros(from),
                period_micros: 1000,
                levels: vec![level; 100],
                unit: SignalUnit::TenthsDb,
                noise_floor: Some(-900),
            })
        };
        let observe = |events: Vec<Event>| {
            with_event(&registry, &event, |session| {
                for event in events {
                    session.observe(event)?;
                }
                Ok(())
            })
            .unwrap();
        };
        let cursor_before = state(&registry, &event).await.cursor;
        command(&registry, &event, Command::StartRace { heat: heat.clone() }).await;
        observe(vec![
            Event::SignalThresholds(SignalThresholds {
                adapter: AdapterId("oft".into()),
                seat: SeatRef("seat-0".into()),
                enter: -750,
                exit: -800,
                unit: SignalUnit::TenthsDb,
            }),
            chunk(0, -900),
            chunk(100_000, -700),
            // 100 ms are missing before this one.
            chunk(300_000, -900),
        ]);
        let first = RaceId("finals/final/heat-1#1".into());
        command(
            &registry,
            &event,
            Command::DiscardRace {
                race: first.clone(),
                reason: None,
                note: None,
            },
        )
        .await;
        command(&registry, &event, Command::StartRace { heat }).await;
        observe(vec![chunk(9_000_000, -850)]);

        let read = |race: &str| {
            let registry = registry.clone();
            let uri = format!(
                "/events/{}/signal?race={}",
                event.0,
                race.replace('/', "%2F").replace('#', "%23")
            );
            async move { send(&registry, "GET", &uri, None, None).await }
        };
        let (status, body) = read("finals/final/heat-1#1").await;
        assert_eq!(status, StatusCode::OK);
        let signal: RaceSignal = serde_json::from_value(body).unwrap();
        // Four seats in the lineup; only seat 0 has signal.
        assert_eq!(signal.seats.len(), 4);
        let seat = &signal.seats[0];
        // The chunks come back as they were logged, each with its own start.
        assert_eq!(seat.chunks.len(), 3);
        assert_eq!(seat.chunks[0].levels[99], -900);
        assert_eq!(seat.chunks[1].levels[0], -700);
        assert_eq!(seat.chunks[2].from, SourceTime::from_micros(300_000));
        assert_eq!(seat.thresholds.len(), 1);
        assert_eq!(seat.thresholds[0].enter, -750);
        assert!(signal.seats[1].chunks.is_empty());

        // The second race has only its own signal.
        let (_, body) = read("finals/final/heat-1#2").await;
        let signal: RaceSignal = serde_json::from_value(body).unwrap();
        assert_eq!(signal.seats[0].chunks.len(), 1);
        assert_eq!(
            signal.seats[0].chunks[0].from,
            SourceTime::from_micros(9_000_000)
        );

        let (status, _) = read("no-such-race").await;
        assert_eq!(status, StatusCode::NOT_FOUND);
        // Signal moved the log on, but did not wake the change feed for each chunk: the
        // feed's cursor is the one sent with the last race fact.
        let live = registry.live(&event).unwrap();
        assert!(*live.changed.borrow() > cursor_before);
        assert!(*live.changed.borrow() < state(&registry, &event).await.cursor);
    }
}

//! Timing profiles: which timer does what (`docs/primitives.md` §12.1).
//!
//! With several timers, each has a part to play. A **timing profile** is a saved answer:
//!
//! - the **primary**: the timer at the start/finish. It is the default timer of a new
//!   heat, and lap times are on its clock.
//! - its **alternates**: other timers at the start/finish, first choice first. A pass the
//!   primary missed counts from an alternate.
//! - the **split gates** round the course, in order, each with the timers at it.
//! - the **speed traps**: two gates and the distance between them.
//!
//! Profiles are saved like seat profiles and formats are. A profile names timers and
//! nothing else: it does not care what kind a timer is.
//!
//! **An event owns its timing** ([`gridfpv_events::EventTiming`], in the event's own log).
//! It is a copy: loaded from a saved profile or made from one timer, then changed in the
//! event without touching the profile. A new event starts with a copy of the profile
//! marked as the one for new events. The saved profiles are templates and time nothing.
//!
//! A heat is timed by the event's timing, or by one timer alone. A race is not read
//! through either: when a race starts, the timers that time it are written into the race
//! ([`gridfpv_events::RaceTiming`]), so a race is always read with the timers it was
//! flown on, whatever the event's timing says later.
//!
//! | route | what |
//! |-------|------|
//! | `GET /timing` | every profile, and which is in use |
//! | `POST /timing/profiles` | save a new one |
//! | `PUT /timing/profiles/{id}`, `DELETE …` | change or remove one |
//! | `PUT /timing/active` | choose the one new events start with, or none |
//! | `PUT /events/{id}/timing` | set the event's own timing |

use std::collections::BTreeSet;

use axum::Json;
use axum::extract::{Path, State};
use axum::http::StatusCode;
use gridfpv_events::{
    AdapterId, Command, Event, EventTiming, GateIndex, LineupEntry, PhaseKind, RaceSetup,
    RaceTiming, SeatPair, SeatRef, SpeedTrap, SplitGate, TimingSource,
};
pub use gridfpv_events::{ProfileSplit, SpeedUnit};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

use crate::auth::ControlAuth;
use crate::error::ProtocolError;
use crate::events::{EventId, EventRegistry};
use crate::library::LibraryError;
use crate::timers::TimerView;

/// File name of the saved timing profiles under the data directory.
pub const TIMING_FILE: &str = "timing.json";

/// The longest stretch a speed trap may have: ten kilometres, in millimetres.
pub const MAX_TRAP_MM: u32 = 10_000_000;

/// What a profile holds: its name and every timer's part.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct TimingProfileRequest {
    pub name: String,
    /// The timer at the start/finish. Absent while none is chosen.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub primary: Option<AdapterId>,
    /// Other timers at the start/finish, first choice first.
    #[serde(default)]
    pub alternates: Vec<AdapterId>,
    /// The split gates, in the order a pilot meets them after the start/finish.
    #[serde(default)]
    pub splits: Vec<ProfileSplit>,
    /// The speed traps. A gate is named by its number: `0` is the start/finish and `n`
    /// is the nth split gate.
    #[serde(default)]
    pub traps: Vec<SpeedTrap>,
    #[serde(default)]
    pub speed_unit: SpeedUnit,
}

/// A saved timing profile.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct TimingProfile {
    /// A handle for the profile. Never shown.
    pub id: String,
    #[serde(flatten)]
    pub timing: TimingProfileRequest,
}

/// Every timing profile, and the one new events start with.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct TimingProfiles {
    /// The profile a new event starts with a copy of. Absent when none is: a new event
    /// then starts with no timing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub active: Option<String>,
    /// The profiles, in the order they were saved.
    #[serde(default)]
    pub profiles: Vec<TimingProfile>,
}

impl TimingProfiles {
    /// The profile new events start with, if there is one.
    pub fn in_use(&self) -> Option<&TimingProfile> {
        let active = self.active.as_ref()?;
        self.profiles.iter().find(|profile| &profile.id == active)
    }
}

/// Which profile to use: `PUT /timing/active`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct ActiveTimingRequest {
    /// The profile's handle, or absent for none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub profile: Option<String>,
}

impl TimingProfileRequest {
    /// The profile's parts as an event's timing: a copy for the event to own.
    pub fn parts(&self) -> EventTiming {
        EventTiming {
            primary: self.primary.clone(),
            alternates: self.alternates.clone(),
            splits: self.splits.clone(),
            traps: self.traps.clone(),
            speed_unit: self.speed_unit,
            seats: Vec::new(),
        }
    }

    /// An event's timing as a profile's parts, under a name.
    pub fn of(name: &str, timing: &EventTiming) -> Self {
        Self {
            name: name.to_owned(),
            primary: timing.primary.clone(),
            alternates: timing.alternates.clone(),
            splits: timing.splits.clone(),
            traps: timing.traps.clone(),
            speed_unit: timing.speed_unit,
        }
    }

    /// Every timer the profile names, the primary first.
    pub fn timers(&self) -> Vec<&AdapterId> {
        self.primary
            .iter()
            .chain(&self.alternates)
            .chain(self.splits.iter().flat_map(|split| &split.timers))
            .collect()
    }

    /// The timers whose channels follow the primary's: every one but the primary.
    pub fn followers(&self) -> Vec<&AdapterId> {
        self.timers()
            .into_iter()
            .skip(usize::from(self.primary.is_some()))
            .collect()
    }

    /// Take a timer out of every part. A split gate left with no timer goes too, and so
    /// does any trap that named it; the traps after it are renumbered.
    pub fn forget(&mut self, timer: &AdapterId) {
        if self.primary.as_ref() == Some(timer) {
            // The first alternate steps up: it is at the same gate.
            self.primary = (!self.alternates.is_empty()).then(|| self.alternates.remove(0));
        }
        self.alternates.retain(|alternate| alternate != timer);
        for split in &mut self.splits {
            split.timers.retain(|at| at != timer);
        }
        let mut gate = 0;
        while gate < self.splits.len() {
            if self.splits[gate].timers.is_empty() {
                self.splits.remove(gate);
                let number = gate as u32 + 1;
                self.traps
                    .retain(|trap| trap.from != number && trap.to != number);
                for trap in &mut self.traps {
                    if trap.from > number {
                        trap.from -= 1;
                    }
                    if trap.to > number {
                        trap.to -= 1;
                    }
                }
            } else {
                gate += 1;
            }
        }
        if self.primary.is_none() {
            // Nothing is at the start/finish, so nothing can be measured from it.
            self.splits.clear();
            self.traps.clear();
        }
    }

    /// Tidy a profile as a person typed it and check it holds together. `known` is every
    /// timer in the directory.
    pub fn checked(mut self, known: &[AdapterId]) -> Result<Self, LibraryError> {
        let bad = |why: &str| Err(LibraryError::BadTiming(why.to_owned()));
        self.name = self.name.trim().to_owned();
        if self.name.is_empty() {
            return Err(LibraryError::NoName);
        }
        for (index, split) in self.splits.iter_mut().enumerate() {
            split.name = split.name.trim().to_owned();
            if split.name.is_empty() {
                split.name = format!("Split {}", index + 1);
            }
            if split.timers.is_empty() {
                return bad("A split gate needs a timer.");
            }
        }
        let names: BTreeSet<String> = self
            .splits
            .iter()
            .map(|split| split.name.to_lowercase())
            .collect();
        if names.len() != self.splits.len() {
            return bad("Two split gates have the same name.");
        }
        if self.primary.is_none() && (!self.alternates.is_empty() || !self.splits.is_empty()) {
            return bad("Choose the primary timer first.");
        }
        let timers = self.timers();
        let once: BTreeSet<&AdapterId> = timers.iter().copied().collect();
        if once.len() != timers.len() {
            return bad("A timer can have one part only.");
        }
        if timers.iter().any(|timer| !known.contains(timer)) {
            return bad("A timer in this profile is not on the Timers page.");
        }
        let gates = self.splits.len() as u32;
        for (index, trap) in self.traps.iter_mut().enumerate() {
            trap.name = trap.name.trim().to_owned();
            if trap.name.is_empty() {
                trap.name = format!("Speed {}", index + 1);
            }
            if trap.from > gates || trap.to > gates {
                return bad("A speed trap names a gate that is not there.");
            }
            if trap.from == trap.to {
                return bad("A speed trap needs two different gates.");
            }
            // The second gate must come later in the lap. The start/finish can be either
            // end: it starts the lap and it ends it.
            if trap.to != 0 && trap.from > trap.to {
                return bad("A speed trap's second gate must come after its first.");
            }
            if trap.distance_mm == 0 {
                return bad("A speed trap needs a distance.");
            }
            if trap.distance_mm > MAX_TRAP_MM {
                return bad("A speed trap can be 10 km long at most.");
            }
        }
        Ok(self)
    }
}

/// A seat's number on its timer, counted from 1: how a seat on one timer is matched to
/// the same seat on another (`docs/primitives.md` §12.1: seat 2 is seat 2 on every timer).
///
/// A handle that is a number counted from 0 (an OFT seat, a RotorHazard node) says so
/// itself, so the number holds when the timer is off or a seat is switched off. Any other
/// handle is numbered by its place in the seats the timer reported.
pub fn seat_number(reported: &[SeatRef], seat: &SeatRef) -> Option<u32> {
    if numbered(seat) {
        return seat.0.parse::<u32>().ok().and_then(|n| n.checked_add(1));
    }
    reported
        .iter()
        .position(|known| known == seat)
        .map(|index| index as u32 + 1)
}

/// Whether a seat handle is a number: a seat counted from 0, as an OFT seat and a
/// RotorHazard node are.
fn numbered(seat: &SeatRef) -> bool {
    !seat.0.is_empty() && seat.0.bytes().all(|b| b.is_ascii_digit())
}

/// The seat on another timer that is the same seat as `seat` on the primary.
///
/// A timer that numbers its seats is not asked whether it has the seat: seat 3 there is
/// "2", whatever it last listed. The list a timer gave when it connected goes stale when
/// seats are added to it, and a pair for a seat it does not have costs nothing (no pass
/// ever comes on it). Only a timer that names its seats is matched through its list.
fn same_seat(primary: &[SeatRef], theirs: &[SeatRef], seat: &SeatRef) -> Option<SeatRef> {
    let number = seat_number(primary, seat)?;
    if theirs.iter().all(numbered) {
        return Some(SeatRef((number - 1).to_string()));
    }
    theirs
        .iter()
        .find(|candidate| seat_number(theirs, candidate) == Some(number))
        .cloned()
}

/// What a race is told about its other timers, from the profile in use.
///
/// `None` when the profile has nothing to add: the race is not on the profile's primary,
/// or the profile names no other timer. A lineup seat on another timer than the primary
/// (a heat can mix them) is simply timed by its own timer alone.
pub fn race_timing(
    profile: &TimingProfileRequest,
    lineup: &[LineupEntry],
    timers: &[TimerView],
) -> Option<RaceTiming> {
    let primary = profile.primary.as_ref()?;
    if profile.alternates.is_empty() && profile.splits.is_empty() {
        return None;
    }
    let seats: Vec<&SeatRef> = lineup
        .iter()
        .filter(|entry| &entry.adapter == primary)
        .map(|entry| &entry.seat)
        .collect();
    if seats.is_empty() {
        return None;
    }
    let reported = |timer: &AdapterId| -> &[SeatRef] {
        timers
            .iter()
            .find(|view| &view.timer.id == timer)
            .map_or(&[], |view| view.status.seats.as_slice())
    };
    let source = |timer: &AdapterId| TimingSource {
        adapter: timer.clone(),
        gate: GateIndex::LAP,
        seats: seats
            .iter()
            .filter_map(|seat| {
                Some(SeatPair {
                    seat: (*seat).clone(),
                    theirs: same_seat(reported(primary), reported(timer), seat)?,
                })
            })
            .collect(),
    };
    Some(RaceTiming {
        primary: primary.clone(),
        alternates: profile.alternates.iter().map(source).collect(),
        splits: profile
            .splits
            .iter()
            .map(|split| SplitGate {
                name: split.name.clone(),
                sources: split.timers.iter().map(source).collect(),
            })
            .collect(),
        traps: profile.traps.clone(),
        speed_unit: profile.speed_unit,
    })
}

/// An event's timing with every timer that is no longer on the Timers page taken out.
/// The event's log still names a removed timer; nothing reads it as one.
pub fn known_only(timing: &EventTiming, known: &[AdapterId]) -> EventTiming {
    let mut parts = TimingProfileRequest::of("event", timing);
    let gone: Vec<AdapterId> = parts
        .timers()
        .into_iter()
        .filter(|timer| !known.contains(timer))
        .cloned()
        .collect();
    for timer in &gone {
        parts.forget(timer);
    }
    EventTiming {
        seats: if parts.primary == timing.primary {
            timing.seats.clone()
        } else {
            Vec::new()
        },
        ..parts.parts()
    }
}

/// The open event's timing, with only the timers that are still there. `None` when no
/// event is open or it has set none.
pub fn open_events_timing(registry: &EventRegistry) -> Option<EventTiming> {
    let event = registry.active()?;
    let timing = crate::control::with_event(registry, &event.id, |session| {
        Ok(session.state().timing.clone())
    })
    .ok()
    .flatten()?;
    Some(known_only(&timing, &known_timers(registry)))
}

/// Whether a heat is timed by the event's timing: one of its seats says so. A heat on a
/// named timer is timed by that timer alone.
fn timed_by_event(state: &gridfpv_engine::state::EventState, setup: &RaceSetup) -> bool {
    state
        .tree
        .get(&setup.heat)
        .is_some_and(|def| match &def.kind {
            PhaseKind::Heat { lineup } => lineup.iter().any(|seat| seat.adapter.is_event_timing()),
            PhaseKind::Group { .. } => false,
        })
}

/// The other timers of a race that is starting now: the event's alternates, split gates
/// and speed traps, when the heat is timed by the event's timing.
pub fn race_timing_now(
    registry: &EventRegistry,
    state: &gridfpv_engine::state::EventState,
    setup: &RaceSetup,
) -> Option<RaceTiming> {
    if !timed_by_event(state, setup) {
        return None;
    }
    let timing = known_only(state.timing.as_ref()?, &known_timers(registry));
    race_timing(
        &TimingProfileRequest::of("event", &timing),
        &setup.lineup,
        &registry.timers().list(),
    )
}

fn known_timers(registry: &EventRegistry) -> Vec<AdapterId> {
    registry
        .timers()
        .records()
        .into_iter()
        .map(|timer| timer.id)
        .collect()
}

/// What `GET /timing` answers: the saved profiles, and the open event's timing.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct TimingView {
    #[serde(flatten)]
    pub profiles: TimingProfiles,
    /// The timing of the event that is open: the one the timers follow now. Absent when
    /// no event is open, or it has set none.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub event: Option<EventTiming>,
}

fn timing_view(registry: &EventRegistry, profiles: TimingProfiles) -> TimingView {
    TimingView {
        profiles,
        event: open_events_timing(registry),
    }
}

/// `GET /timing` — every timing profile, which one new events start with, and the open
/// event's own timing. An open read.
pub async fn get_timing(State(registry): State<EventRegistry>) -> Json<TimingView> {
    Json(timing_view(&registry, registry.library().timing()))
}

/// `POST /timing/profiles` — save a new profile. The first one saved is the one new
/// events start with.
pub async fn create_timing_profile(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Json(body): Json<TimingProfileRequest>,
) -> Result<(StatusCode, Json<TimingProfile>), ProtocolError> {
    let body = body.checked(&known_timers(&registry))?;
    let saved = registry.library().create_timing(body)?;
    Ok((StatusCode::CREATED, Json(saved)))
}

/// `PUT /timing/profiles/{id}` — change a profile. No event's timing changes with it.
pub async fn update_timing_profile(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(id): Path<String>,
    Json(body): Json<TimingProfileRequest>,
) -> Result<Json<TimingProfile>, ProtocolError> {
    let body = body.checked(&known_timers(&registry))?;
    let saved = registry.library().update_timing(&id, body)?;
    Ok(Json(saved))
}

/// `DELETE /timing/profiles/{id}` — remove a profile.
pub async fn delete_timing_profile(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(id): Path<String>,
) -> Result<StatusCode, ProtocolError> {
    registry.library().delete_timing(&id)?;
    Ok(StatusCode::OK)
}

/// `PUT /timing/active` — choose the profile new events start with, or none.
pub async fn put_active_timing(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Json(body): Json<ActiveTimingRequest>,
) -> Result<Json<TimingView>, ProtocolError> {
    let now = registry.library().use_timing(body.profile.as_deref())?;
    Ok(Json(timing_view(&registry, now)))
}

/// Check a timing against the timers there are, and note the primary's seats where the
/// timer names them (see [`EventTiming::seats`]).
fn checked_for_event(
    registry: &EventRegistry,
    timing: &EventTiming,
) -> Result<EventTiming, LibraryError> {
    let parts = TimingProfileRequest::of("event", timing).checked(&known_timers(registry))?;
    let seats = parts
        .primary
        .as_ref()
        .map(|primary| registry.timers().status(primary).seats)
        .filter(|seats| !seats.iter().all(numbered))
        .unwrap_or_default();
    Ok(EventTiming {
        seats,
        ..parts.parts()
    })
}

/// Record an event's timing, already checked, and bring the timers into step if the
/// event is the open one.
fn record_timing(
    registry: &EventRegistry,
    event_id: &EventId,
    timing: EventTiming,
) -> Result<crate::control::CommandOutcome, ProtocolError> {
    let outcome = crate::control::with_event(registry, event_id, |session| {
        session.commands(vec![Command::Record(Box::new(Event::TimingSet { timing }))])?;
        Ok(session.outcome())
    })?;
    if registry.active().is_some_and(|open| &open.id == event_id) {
        crate::timers::spawn_channel_sync(registry);
    }
    Ok(outcome)
}

/// Set an event's own timing: check it against the timers there are, record it in the
/// event's log, and bring the timers into step if the event is the open one.
pub fn set_event_timing(
    registry: &EventRegistry,
    event_id: &EventId,
    timing: &EventTiming,
) -> Result<crate::control::CommandOutcome, ProtocolError> {
    let timing = checked_for_event(registry, timing)?;
    record_timing(registry, event_id, timing)
}

/// `PUT /events/{event_id}/timing` — set the event's own timing: which timer does what
/// at this event. RD-gated. It holds from the next race started; races already flown
/// keep theirs.
pub async fn put_event_timing(
    _auth: ControlAuth,
    State(registry): State<EventRegistry>,
    Path(event_id): Path<EventId>,
    Json(body): Json<EventTiming>,
) -> Result<Json<crate::control::CommandOutcome>, ProtocolError> {
    Ok(Json(set_event_timing(&registry, &event_id, &body)?))
}

/// Give a new event a copy of the profile new events start with, if there is one.
pub fn start_with_default(registry: &EventRegistry, event_id: &EventId) {
    let profiles = registry.library().timing();
    let Some(profile) = profiles.in_use() else {
        return;
    };
    // A profile that no longer checks out (it should not happen: a removed timer is
    // taken out of every profile) leaves the event with no timing, which a person can set.
    let _ = set_event_timing(registry, event_id, &profile.timing.parts());
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::timers::{Timer, TimerKind, TimerStatus};
    use gridfpv_events::PilotId;

    fn id(name: &str) -> AdapterId {
        AdapterId(name.into())
    }

    fn seat(name: &str) -> SeatRef {
        SeatRef(name.into())
    }

    fn known() -> Vec<AdapterId> {
        ["nh", "b1", "b2", "b3"].map(id).to_vec()
    }

    fn split(name: &str, timers: &[&str]) -> ProfileSplit {
        ProfileSplit {
            name: name.into(),
            timers: timers.iter().map(|t| id(t)).collect(),
        }
    }

    fn trap(from: u32, to: u32, distance_mm: u32) -> SpeedTrap {
        SpeedTrap {
            name: String::new(),
            from,
            to,
            distance_mm,
        }
    }

    fn full() -> TimingProfileRequest {
        TimingProfileRequest {
            name: " Club night ".into(),
            primary: Some(id("nh")),
            alternates: vec![id("b1")],
            splits: vec![split("", &["b2"]), split("Back straight", &["b3"])],
            traps: vec![trap(1, 2, 12_000)],
            speed_unit: SpeedUnit::Mph,
        }
    }

    fn why(result: Result<TimingProfileRequest, LibraryError>) -> String {
        match result {
            Err(LibraryError::BadTiming(why)) => why,
            other => panic!("expected a refusal, got {other:?}"),
        }
    }

    #[test]
    fn a_good_profile_is_tidied_and_unnamed_parts_get_names() {
        let checked = full().checked(&known()).unwrap();
        assert_eq!(checked.name, "Club night");
        assert_eq!(checked.splits[0].name, "Split 1");
        assert_eq!(checked.splits[1].name, "Back straight");
        assert_eq!(checked.traps[0].name, "Speed 1");
        assert_eq!(checked.speed_unit, SpeedUnit::Mph);
    }

    #[test]
    fn a_profile_with_only_a_name_is_fine() {
        let empty = TimingProfileRequest {
            name: "Empty".into(),
            ..Default::default()
        };
        assert!(empty.checked(&known()).is_ok());
    }

    #[test]
    fn a_profile_with_only_a_primary_is_the_default_timer() {
        let only = TimingProfileRequest {
            name: "Default".into(),
            primary: Some(id("nh")),
            ..Default::default()
        };
        let checked = only.checked(&known()).unwrap();
        assert!(checked.followers().is_empty());
        assert_eq!(checked.timers(), vec![&id("nh")]);
    }

    #[test]
    fn a_profile_needs_a_name() {
        let unnamed = TimingProfileRequest {
            name: "   ".into(),
            ..full()
        };
        assert!(matches!(
            unnamed.checked(&known()),
            Err(LibraryError::NoName)
        ));
    }

    #[test]
    fn a_timer_can_have_one_part_only() {
        for doubled in [
            TimingProfileRequest {
                alternates: vec![id("nh")],
                ..full()
            },
            TimingProfileRequest {
                alternates: vec![id("b1"), id("b1")],
                ..full()
            },
            TimingProfileRequest {
                splits: vec![split("A", &["b1"])],
                traps: Vec::new(),
                ..full()
            },
            TimingProfileRequest {
                splits: vec![split("A", &["b2"]), split("B", &["b2"])],
                ..full()
            },
            TimingProfileRequest {
                splits: vec![split("A", &["b2", "b2"])],
                traps: Vec::new(),
                ..full()
            },
        ] {
            assert_eq!(
                why(doubled.checked(&known())),
                "A timer can have one part only."
            );
        }
    }

    #[test]
    fn a_timer_that_is_not_in_the_directory_is_refused() {
        let unknown = TimingProfileRequest {
            alternates: vec![id("gone")],
            ..full()
        };
        assert_eq!(
            why(unknown.checked(&known())),
            "A timer in this profile is not on the Timers page."
        );
    }

    #[test]
    fn alternates_and_splits_need_a_primary() {
        for orphaned in [
            TimingProfileRequest {
                primary: None,
                splits: Vec::new(),
                traps: Vec::new(),
                ..full()
            },
            TimingProfileRequest {
                primary: None,
                alternates: Vec::new(),
                traps: Vec::new(),
                ..full()
            },
        ] {
            assert_eq!(
                why(orphaned.checked(&known())),
                "Choose the primary timer first."
            );
        }
    }

    #[test]
    fn a_split_gate_needs_a_timer_and_a_name_of_its_own() {
        let empty = TimingProfileRequest {
            splits: vec![split("A", &[])],
            traps: Vec::new(),
            ..full()
        };
        assert_eq!(why(empty.checked(&known())), "A split gate needs a timer.");
        let twins = TimingProfileRequest {
            splits: vec![split("Tree", &["b2"]), split(" tree ", &["b3"])],
            ..full()
        };
        assert_eq!(
            why(twins.checked(&known())),
            "Two split gates have the same name."
        );
        // A name left empty is given the gate's number, and that can clash too.
        let clash = TimingProfileRequest {
            splits: vec![split("Split 2", &["b2"]), split("", &["b3"])],
            ..full()
        };
        assert_eq!(
            why(clash.checked(&known())),
            "Two split gates have the same name."
        );
    }

    #[test]
    fn speed_traps_are_checked() {
        let with = |traps: Vec<SpeedTrap>| TimingProfileRequest { traps, ..full() };
        let refused = |traps| why(with(traps).checked(&known()));
        assert_eq!(
            refused(vec![trap(1, 3, 5_000)]),
            "A speed trap names a gate that is not there."
        );
        assert_eq!(
            refused(vec![trap(7, 0, 5_000)]),
            "A speed trap names a gate that is not there."
        );
        assert_eq!(
            refused(vec![trap(1, 1, 5_000)]),
            "A speed trap needs two different gates."
        );
        assert_eq!(
            refused(vec![trap(0, 0, 5_000)]),
            "A speed trap needs two different gates."
        );
        assert_eq!(
            refused(vec![trap(2, 1, 5_000)]),
            "A speed trap's second gate must come after its first."
        );
        assert_eq!(
            refused(vec![trap(1, 2, 0)]),
            "A speed trap needs a distance."
        );
        assert_eq!(
            refused(vec![trap(1, 2, MAX_TRAP_MM + 1)]),
            "A speed trap can be 10 km long at most."
        );
        // The start/finish can be either end, and the longest stretch is allowed.
        let fine = with(vec![
            trap(0, 1, 5_000),
            trap(0, 2, 5_000),
            trap(2, 0, MAX_TRAP_MM),
            trap(1, 0, 1),
        ]);
        assert!(fine.checked(&known()).is_ok());
    }

    #[test]
    fn forgetting_the_primary_moves_the_first_alternate_up() {
        let mut profile = TimingProfileRequest {
            alternates: vec![id("b1"), id("b3")],
            splits: vec![split("A", &["b2"])],
            traps: vec![trap(0, 1, 5_000)],
            ..full()
        };
        profile.forget(&id("nh"));
        assert_eq!(profile.primary, Some(id("b1")));
        assert_eq!(profile.alternates, vec![id("b3")]);
        assert_eq!(profile.splits.len(), 1);
        assert_eq!(profile.traps.len(), 1);
        assert!(profile.checked(&known()).is_ok());
    }

    #[test]
    fn forgetting_the_only_timer_at_the_start_finish_clears_what_was_measured_from_it() {
        let mut profile = TimingProfileRequest {
            alternates: Vec::new(),
            ..full()
        };
        profile.forget(&id("nh"));
        assert_eq!(profile.primary, None);
        assert!(profile.splits.is_empty());
        assert!(profile.traps.is_empty());
        assert!(profile.checked(&known()).is_ok());
    }

    #[test]
    fn forgetting_a_split_gates_only_timer_removes_the_gate_and_renumbers_the_traps() {
        let mut profile = TimingProfileRequest {
            alternates: Vec::new(),
            splits: vec![
                split("A", &["b1"]),
                split("B", &["b2"]),
                split("C", &["b3"]),
            ],
            traps: vec![
                trap(0, 1, 1_000),
                trap(1, 2, 2_000),
                trap(2, 3, 3_000),
                trap(3, 0, 4_000),
                trap(0, 3, 5_000),
            ],
            ..full()
        };
        profile.forget(&id("b2"));
        assert_eq!(
            profile
                .splits
                .iter()
                .map(|s| &s.name[..])
                .collect::<Vec<_>>(),
            vec!["A", "C"]
        );
        // The traps that touched gate B are gone; gate C is now gate 2.
        let left: Vec<(u32, u32, u32)> = profile
            .traps
            .iter()
            .map(|t| (t.from, t.to, t.distance_mm))
            .collect();
        assert_eq!(left, vec![(0, 1, 1_000), (2, 0, 4_000), (0, 2, 5_000)]);
        assert!(profile.checked(&known()).is_ok());
    }

    #[test]
    fn forgetting_one_of_a_gates_two_timers_keeps_the_gate() {
        let mut profile = TimingProfileRequest {
            alternates: Vec::new(),
            splits: vec![split("A", &["b1", "b2"])],
            traps: vec![trap(0, 1, 1_000)],
            ..full()
        };
        profile.forget(&id("b1"));
        assert_eq!(profile.splits[0].timers, vec![id("b2")]);
        assert_eq!(profile.traps.len(), 1);
    }

    #[test]
    fn forgetting_a_timer_the_profile_does_not_name_changes_nothing() {
        let mut profile = full();
        profile.forget(&id("elsewhere"));
        assert_eq!(profile, full());
    }

    #[test]
    fn a_seat_number_comes_from_a_numbered_handle_or_the_place_in_the_list() {
        let reported = [seat("0"), seat("2")];
        // A numbered handle says its own number, even when a seat before it is off.
        assert_eq!(seat_number(&reported, &seat("2")), Some(3));
        assert_eq!(seat_number(&[], &seat("7")), Some(8));
        // Any other handle is numbered by where the timer listed it.
        let names = [seat("AcroAce"), seat("Bolt")];
        assert_eq!(seat_number(&names, &seat("Bolt")), Some(2));
        assert_eq!(seat_number(&names, &seat("Nobody")), None);
        assert_eq!(seat_number(&[], &seat("")), None);
        // A handle too big to be a seat does not wrap round.
        assert_eq!(seat_number(&[], &seat("4294967295")), None);
        assert_eq!(seat_number(&[], &seat("99999999999999999999")), None);
    }

    fn view(name: &str, seats: &[&str]) -> TimerView {
        TimerView {
            timer: Timer {
                id: id(name),
                name: name.into(),
                kind: TimerKind::Oft,
                address: "10.0.0.1:7270".into(),
                own_id: None,
            },
            status: TimerStatus {
                connected: !seats.is_empty(),
                seats: seats.iter().map(|s| seat(s)).collect(),
                ..Default::default()
            },
        }
    }

    fn entry(adapter: &str, on: &str) -> LineupEntry {
        LineupEntry {
            adapter: id(adapter),
            seat: seat(on),
            pilot: Some(PilotId(format!("pilot-{on}"))),
        }
    }

    fn pairs(source: &TimingSource) -> Vec<(&str, &str)> {
        source
            .seats
            .iter()
            .map(|pair| (&pair.seat.0[..], &pair.theirs.0[..]))
            .collect()
    }

    #[test]
    fn a_race_on_the_primary_is_told_every_other_timer_and_its_seats() {
        let profile = full().checked(&known()).unwrap();
        let timers = [
            view("nh", &["0", "1", "2", "3"]),
            view("b1", &["0", "1", "2", "3"]),
            view("b2", &["0", "1"]),
            view("b3", &[]),
        ];
        let lineup = [entry("nh", "0"), entry("nh", "1"), entry("nh", "3")];
        let timing = race_timing(&profile, &lineup, &timers).unwrap();
        assert_eq!(timing.primary, id("nh"));
        assert_eq!(timing.alternates.len(), 1);
        assert_eq!(
            pairs(&timing.alternates[0]),
            vec![("0", "0"), ("1", "1"), ("3", "3")]
        );
        // A timer that listed fewer seats is still paired for every seat: the list is from
        // when it connected and seats may have been added since. A seat it does not have
        // gives no pass, so the pair costs nothing.
        assert_eq!(timing.splits[0].name, "Split 1");
        assert_eq!(
            pairs(&timing.splits[0].sources[0]),
            vec![("0", "0"), ("1", "1"), ("3", "3")]
        );
        // A timer that has said nothing yet is taken to number its seats the same way.
        assert_eq!(
            pairs(&timing.splits[1].sources[0]),
            vec![("0", "0"), ("1", "1"), ("3", "3")]
        );
        assert_eq!(timing.traps, profile.traps);
        assert_eq!(timing.speed_unit, SpeedUnit::Mph);
    }

    #[test]
    fn seats_are_matched_by_number_when_two_timers_name_them_differently() {
        let profile = TimingProfileRequest {
            name: "Mixed".into(),
            primary: Some(id("nh")),
            alternates: vec![id("b1")],
            ..Default::default()
        };
        // The primary names its seats; the alternate numbers them from 0.
        let timers = [
            view("nh", &["red", "blue", "green"]),
            view("b1", &["0", "1"]),
        ];
        let lineup = [
            entry("nh", "red"),
            entry("nh", "blue"),
            entry("nh", "green"),
        ];
        let timing = race_timing(&profile, &lineup, &timers).unwrap();
        // (The alternate listed two seats. It numbers them, so the third is paired too;
        // if it really has no third seat, no pass comes on it.)
        assert_eq!(
            pairs(&timing.alternates[0]),
            vec![("red", "0"), ("blue", "1"), ("green", "2")]
        );
        // And the other way round.
        let timers = [view("nh", &["0", "1"]), view("b1", &["red", "blue"])];
        let lineup = [entry("nh", "1")];
        let timing = race_timing(&profile, &lineup, &timers).unwrap();
        assert_eq!(pairs(&timing.alternates[0]), vec![("1", "blue")]);
    }

    #[test]
    fn a_named_seat_is_matched_by_its_place_to_a_timer_that_has_listed_no_seats() {
        let profile = TimingProfileRequest {
            name: "Mixed".into(),
            primary: Some(id("nh")),
            alternates: vec![id("b1")],
            ..Default::default()
        };
        // The alternate is off. The primary's second seat is seat 2, which is "1" on a
        // timer that numbers its seats.
        let timers = [view("nh", &["red", "blue"]), view("b1", &[])];
        let timing = race_timing(&profile, &[entry("nh", "blue")], &timers).unwrap();
        assert_eq!(pairs(&timing.alternates[0]), vec![("blue", "1")]);
    }

    #[test]
    fn a_seat_the_primary_never_listed_cannot_be_matched() {
        let profile = TimingProfileRequest {
            name: "Mixed".into(),
            primary: Some(id("nh")),
            alternates: vec![id("b1")],
            ..Default::default()
        };
        let timers = [view("nh", &["red"]), view("b1", &["0", "1"])];
        let timing = race_timing(&profile, &[entry("nh", "ghost")], &timers).unwrap();
        // The alternate is still named, with no seats: it gives nothing this race.
        assert!(timing.alternates[0].seats.is_empty());
    }

    #[test]
    fn a_timer_whose_listed_seats_went_stale_is_still_paired_for_seats_added_since() {
        let profile = TimingProfileRequest {
            name: "Stale".into(),
            primary: Some(id("nh")),
            alternates: vec![id("b1")],
            ..Default::default()
        };
        // The alternate listed one seat when it connected. Grid has since put the
        // primary's four channels on it.
        let timers = [view("nh", &["0", "1", "2", "3"]), view("b1", &["0"])];
        let lineup = [entry("nh", "0"), entry("nh", "2"), entry("nh", "3")];
        let timing = race_timing(&profile, &lineup, &timers).unwrap();
        assert_eq!(
            pairs(&timing.alternates[0]),
            vec![("0", "0"), ("2", "2"), ("3", "3")]
        );
    }

    #[test]
    fn a_timer_that_names_its_seats_is_paired_only_for_the_seats_it_listed() {
        let profile = TimingProfileRequest {
            name: "Named".into(),
            primary: Some(id("nh")),
            alternates: vec![id("b1")],
            ..Default::default()
        };
        let timers = [view("nh", &["0", "1", "2"]), view("b1", &["red", "blue"])];
        let lineup = [entry("nh", "0"), entry("nh", "2")];
        let timing = race_timing(&profile, &lineup, &timers).unwrap();
        assert_eq!(pairs(&timing.alternates[0]), vec![("0", "red")]);
    }

    #[test]
    fn a_race_on_another_timer_or_the_bench_is_timed_by_that_alone() {
        let profile = full().checked(&known()).unwrap();
        let timers = [view("nh", &["0", "1"]), view("b1", &["0", "1"])];
        assert_eq!(
            race_timing(&profile, &[entry("bench", "seat-1")], &timers),
            None
        );
        assert_eq!(race_timing(&profile, &[entry("b1", "0")], &timers), None);
        assert_eq!(race_timing(&profile, &[], &timers), None);
    }

    #[test]
    fn a_heat_that_mixes_timers_gets_other_timers_for_its_primary_seats_only() {
        let profile = full().checked(&known()).unwrap();
        let timers = [view("nh", &["0", "1"]), view("b1", &["0", "1"])];
        let lineup = [entry("nh", "1"), entry("bench", "seat-2")];
        let timing = race_timing(&profile, &lineup, &timers).unwrap();
        assert_eq!(pairs(&timing.alternates[0]), vec![("1", "1")]);
    }

    #[test]
    fn a_profile_with_only_a_primary_adds_nothing_to_a_race() {
        let profile = TimingProfileRequest {
            name: "Default".into(),
            primary: Some(id("nh")),
            ..Default::default()
        };
        let timers = [view("nh", &["0"])];
        assert_eq!(race_timing(&profile, &[entry("nh", "0")], &timers), None);
    }

    #[test]
    fn an_old_file_with_fewer_fields_still_loads() {
        let saved: TimingProfiles = serde_json::from_str(
            r#"{"profiles":[{"id":"p1","name":"Old"},{"id":"p2","name":"Two","primary":"nh","extra":1}]}"#,
        )
        .unwrap();
        assert_eq!(saved.active, None);
        assert_eq!(saved.profiles.len(), 2);
        assert_eq!(saved.profiles[1].timing.primary, Some(id("nh")));
        assert_eq!(saved.profiles[0].timing.speed_unit, SpeedUnit::Kmh);
        assert!(saved.in_use().is_none());
    }

    #[test]
    fn in_use_is_none_when_the_named_profile_is_gone() {
        let saved = TimingProfiles {
            active: Some("gone".into()),
            profiles: Vec::new(),
        };
        assert!(saved.in_use().is_none());
    }
}

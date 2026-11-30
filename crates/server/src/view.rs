//! The event snapshot a console draws from (`GET /events/{id}/state`).
//!
//! One read gives everything about an event's competition: its rosters, every phase with
//! its lineup and ranking, every race with its laps, and what is waiting on the director.
//! It is worked out from the engine's fold of the log each time it is asked for, so it is
//! never stale and there is no second copy of the truth to keep in step.
//!
//! Ids here are wire handles. A console resolves them to names before showing them.

use gridfpv_engine::heat::{RaceEntry, race_finish};
use gridfpv_engine::laps::{LapKind, SeatLaps, Uncounted, UncountedCrossing};
use gridfpv_engine::phase::{PhaseResult, SeatWho};
use gridfpv_engine::race::{Race, RaceState};
use gridfpv_engine::state::EventState;
use gridfpv_events::{
    AdapterId, ClassId, DiscardReason, EndCondition, Format, LapRules, LogRef, PhaseDef, PhaseId,
    PilotId, ProtestId, ProtestOutcome, RaceId, RemovalReason, SeatRef, SignupRules, SourceTime,
    SpeedTrap, SpeedUnit, StartOwner,
};
use serde::{Deserialize, Serialize};
use ts_rs::TS;

/// Everything about one event's competition, at one log cursor.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct EventView {
    /// How many entries the event's log held when this was worked out. The change feed
    /// sends this number whenever it moves.
    #[ts(type = "number")]
    pub cursor: u64,
    /// The Director's clock when this was worked out, in epoch microseconds.
    #[ts(type = "number")]
    pub now: i64,
    /// The event's lap rules: the minimum lap, and how long after the start crossings are
    /// ignored.
    pub lap_rules: LapRules,
    /// The event's own timing: which timer does what. Absent until it is set. A visitor
    /// is given its primary only.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub timing: Option<gridfpv_events::EventTiming>,
    /// The event's pilot list: who is at the event, in the director's order (see
    /// `Event::EventPilotsSet`). A pilot in a class roster or a heat is in the event
    /// whether or not they are listed here.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    #[ts(as = "Option<Vec<PilotId>>", optional)]
    pub pilots: Vec<PilotId>,
    /// The classes in the event and their rosters.
    pub rosters: Vec<RosterView>,
    /// Every phase, in the order they were added (a parent before its children).
    pub phases: Vec<PhaseView>,
    /// Every race, oldest first.
    pub races: Vec<RaceView>,
    /// The race that is staging, running, or stopped and waiting to be saved or discarded.
    /// While there is one, no other race can start.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub current_race: Option<RaceId>,
    /// The heat that is **on the timer**: the one the director is running now, whether its
    /// race has started or not. It is the heat of `current_race` when there is one. Absent
    /// until the director has put a heat on the timer.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub on_timer: Option<PhaseId>,
    /// The run queue: the heats that can be raced now, in the suggested order. A
    /// suggestion only: any of them can be started.
    pub queue: Vec<PhaseId>,
    /// Every protest, open or resolved.
    pub protests: Vec<ProtestView>,
    /// Pilots who have reached a phase's false start limit. The director decides.
    pub proposed_disqualifications: Vec<ProposedDisqualificationView>,
}

/// A class in the event and its roster, in roster order.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RosterView {
    pub class: ClassId,
    pub pilots: Vec<PilotId>,
    /// The phases that count toward the class's standings, the deciding one first.
    pub counted_phases: Vec<PhaseId>,
    /// Every phase the standings could come from: the ones that count first, in the order
    /// they are read, then the ones the director said do not count. Worked out from the
    /// event's phases; the director only reorders them or says one does not count.
    #[serde(default)]
    pub phases: Vec<ClassPhaseView>,
    /// Everyone on the roster, 1 to n.
    pub standings: Vec<ClassPlaceView>,
}

/// One phase a class's standings could come from.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct ClassPhaseView {
    pub phase: PhaseId,
    /// Whether it counts toward the standings.
    pub counts: bool,
}

/// One pilot's place in a class.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct ClassPlaceView {
    pub pilot: PilotId,
    /// 1 for the top.
    pub position: u32,
    /// The phase that placed them. Absent for a pilot no counted phase has placed.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub placed_by: Option<PhaseId>,
}

/// One phase and what has been worked out for it.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct PhaseView {
    /// The phase as it was defined.
    pub def: PhaseDef,
    /// The format in force: the phase's own, or the nearest one set above it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub format: Option<Format>,
    /// Whether the phase is locked, by a lock on it or on a phase above it.
    pub locked: bool,
    /// Whether the lock sits on this phase itself (so this is the one to unlock).
    pub locked_here: bool,
    /// Whether the phase still waits on another phase to fill its field or seats.
    pub waiting: bool,
    pub complete: bool,
    /// Whether the director called this heat done.
    pub director_done: bool,
    /// The pilots in seed order.
    pub field: Vec<PilotId>,
    /// A heat's seats. Empty for a phase that holds phases.
    pub lineup: Vec<SeatView>,
    /// The field in ranked order.
    pub ranking: Vec<PlacedView>,
    /// Pilot sign-up, for a phase that has it switched on (docs/primitives.md §11.5).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub signup: Option<SignupView>,
}

/// A sign-up phase as it stands: its rules, its heats, and each pilot's runs.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SignupView {
    pub rules: SignupRules,
    /// The phase's heats, in the order they fly.
    pub heats: Vec<SignupHeatView>,
    /// Every pilot who may sign up, and anyone else who holds a spot or has used a run.
    pub pilots: Vec<SignupPilotView>,
}

/// One heat of a sign-up phase.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SignupHeatView {
    pub heat: PhaseId,
    /// 1 for the first heat of the phase. Heats fly in this order.
    pub number: u32,
    /// Who is on each seat, in the order of the rules' seats. `null` is a free seat.
    pub seats: Vec<Option<PilotId>>,
    pub state: SignupHeatState,
    /// Whether every seat has a pilot.
    pub full: bool,
}

/// Where a sign-up heat stands.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub enum SignupHeatState {
    /// Pilots can join and leave.
    Open,
    /// Closed to pilots: the director closed it, or it was started and thrown out. The
    /// director can still change it.
    Closed,
    /// A race of it is on.
    Racing,
    /// It has been flown. Nobody can change it.
    Flown,
}

/// One pilot's runs in a sign-up phase.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SignupPilotView {
    pub pilot: PilotId,
    /// Runs used up: saved races they were in, and drops the director ruled count.
    pub used: u32,
    /// Spots held in heats that have not been flown.
    pub held: u32,
    /// Their own allowance, added to the phase's limit. It can be negative.
    pub extra: i32,
    /// The most runs they may have. Absent: no limit.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub allowed: Option<u32>,
}

impl SignupView {
    fn of(sheet: gridfpv_engine::signup::SignupSheet) -> Self {
        use gridfpv_engine::signup::HeatStatus;
        Self {
            rules: sheet.rules,
            heats: sheet
                .heats
                .into_iter()
                .map(|heat| SignupHeatView {
                    full: heat.full(),
                    state: match heat.status {
                        HeatStatus::Open => SignupHeatState::Open,
                        HeatStatus::Closed => SignupHeatState::Closed,
                        HeatStatus::Racing => SignupHeatState::Racing,
                        HeatStatus::Flown => SignupHeatState::Flown,
                    },
                    heat: heat.heat,
                    number: heat.number,
                    seats: heat.seats,
                })
                .collect(),
            pilots: sheet
                .pilots
                .into_iter()
                .map(|runs| SignupPilotView {
                    pilot: runs.pilot,
                    used: runs.used,
                    held: runs.held,
                    extra: runs.extra,
                    allowed: runs.allowed,
                })
                .collect(),
        }
    }
}

/// One seat of a heat's lineup.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SeatView {
    pub adapter: AdapterId,
    pub seat: SeatRef,
    pub who: SeatWhoView,
}

/// Who is on a seat.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub enum SeatWhoView {
    Pilot(PilotId),
    /// Nobody named: whoever flies is timed (practice).
    Open,
    /// Nobody: the place this seat points at was not filled.
    Nobody,
    /// Not known yet: position `position` of `phase`, once that phase finishes.
    Waiting {
        phase: PhaseId,
        position: u32,
    },
}

/// One pilot's place in a phase, with the numbers behind it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct PlacedView {
    pub pilot: PilotId,
    /// 1 for the top.
    pub position: u32,
    pub disqualified: bool,
    /// Whether the director set this position by hand.
    pub position_set: bool,
    /// Whether the pilot made a crossing in a saved race here.
    pub flew: bool,
    pub wins: u32,
    pub points: u32,
    /// The most laps in one race.
    pub laps: u32,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub best_lap_micros: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub best_finish: Option<u32>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub last_finish: Option<u32>,
}

/// Where a race is in its life.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub enum RaceStateView {
    Staging,
    Running,
    Stopped,
    Saved,
    Discarded,
}

/// A race's video recording.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RaceVideoView {
    /// The recording, as the recorder named it: a path on the machine that recorded it.
    pub file: String,
    /// The Director's clock at the file's first frame, in epoch microseconds. The race's
    /// `tone_at` and `started_at` are on the same clock, so the difference is where the
    /// start sits in the video.
    #[ts(type = "number")]
    pub first_frame_at: i64,
    /// Whether `file` has no overlay in it, so one can be drawn onto it.
    pub clean: bool,
    /// The video with the overlay in it that is right for the laps as they stand now: the
    /// latest render, or else the one filmed with the live overlay. Absent when there is
    /// none, or the laps have changed since.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub overlaid_file: Option<String>,
    /// A video with an overlay in it whose laps are out of date: the latest render, or else
    /// the one filmed live. Set only when `overlaid_file` is absent and such a video
    /// exists. Its clock is still right, which is what a marshal watches it for.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub old_overlaid_file: Option<String>,
    /// The Director's clock at the first frame of the video with the overlay in it
    /// (`overlaid_file`, or else `old_overlaid_file`), in epoch microseconds. It is not
    /// always `first_frame_at`: a scene filmed alongside starts a moment later. Absent when
    /// there is no such video.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub overlaid_first_frame_at: Option<i64>,
    /// Where the overlay stands.
    pub overlay: VideoOverlay,
}

/// A race's video with an overlay in it, whether or not its laps are still right: the
/// latest render, else the one filmed with the live overlay. `None` when there is neither.
pub fn any_overlaid_file(video: &gridfpv_engine::state::RaceVideo) -> Option<String> {
    overlaid(video).map(|(file, _)| file)
}

/// That video, and the Director's clock at its first frame. A render is drawn onto the
/// recording, so it begins where the recording does. A scene filmed alongside begins a
/// moment later, at its own first frame where that was kept.
fn overlaid(video: &gridfpv_engine::state::RaceVideo) -> Option<(String, i64)> {
    if let Some((file, _)) = &video.rendered {
        return Some((file.clone(), video.first_frame_at));
    }
    if video.clean {
        let first = video.overlay_first_frame_at.unwrap_or(video.first_frame_at);
        video.overlay_file.clone().map(|file| (file, first))
    } else {
        Some((video.file.clone(), video.first_frame_at))
    }
}

/// Where a race's overlaid video stands against its laps as they are now.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub enum VideoOverlay {
    /// It was filmed with the live overlay in it, and the laps have not changed since.
    Filmed,
    /// The Director drew the overlay onto the clean recording, for the laps as they are.
    Rendered,
    /// There is a clean recording and no overlaid video yet. One can be rendered.
    Missing,
    /// The laps have changed since the overlaid video was made. A new one can be rendered.
    NeedsRender,
    /// The laps have changed, and there is no clean recording to draw a new overlay onto.
    CannotRender,
}

/// Where a race's overlaid video stands, and the overlaid file that is right, if any.
/// `key` is the mark of the race's laps as they are now.
pub fn overlay_state(
    video: &gridfpv_engine::state::RaceVideo,
    key: &str,
) -> (VideoOverlay, Option<String>) {
    if let Some((file, rendered_key)) = &video.rendered {
        return if rendered_key == key {
            (VideoOverlay::Rendered, Some(file.clone()))
        } else {
            (VideoOverlay::NeedsRender, None)
        };
    }
    // A recording that is not clean has the live overlay in it; so has `overlay_file`.
    let filmed = if video.clean {
        video.overlay_file.clone()
    } else {
        Some(video.file.clone())
    };
    // A recording made before marks were kept is taken to be as filmed.
    let unchanged = video
        .filmed_key
        .as_deref()
        .is_none_or(|filmed| filmed == key);
    match (filmed, unchanged, video.clean) {
        (Some(file), true, _) => (VideoOverlay::Filmed, Some(file)),
        (None, _, true) => (VideoOverlay::Missing, None),
        (_, false, true) => (VideoOverlay::NeedsRender, None),
        _ => (VideoOverlay::CannotRender, None),
    }
}

/// A short mark of a race's laps: every seat's hole shot and every lap that counts. Two
/// races' laps give the same mark only when a video of one would show the other's overlay
/// exactly. It is kept in the log, so it must never change between builds: a plain FNV-1a
/// hash, written here.
pub fn laps_key(laps: &[SeatLaps]) -> String {
    let mut hash: u64 = 0xcbf2_9ce4_8422_2325;
    let mut feed = |value: i64| {
        for byte in value.to_le_bytes() {
            hash ^= u64::from(byte);
            hash = hash.wrapping_mul(0x0000_0100_0000_01b3);
        }
    };
    for seat in laps {
        feed(-1);
        feed(seat.tone_at.map_or(-2, |at| at.micros));
        feed(seat.hole_shot.map_or(-3, |(_, at)| at.micros));
        for lap in &seat.intervals {
            feed(lap.ended_at.micros);
            feed(match lap.kind {
                LapKind::Lap => 0,
                LapKind::Restart => 1,
                LapKind::TimerRestarted => 2,
                LapKind::Gap => 3,
            });
        }
    }
    format!("{hash:016x}")
}

/// The mark of one race's laps as they stand now.
pub fn race_laps_key(state: &EventState, race: &Race) -> String {
    let laps: Vec<SeatLaps> = race
        .setup
        .lineup
        .iter()
        .map(|entry| {
            let filters = state.filters_for(race, &entry.adapter);
            state
                .laps
                .seat(&race.setup.race, &entry.adapter, &entry.seat, filters)
        })
        .collect();
    laps_key(&laps)
}

/// One race and its laps.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RaceView {
    pub race: RaceId,
    pub heat: PhaseId,
    /// The race's video recording, when the Director had one made.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub video: Option<RaceVideoView>,
    pub state: RaceStateView,
    pub owner: StartOwner,
    /// How the race ends, from the format in force.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub end: Option<EndCondition>,
    /// The start tone, in epoch microseconds on the Director's clock. Count down to it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub tone_at: Option<i64>,
    /// When the race started, on the Director's clock. Count the race clock from it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub started_at: Option<i64>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub stopped_at: Option<i64>,
    /// On the marshal's to-do list.
    pub needs_marshal: bool,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub discard_reason: Option<DiscardReason>,
    /// Whether a phase that contains the race is locked: its result is official.
    pub locked: bool,
    /// The other timers that time the race, when there are any
    /// (`docs/primitives.md` §12.1).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub timing: Option<RaceTimingView>,
    /// Each seat of the lineup, in lineup order.
    pub seats: Vec<RaceSeatView>,
}

/// The other timers that time a race, as a console needs them: what to call each split
/// gate and each speed trap, and which timers back the primary up.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RaceTimingView {
    /// The primary: the timer at the start/finish, whose clock the lap times are on.
    pub primary: AdapterId,
    /// The alternates at the start/finish, first choice first.
    pub alternates: Vec<AdapterId>,
    /// The split gates' names, in course order. Gate `n` of a split is `splits[n - 1]`.
    pub splits: Vec<String>,
    /// The speed traps. A speed names its trap by its place here, counted from 0.
    pub traps: Vec<SpeedTrap>,
    /// The unit to show this race's speeds in.
    pub speed_unit: SpeedUnit,
    /// The timer this race's laps are counted from: the primary, or an alternate the race
    /// was switched to.
    pub lap_timer: AdapterId,
    /// Grid itself switched the race to `lap_timer`, because the primary went away.
    #[serde(default, skip_serializing_if = "std::ops::Not::not")]
    pub lap_timer_auto: bool,
    /// How many of the race's passes each timer at the start/finish heard, the primary
    /// first. Empty for a race with no alternates.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub heard: Vec<TimerHitsView>,
}

/// A pass another timer at the start/finish heard and the counted timer has no crossing
/// for. It is not a lap. A marshal may put it in as one.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct MissedPassView {
    /// The other timer's crossing.
    pub crossing: LogRef,
    /// When, on the primary's clock.
    pub at: SourceTime,
    /// The timer that heard it.
    pub timer: AdapterId,
}

/// One seat as a timer at the start/finish that is **not** the counted one heard it. For
/// the marshal to look at: none of it counts.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct TimerSeatView {
    pub timer: AdapterId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hole_shot: Option<CrossingView>,
    pub laps: Vec<LapView>,
    pub uncounted: Vec<UncountedView>,
}

/// How many of a race's passes one timer at the start/finish heard.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct TimerHitsView {
    pub timer: AdapterId,
    /// The passes this timer heard.
    pub heard: u32,
    /// Every pass any timer can vouch for, over the seats this timer could be compared
    /// on.
    pub passes: u32,
}

/// The split times and speeds of one lap.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct LapSplitsView {
    /// The crossing that ended the lap: the lap's own handle. Absent for the lap being
    /// flown now.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub crossing: Option<LogRef>,
    /// When the lap started, on the primary's clock.
    pub started_at: SourceTime,
    /// One per split gate that heard the pilot this lap, in course order.
    pub splits: Vec<SplitView>,
    /// One per speed trap both of whose gates heard the pilot this lap.
    pub speeds: Vec<SpeedView>,
    /// On an **open seat**, for the lap being flown now: the pilot whose lap it is. That
    /// is whoever holds the seat, when the lap started after they took it. Absent when
    /// the lap was started by the pilot before them (it is nobody's to be shown), for a
    /// finished lap (its stint says whose it is), and on a named pilot's seat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pilot: Option<PilotId>,
}

/// One pass at a split gate.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SplitView {
    /// The gate's number: `1` is the first split gate after the start/finish.
    pub gate: u32,
    /// When, on the primary's clock.
    pub at: SourceTime,
    /// From the start of the lap to this pass.
    #[ts(type = "number")]
    pub micros: i64,
}

/// The speed through one trap on one lap: the average over the stretch.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct SpeedView {
    /// Which trap: its place in the race's `timing.traps`, counted from 0.
    pub trap: u32,
    /// The time between the two gates.
    #[ts(type = "number")]
    pub micros: i64,
    /// In millimetres a second. A console shows it in the unit the director chose.
    pub mm_per_s: u32,
}

/// One seat's part in a race.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct RaceSeatView {
    pub adapter: AdapterId,
    pub seat: SeatRef,
    /// The pilot on the seat. Absent for an open seat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub pilot: Option<PilotId>,
    /// The race's start on this seat's timer's own clock, when the Director could place
    /// it there. Lap times are on that clock, so this is what places each crossing in the
    /// race. Absent for a timer whose clock was never measured (the bench).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub start_at: Option<SourceTime>,
    /// Whether a false start is recorded against the pilot in this race.
    pub false_start: bool,
    /// Whether the pilot is marked out of this race (crashed, not going to finish). The
    /// race no longer waits for them.
    pub out: bool,
    /// Who has taken this open seat now (check-in). Absent when nobody has, and always
    /// absent for a seat with a pilot named on it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub holder: Option<PilotId>,
    /// Every spell a pilot has had on this open seat, oldest first, with the laps that
    /// are theirs. Empty for a seat nobody has taken.
    pub stints: Vec<StintView>,
    /// The seat's place in the race so far, 1 first. Absent for an open seat.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub finish: Option<u32>,
    /// Where the pilot is **on the track** right now, 1 in front: who has passed the most
    /// gates (the start/finish and the split gates), and among those level, who got there
    /// first. Only while the race is running, on a race with split gates, for a named
    /// pilot. It is for showing who leads between laps: nothing is scored on it, and
    /// `finish` is still the place in the race.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub track_position: Option<u32>,
    /// The crossing that started lap 1, when lap 1 starts at the hole shot.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub hole_shot: Option<CrossingView>,
    /// Laps and marked restarts, in order.
    pub laps: Vec<LapView>,
    /// Crossings that do not count, kept so they can be restored.
    pub uncounted: Vec<UncountedView>,
    /// Passes another timer at the start/finish heard that the counted timer has no
    /// crossing for, in time order. Empty for a race with no alternates.
    pub missed: Vec<MissedPassView>,
    /// The seat as each other timer at the start/finish heard it: every one but the
    /// counted timer. Empty for a race with no alternates.
    pub other_timers: Vec<TimerSeatView>,
    /// Split times and speeds, lap by lap, for the laps that have any. The lap being
    /// flown now comes last.
    pub splits: Vec<LapSplitsView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub best_lap_micros: Option<i64>,
    /// From the start of lap 1 to the last counted crossing.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub total_micros: Option<i64>,
}

/// One spell of one pilot on an open seat they took (check-in).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct StintView {
    pub pilot: PilotId,
    /// Whether the pilot still has the seat.
    pub open: bool,
    /// The laps that are the pilot's: from their first crossing after taking the seat,
    /// until the stint ended.
    pub laps: Vec<LapView>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional, type = "number")]
    pub best_lap_micros: Option<i64>,
}

/// One crossing: the log entry that made it, and when, on the timer's clock.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct CrossingView {
    pub crossing: LogRef,
    pub at: SourceTime,
}

/// One timed interval between two counted crossings.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct LapView {
    /// The crossing that ended it. Rulings about this lap name this crossing.
    pub crossing: LogRef,
    pub started_at: SourceTime,
    pub ended_at: SourceTime,
    #[ts(type = "number")]
    pub micros: i64,
    /// A marked restart: it has no lap time and does not count.
    pub restart: bool,
    /// The timer restarted between the two crossings, so the time between them is not
    /// known. Like a restart it has no lap time and does not count.
    pub timer_restarted: bool,
    /// The seat was quiet for as long as the format's "new lap after a gap" time. Like a
    /// restart it has no lap time and does not count.
    #[serde(default)]
    pub gap: bool,
}

/// Why a crossing does not count.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub enum UncountedWhy {
    /// A person removed it.
    Removed,
    /// The minimum lap time filtered it out.
    UnderMinLap,
    /// It came before the start tone.
    BeforeStart,
}

/// A crossing that does not count.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct UncountedView {
    pub crossing: LogRef,
    pub at: SourceTime,
    pub why: UncountedWhy,
    /// The label picked when it was removed, if any.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub reason: Option<RemovalReason>,
}

/// One protest.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct ProtestView {
    pub protest: ProtestId,
    pub race: RaceId,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub by: Option<PilotId>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub note: Option<String>,
    /// Absent while the protest is open.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub outcome: Option<ProtestOutcome>,
}

/// A pilot who has reached a phase's false start limit.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize, TS)]
#[ts(export, export_to = "bindings/")]
pub struct ProposedDisqualificationView {
    pub phase: PhaseId,
    pub pilot: PilotId,
    pub false_starts: u32,
    pub limit: u32,
}

impl EventView {
    /// Work the snapshot out from an event's state at `now` (epoch microseconds).
    pub fn build(state: &EventState, now: i64) -> Self {
        let results = state.results();
        let phases = state
            .tree
            .iter()
            .map(|def| {
                let empty = PhaseResult::default();
                let result = results.get(&def.id).unwrap_or(&empty);
                let set = state.rulings.positions_set(&def.id);
                PhaseView {
                    def: def.clone(),
                    format: state.tree.format_for(&def.id).cloned(),
                    locked: state.rulings.is_locked(&state.tree, &def.id),
                    locked_here: state.rulings.is_locked_here(&def.id),
                    waiting: result.waiting,
                    complete: result.complete,
                    director_done: state.rulings.director_done(&def.id),
                    signup: state.signup_sheet(&def.id, &results).map(SignupView::of),
                    field: result.field.clone(),
                    lineup: result
                        .lineup
                        .iter()
                        .map(|seat| SeatView {
                            adapter: seat.adapter.clone(),
                            seat: seat.seat.clone(),
                            who: match &seat.who {
                                SeatWho::Pilot(pilot) => SeatWhoView::Pilot(pilot.clone()),
                                SeatWho::Open => SeatWhoView::Open,
                                SeatWho::Nobody => SeatWhoView::Nobody,
                                SeatWho::Waiting { phase, position } => SeatWhoView::Waiting {
                                    phase: phase.clone(),
                                    position: *position,
                                },
                            },
                        })
                        .collect(),
                    ranking: result
                        .ranking
                        .iter()
                        .map(|placed| PlacedView {
                            pilot: placed.pilot.clone(),
                            position: placed.position,
                            disqualified: placed.disqualified,
                            position_set: set.iter().any(|(pilot, _)| pilot == &placed.pilot),
                            flew: placed.result.flew,
                            wins: placed.result.wins,
                            points: placed.result.points,
                            laps: placed.result.laps,
                            best_lap_micros: placed.result.best_lap_micros,
                            best_finish: placed.result.best_finish,
                            last_finish: placed.result.last_finish,
                        })
                        .collect(),
                }
            })
            .collect();

        Self {
            cursor: state.applied,
            now,
            lap_rules: state.lap_rules,
            timing: state.timing.clone(),
            pilots: state.event_pilots.clone(),
            rosters: state
                .rosters
                .iter()
                .map(|(class, pilots)| RosterView {
                    class: class.clone(),
                    pilots: pilots.clone(),
                    counted_phases: state.counted_phases(class),
                    phases: state
                        .class_phase_list(class)
                        .into_iter()
                        .map(|(phase, counts)| ClassPhaseView { phase, counts })
                        .collect(),
                    standings: state
                        .class_standings(class, &results)
                        .into_iter()
                        .map(|place| ClassPlaceView {
                            pilot: place.pilot,
                            position: place.position,
                            placed_by: place.placed_by,
                        })
                        .collect(),
                })
                .collect(),
            phases,
            races: state
                .races
                .iter()
                .map(|race| race_view(state, race))
                .collect(),
            current_race: state.races.undecided().map(|race| race.setup.race.clone()),
            on_timer: state.on_timer(),
            queue: state.queue(&results),
            protests: state
                .rulings
                .protests()
                .map(|(id, protest)| ProtestView {
                    protest: id.clone(),
                    race: protest.race.clone(),
                    by: protest.by.clone(),
                    note: protest.note.clone(),
                    outcome: protest.outcome,
                })
                .collect(),
            proposed_disqualifications: state
                .rulings
                .proposed_disqualifications(&state.tree, &state.races)
                .into_iter()
                .map(|proposed| ProposedDisqualificationView {
                    phase: proposed.phase,
                    pilot: proposed.pilot,
                    false_starts: proposed.false_starts,
                    limit: proposed.limit,
                })
                .collect(),
        }
    }
}

/// The named pilots of a running race in the order they are on the track, the leader
/// first (see [`RaceSeatView::track_position`]). Empty unless the race is running and has
/// split gates: without them this is just the lap count, which `finish` already gives.
///
/// A pilot's progress is every crossing that counted, then the furthest split gate heard
/// on the lap they are flying. Level on that, whoever made their last pass first leads.
/// A pilot nobody has heard yet is behind everyone who was, in lineup order.
fn track_positions(state: &EventState, race: &Race, laps: &[SeatLaps]) -> Vec<PilotId> {
    let Some(timing) = race.setup.timing.as_ref().filter(|t| !t.splits.is_empty()) else {
        return Vec::new();
    };
    if race.state != RaceState::Running {
        return Vec::new();
    }
    /// Most gates passed first, then the earliest last pass, then lineup order.
    type Progress = (std::cmp::Reverse<(usize, u32)>, i64, usize, PilotId);
    let mut order: Vec<Progress> = race
        .setup
        .lineup
        .iter()
        .zip(laps)
        .enumerate()
        .filter(|(_, (entry, _))| entry.adapter == timing.primary)
        .filter_map(|(index, (entry, laps))| {
            let pilot = entry.pilot.clone()?;
            let crossings = usize::from(laps.hole_shot.is_some()) + laps.intervals.len();
            let last_crossing = laps
                .intervals
                .last()
                .map(|lap| lap.ended_at)
                .or(laps.hole_shot.map(|(_, at)| at));
            // The lap in the air: the furthest gate heard on it.
            let in_air = state
                .laps
                .splits(&race.setup.race, &entry.seat, laps)
                .into_iter()
                .find(|lap| lap.lap_end.is_none())
                .and_then(|lap| lap.splits.into_iter().max_by_key(|split| split.gate));
            let gate = in_air.as_ref().map_or(0, |split| split.gate);
            let last = in_air.map(|split| split.at).or(last_crossing);
            Some((
                std::cmp::Reverse((crossings, gate)),
                last.map_or(i64::MAX, |at| at.micros),
                index,
                pilot,
            ))
        })
        .collect();
    order.sort();
    order.into_iter().map(|(_, _, _, pilot)| pilot).collect()
}

fn uncounted_view(uncounted: &UncountedCrossing) -> UncountedView {
    let (why, reason) = match uncounted.why {
        Uncounted::Removed(reason) => (UncountedWhy::Removed, reason),
        Uncounted::UnderMinLap => (UncountedWhy::UnderMinLap, None),
        Uncounted::BeforeStart => (UncountedWhy::BeforeStart, None),
    };
    UncountedView {
        crossing: uncounted.crossing,
        at: uncounted.at,
        why,
        reason,
    }
}

fn race_view(state: &EventState, race: &Race) -> RaceView {
    let id = &race.setup.race;
    let end = state
        .format_for(&race.setup.heat)
        .map(|format| format.race.end);
    let laps: Vec<SeatLaps> = race
        .setup
        .lineup
        .iter()
        .map(|entry| {
            let filters = state.filters_for(race, &entry.adapter);
            state.laps.seat(id, &entry.adapter, &entry.seat, filters)
        })
        .collect();
    // The timers at the start/finish, the one the laps are counted from, and how each
    // seat's passes compare between them.
    let lap_timers: Vec<AdapterId> = race
        .setup
        .timing
        .iter()
        .filter(|timing| !timing.alternates.is_empty())
        .flat_map(|timing| {
            std::iter::once(&timing.primary).chain(timing.alternates.iter().map(|a| &a.adapter))
        })
        .cloned()
        .collect();
    let counted: Option<AdapterId> = race
        .setup
        .timing
        .as_ref()
        .map(|timing| state.laps.lap_timer(id).unwrap_or(&timing.primary).clone());
    let is_primary = |entry: &gridfpv_events::LineupEntry| {
        race.setup
            .timing
            .as_ref()
            .is_some_and(|timing| timing.primary == entry.adapter)
    };
    let compared: Vec<Option<gridfpv_engine::laps::Compared>> = race
        .setup
        .lineup
        .iter()
        .map(|entry| {
            let filters = state.filters_for(race, &entry.adapter);
            state.laps.compare(id, &entry.adapter, &entry.seat, filters)
        })
        .collect();
    let heard: Vec<TimerHitsView> = lap_timers
        .iter()
        .filter_map(|timer| {
            let (mut heard, mut passes, mut any) = (0, 0, false);
            for seat in compared.iter().flatten() {
                if let Some(hits) = seat.heard.iter().find(|hits| &hits.timer == timer) {
                    heard += hits.heard;
                    passes += seat.passes;
                    any = true;
                }
            }
            any.then(|| TimerHitsView {
                timer: timer.clone(),
                heard,
                passes,
            })
        })
        .collect();
    let track = track_positions(state, race, &laps);
    // The order so far, among named pilots, with lineup order as the last tie-break.
    let entries: Vec<RaceEntry> = race
        .setup
        .lineup
        .iter()
        .zip(&laps)
        .filter_map(|(entry, laps)| {
            Some(RaceEntry {
                pilot: entry.pilot.clone()?,
                laps: laps.clone(),
            })
        })
        .collect();
    let seed_of = |pilot: &PilotId| {
        race.setup
            .lineup
            .iter()
            .position(|entry| entry.pilot.as_ref() == Some(pilot))
            .unwrap_or(usize::MAX)
    };
    let finish = race_finish(&entries, &end.unwrap_or(EndCondition::Open), seed_of);

    RaceView {
        race: id.clone(),
        heat: race.setup.heat.clone(),
        state: match race.state {
            RaceState::Staging => RaceStateView::Staging,
            RaceState::Running => RaceStateView::Running,
            RaceState::Stopped => RaceStateView::Stopped,
            RaceState::Saved => RaceStateView::Saved,
            RaceState::Discarded => RaceStateView::Discarded,
        },
        owner: race.setup.owner,
        end,
        tone_at: race.tone_at,
        started_at: race.started_at,
        stopped_at: race.stopped_at,
        video: state.videos.get(id).map(|video| {
            let (overlay, overlaid_file) = overlay_state(video, &laps_key(&laps));
            let old_overlaid_file = match overlaid_file {
                Some(_) => None,
                None => any_overlaid_file(video),
            };
            RaceVideoView {
                file: video.file.clone(),
                first_frame_at: video.first_frame_at,
                clean: video.clean,
                overlaid_file,
                old_overlaid_file,
                overlaid_first_frame_at: overlaid(video).map(|(_, first)| first),
                overlay,
            }
        }),
        needs_marshal: race.needs_marshal,
        note: race.note.clone(),
        discard_reason: race.discard_reason,
        locked: state.rulings.race_is_locked(&state.tree, &state.races, id),
        timing: race.setup.timing.as_ref().map(|timing| RaceTimingView {
            primary: timing.primary.clone(),
            alternates: timing
                .alternates
                .iter()
                .map(|source| source.adapter.clone())
                .collect(),
            splits: timing.splits.iter().map(|gate| gate.name.clone()).collect(),
            traps: timing.traps.clone(),
            speed_unit: timing.speed_unit,
            lap_timer: counted.clone().unwrap_or_else(|| timing.primary.clone()),
            lap_timer_auto: state.laps.lap_timer_is_auto(id),
            heard: heard.clone(),
        }),
        seats: race
            .setup
            .lineup
            .iter()
            .zip(&laps)
            .zip(&compared)
            .map(|((entry, laps), compared)| RaceSeatView {
                adapter: entry.adapter.clone(),
                seat: entry.seat.clone(),
                pilot: entry.pilot.clone(),
                start_at: state
                    .starts_on_timer
                    .get(&(id.clone(), entry.adapter.clone()))
                    .map(|(at, _)| *at),
                false_start: entry
                    .pilot
                    .as_ref()
                    .is_some_and(|pilot| state.rulings.has_false_start(id, pilot)),
                out: entry
                    .pilot
                    .as_ref()
                    .is_some_and(|pilot| state.rulings.is_out(id, pilot)),
                holder: state
                    .check_ins
                    .holder(id, &entry.adapter, &entry.seat)
                    .cloned(),
                stints: state
                    .check_ins
                    .stints(id, &entry.adapter, &entry.seat)
                    .iter()
                    .map(|stint| {
                        let theirs: Vec<_> = stint.laps(laps).collect();
                        StintView {
                            pilot: stint.pilot.clone(),
                            open: stint.is_open(),
                            best_lap_micros: theirs.iter().map(|lap| lap.micros()).min(),
                            laps: theirs.into_iter().map(lap_view).collect(),
                        }
                    })
                    .collect(),
                finish: entry.pilot.as_ref().and_then(|pilot| {
                    finish
                        .iter()
                        .find(|line| &line.pilot == pilot)
                        .map(|line| line.position)
                }),
                track_position: entry
                    .pilot
                    .as_ref()
                    .and_then(|pilot| track.iter().position(|ahead| ahead == pilot))
                    .map(|index| index as u32 + 1),
                hole_shot: laps
                    .hole_shot
                    .map(|(crossing, at)| CrossingView { crossing, at }),
                laps: laps.intervals.iter().map(lap_view).collect(),
                uncounted: laps.uncounted.iter().map(uncounted_view).collect(),
                missed: compared
                    .iter()
                    .flat_map(|compared| &compared.missed)
                    .map(|missed| MissedPassView {
                        crossing: missed.crossing,
                        at: missed.at,
                        timer: missed.timer.clone(),
                    })
                    .collect(),
                other_timers: lap_timers
                    .iter()
                    .filter(|timer| is_primary(entry) && Some(*timer) != counted.as_ref())
                    .map(|timer| {
                        let filters = state.filters_for(race, &entry.adapter);
                        let heard = state.laps.seat_heard_by(
                            id,
                            &entry.adapter,
                            &entry.seat,
                            filters,
                            timer,
                        );
                        TimerSeatView {
                            timer: timer.clone(),
                            hole_shot: heard
                                .hole_shot
                                .map(|(crossing, at)| CrossingView { crossing, at }),
                            laps: heard.intervals.iter().map(lap_view).collect(),
                            uncounted: heard.uncounted.iter().map(uncounted_view).collect(),
                        }
                    })
                    .collect(),
                // Splits belong to the primary's seats: the other timers are matched
                // to those.
                splits: match &race.setup.timing {
                    Some(timing) if timing.primary == entry.adapter => state
                        .laps
                        .splits(id, &entry.seat, laps)
                        .into_iter()
                        .map(|lap| LapSplitsView {
                            pilot: match (lap.lap_end, &entry.pilot) {
                                (None, None) => {
                                    // The crossing the lap in the air started at.
                                    let started = laps
                                        .intervals
                                        .last()
                                        .map(|last| last.end)
                                        .or(laps.hole_shot.map(|(crossing, _)| crossing));
                                    state
                                        .check_ins
                                        .stints(id, &entry.adapter, &entry.seat)
                                        .last()
                                        .filter(|stint| stint.is_open())
                                        .filter(|stint| {
                                            started.is_some_and(|at| at.0 > stint.from.0)
                                        })
                                        .map(|stint| stint.pilot.clone())
                                }
                                _ => None,
                            },
                            crossing: lap.lap_end,
                            started_at: lap.started_at,
                            splits: lap
                                .splits
                                .iter()
                                .map(|split| SplitView {
                                    gate: split.gate,
                                    at: split.at,
                                    micros: split.micros,
                                })
                                .collect(),
                            speeds: lap
                                .speeds
                                .iter()
                                .map(|speed| SpeedView {
                                    trap: speed.trap,
                                    micros: speed.micros,
                                    mm_per_s: speed.mm_per_s,
                                })
                                .collect(),
                        })
                        .collect(),
                    _ => Vec::new(),
                },
                best_lap_micros: laps.best_lap_micros(),
                total_micros: laps.total_micros(),
            })
            .collect(),
    }
}

/// One interval of a seat, as the view shows it.
fn lap_view(lap: &gridfpv_engine::laps::Lap) -> LapView {
    LapView {
        crossing: lap.end,
        started_at: lap.started_at,
        ended_at: lap.ended_at,
        micros: lap.micros(),
        restart: lap.kind == LapKind::Restart,
        timer_restarted: lap.kind == LapKind::TimerRestarted,
        gap: lap.kind == LapKind::Gap,
    }
}

#[cfg(test)]
mod track_tests {
    use super::*;
    use gridfpv_events::{
        Event, GateIndex, LineupEntry, Pass, RaceId, RaceSetup, RaceTiming, SeatPair, SplitGate,
        StartOwner, TimingSource,
    };

    const S: i64 = 1_000_000;

    fn id(name: &str) -> AdapterId {
        AdapterId(name.into())
    }

    fn race() -> RaceId {
        RaceId("heat#1".into())
    }

    /// Three pilots on the gate's seats 0 to 2, with two split gates on the course. All
    /// three clocks are the Director's, so a time below is a moment of the race.
    struct Track {
        state: EventState,
        next: u64,
    }

    impl Track {
        fn new(splits: usize) -> Self {
            let source = |timer: &str| TimingSource {
                adapter: id(timer),
                gate: GateIndex::LAP,
                seats: (0..3)
                    .map(|seat| SeatPair {
                        seat: SeatRef(seat.to_string()),
                        theirs: SeatRef(seat.to_string()),
                    })
                    .collect(),
            };
            let mut track = Self {
                state: EventState::new(),
                next: 0,
            };
            for timer in ["gate", "far", "back"] {
                track.log(Event::ClockOffset {
                    adapter: id(timer),
                    offset_micros: 0,
                    error_micros: 100,
                });
            }
            track.log(Event::RaceStarted {
                setup: RaceSetup {
                    race: race(),
                    heat: PhaseId("heat".into()),
                    lineup: ["ana", "bo", "cy"]
                        .iter()
                        .enumerate()
                        .map(|(seat, pilot)| LineupEntry {
                            adapter: id("gate"),
                            seat: SeatRef(seat.to_string()),
                            pilot: Some(PilotId((*pilot).into())),
                        })
                        .collect(),
                    owner: StartOwner::Grid,
                    timing: Some(RaceTiming {
                        primary: id("gate"),
                        alternates: Vec::new(),
                        splits: ["far", "back"][..splits]
                            .iter()
                            .map(|timer| SplitGate {
                                name: (*timer).into(),
                                sources: vec![source(timer)],
                            })
                            .collect(),
                        traps: Vec::new(),
                        speed_unit: Default::default(),
                    }),
                },
            });
            track
        }

        fn log(&mut self, event: Event) {
            self.state.apply(self.next, Some(0), &event);
            self.next += 1;
        }

        fn pass(&mut self, timer: &str, seat: u32, at: i64) {
            self.log(Event::Pass(Pass {
                adapter: id(timer),
                seat: SeatRef(seat.to_string()),
                at: SourceTime::from_micros(at),
                sequence: None,
                gate: GateIndex::LAP,
                signal: None,
                race: Some(race()),
            }));
        }

        /// Each pilot's track position, in lineup order.
        fn positions(&self) -> Vec<Option<u32>> {
            EventView::build(&self.state, 0).races[0]
                .seats
                .iter()
                .map(|seat| seat.track_position)
                .collect()
        }
    }

    #[test]
    fn before_anyone_is_heard_the_order_is_the_lineup() {
        assert_eq!(Track::new(2).positions(), vec![Some(1), Some(2), Some(3)]);
    }

    #[test]
    fn a_pass_at_a_split_gate_puts_a_pilot_ahead_before_the_lap_ends() {
        let mut track = Track::new(2);
        // All three through the start/finish, cy first.
        track.pass("gate", 2, 10 * S);
        track.pass("gate", 0, 11 * S);
        track.pass("gate", 1, 12 * S);
        assert_eq!(track.positions(), vec![Some(2), Some(3), Some(1)]);
        // Bo is first to the far end: bo leads, though nobody has finished a lap.
        track.pass("far", 1, 15 * S);
        assert_eq!(track.positions(), vec![Some(3), Some(1), Some(2)]);
        // Ana gets there too, later than bo. Cy is still behind both.
        track.pass("far", 0, 16 * S);
        assert_eq!(track.positions(), vec![Some(2), Some(1), Some(3)]);
        // Ana is first to the second gate.
        track.pass("back", 0, 18 * S);
        assert_eq!(track.positions(), vec![Some(1), Some(2), Some(3)]);
    }

    #[test]
    fn a_finished_lap_beats_any_split_on_the_lap_before() {
        let mut track = Track::new(2);
        for seat in 0..3 {
            track.pass("gate", seat, 10 * S + i64::from(seat));
        }
        track.pass("far", 0, 14 * S);
        track.pass("back", 0, 17 * S);
        // Cy was not heard at either split gate, and still finishes the lap first.
        track.pass("gate", 2, 20 * S);
        assert_eq!(track.positions(), vec![Some(2), Some(3), Some(1)]);
        // Ana finishes the lap after cy: level on gates, cy got there first.
        track.pass("gate", 0, 21 * S);
        assert_eq!(track.positions(), vec![Some(2), Some(3), Some(1)]);
        // Ana reaches the far end on lap 2 and leads again.
        track.pass("far", 0, 24 * S);
        assert_eq!(track.positions(), vec![Some(1), Some(3), Some(2)]);
    }

    #[test]
    fn there_is_no_track_position_without_split_gates_or_once_the_race_stops() {
        let mut plain = Track::new(0);
        plain.pass("gate", 0, 10 * S);
        assert_eq!(plain.positions(), vec![None, None, None]);

        let mut track = Track::new(1);
        track.pass("gate", 0, 10 * S);
        assert_eq!(track.positions(), vec![Some(1), Some(2), Some(3)]);
        track.log(Event::RaceStopped { race: race() });
        assert_eq!(track.positions(), vec![None, None, None]);
    }

    #[test]
    fn a_visitor_is_given_the_track_position() {
        let mut track = Track::new(1);
        track.pass("gate", 1, 10 * S);
        let shown = crate::spectate::for_visitors(EventView::build(&track.state, 0));
        let positions: Vec<Option<u32>> = shown.races[0]
            .seats
            .iter()
            .map(|seat| seat.track_position)
            .collect();
        assert_eq!(positions, vec![Some(2), Some(1), Some(3)]);
    }
}

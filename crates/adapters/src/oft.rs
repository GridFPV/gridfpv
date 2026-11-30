//! The OFT adapter: an Open FPV Timer's messages, translated to Grid's events.
//!
//! OFT is specified in the `open-fpv-timer` project (`oft-spec/oft-spec.md`, protocol v1
//! under `/oft/v1`). A Timer always listens and always reports: it has no notion of a race.
//! It sends a `hello` when a client connects, then `crossing`, `samples` and `status`
//! messages on one WebSocket. Grid owns the race; the Timer only says when a seat crossed
//! the gate.
//!
//! This module is the **pure** half: parse a message, keep the little state that needs
//! keeping, and give back events. It opens no socket and reads no clock, so it is tested
//! with messages copied from the spec and from `oftd`. The half that holds the connection
//! lives in the Director.
//!
//! What is translated so far (conformance level L1):
//!
//! - `hello` → [`Event::AdapterConnected`], a [`Event::SessionStarted`] when the Timer has
//!   booted since the last one (its clock began again), and a [`Event::SeatSeen`] for each
//!   seat.
//! - `crossing` → [`Event::Pass`] at `t_mid`, the lap instant (spec §8).
//! - `pong` → a clock sample for [`ClockFit`], which maps the Director's clock onto the
//!   Timer's so the start tone can be placed on the Timer's clock.
//!
//! - `samples` → [`Event::SignalChunk`], with every level exactly as the Timer sent it, in
//!   the unit of the Node that measured it (spec v0.8: tenths of a dB, or millivolts; see
//!   [`OftAdapter::unit`]). The Director does not log all of them: [`SignalBuffer`]
//!   decides which, so a race's signal is kept and idle hours are not.
//!
//! `status` gives no events: its per-seat levels are for the Tune screen, live, and are
//! never logged. [`OftConfig`] is the Timer's settings as `/config` reads and writes them.
//!
//! `control` gives no events either (spec v0.9, §6.6). One client at a time may change a
//! Timer; the Timer says on every stream who that is. [`claim`] is what Grid sends to be
//! that client, and [`ControlStanding`] is where a `control` message leaves Grid.

use std::collections::{BTreeMap, BTreeSet, VecDeque};

use gridfpv_events::{
    AdapterId, Event, GateIndex, Pass, SeatRef, SessionId, SignalChunk, SignalContext, SignalUnit,
    SourceTime,
};
use serde::{Deserialize, Serialize};

use crate::{Adapter, Capabilities};

/// One seat in a Timer's `hello` or `/info`.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OftSeat {
    /// The seat's index on the Timer.
    pub seat: u32,
    /// The seat's actual sample rate. More seats on one Node means a lower rate each.
    #[serde(default)]
    pub rate_hz: u32,
}

/// One Node (receiver) in a Timer's `hello` or `/info`. Only what Grid reads is kept.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct OftNode {
    /// The Node's id, as `status.seats[].node` names it.
    #[serde(default)]
    pub id: String,
    /// What the Node's level numbers measure (spec v0.8). Absent on an older Timer, which
    /// means tenths of a dB.
    #[serde(default)]
    pub level: Option<OftLevel>,
    /// The most seats the Node can serve. Absent on a Timer that does not say.
    #[serde(default)]
    pub max_seats: Option<u32>,
}

/// The unit of a Node's levels: multiply a level by `scale` and label it with `unit`.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct OftLevel {
    pub unit: String,
    #[serde(default)]
    pub scale: Option<f64>,
}

/// The body of `GET /oft/v1/info`, as far as Grid reads it: the same Nodes a `hello` lists.
#[derive(Debug, Clone, PartialEq, Deserialize)]
pub struct OftInfo {
    #[serde(default)]
    pub nodes: Vec<OftNode>,
    #[serde(default)]
    pub calibrated: bool,
    /// Where the Timer's own page is (spec v0.12): absolute, or relative to the address the
    /// Timer was reached at. Absent: the Timer has no such page. See [`manage_page`].
    #[serde(default)]
    pub manage_url: Option<String>,
}

/// The full address of a Timer's own page, from the `manage_url` in its `/info` and the
/// `host:port` Grid reached it at (spec §6.3). `None` when the Timer gave none, or gave
/// something that is not a web address: only `http` and `https` are let through, because
/// a console shows this as a link.
pub fn manage_page(address: &str, manage_url: Option<&str>) -> Option<String> {
    let url = manage_url?.trim();
    if url.chars().any(|c| c.is_control() || c.is_whitespace()) {
        return None;
    }
    let lower = url.to_ascii_lowercase();
    if lower.starts_with("http://") || lower.starts_with("https://") {
        return Some(url.to_owned());
    }
    if url.starts_with("//") {
        return Some(format!("http:{url}"));
    }
    // Anything else with a scheme ("javascript:", "file:") is not a page to link to.
    let first = url.split(['/', '?', '#']).next().unwrap_or("");
    if first.contains(':') {
        return None;
    }
    let path = url.strip_prefix('/').unwrap_or(url);
    Some(format!("http://{address}/{path}"))
}

/// Grid's unit for a Node's levels. Grid keeps levels as whole numbers exactly as sent, so
/// it knows a unit by its name **and** its scale: tenths of a dB, or whole millivolts. Any
/// other unit is kept as plain counts, shown as the numbers the Timer sent with no unit
/// claimed for them.
fn unit_of(level: Option<&OftLevel>, calibrated: bool) -> SignalUnit {
    let db = if calibrated {
        SignalUnit::TenthsDbm
    } else {
        SignalUnit::TenthsDb
    };
    let Some(level) = level else {
        // No unit given: an older Timer, where every level is tenths of a dB.
        return db;
    };
    let near = |scale: f64| (level.scale.unwrap_or(scale) - scale).abs() < 1e-9;
    match level.unit.as_str() {
        "dB" if near(0.1) => db,
        "mV" if near(1.0) => SignalUnit::Millivolts,
        _ => SignalUnit::Counts,
    }
}

/// One seat's levels right now, from a `status` message, in the unit of the seat's Node.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OftSeatStatus {
    pub seat: u32,
    /// The id of the Node serving the seat (spec v0.8). Absent on an older Timer.
    #[serde(default)]
    pub node: Option<String>,
    /// The latest signal level.
    #[serde(default)]
    pub rssi: Option<i32>,
    /// The tracked noise floor.
    #[serde(default)]
    pub floor: Option<i32>,
    /// The level that opens a crossing, as the Timer is using it now.
    #[serde(default)]
    pub enter: i32,
    /// The level that closes it.
    #[serde(default)]
    pub exit: i32,
    /// Whether the seat is inside a crossing right now.
    #[serde(default)]
    pub crossing: bool,
}

/// One seat in a Timer's settings.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OftSeatConfig {
    pub seat: u32,
    pub freq_mhz: u32,
    pub enabled: bool,
    /// The seat's own threshold (protocol v0.4, a Timer whose `config` capability has
    /// `seat_thresholds`). Absent means the seat uses the Timer-wide one. Never sent as
    /// `null`: the Timer reads back an absent key, and a write is checked against that.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub threshold: Option<OftThreshold>,
}

/// How a Timer sets its crossing levels. Values are in the level unit of the Node serving
/// the seat (spec v0.8): 150 is 15 dB on a Node that reports dB, and 150 mV on one that
/// reports millivolts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "mode", rename_all = "snake_case")]
pub enum OftThreshold {
    /// Enter at the noise floor plus `snr_enter`; exit `hysteresis` below that.
    Auto { snr_enter: i32, hysteresis: i32 },
    /// Fixed enter and exit levels.
    Manual { enter: i32, exit: i32 },
}

/// A Timer's settings: the body of `GET` and `PUT /oft/v1/config` (spec §6.3). The top-level
/// threshold is the Timer-wide one. From spec v0.4 a seat may carry its own. A `PUT`
/// replaces the whole config, so per-seat thresholds must be sent every time or they are
/// cleared.
///
/// Spec v0.5 dropped `seats_per_node`: how seats are spread over Nodes is the Timer's job.
/// Grid does not read it from an older Timer and never sends it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct OftConfig {
    pub seats: Vec<OftSeatConfig>,
    pub threshold: OftThreshold,
    pub min_lap_ms: u32,
    /// How long the signal must stay below the exit level before a crossing closes, in
    /// milliseconds (protocol v0.4, capability `config.exit_hold_ms`). Absent on a Timer
    /// that does not have the setting. A `PUT` without it puts the Timer's default back,
    /// so what was read is always sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub exit_hold_ms: Option<u32>,
    /// The pass window, in milliseconds (protocol v0.6, capability
    /// `config.pass_window_ms`): crossings that start within this long of the first are one
    /// pass, and the Timer reports only the strongest. `0` is off. Absent on a Timer that
    /// does not have the setting. A `PUT` without it switches the window off, so what was
    /// read is always sent.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub pass_window_ms: Option<u32>,
}

/// The capabilities Grid reads from a Timer's `hello` (spec §6.2). An absent key means the
/// Timer cannot do it.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
pub struct OftCapabilities {
    #[serde(default)]
    pub config: OftConfigCapability,
    /// Whether one client at a time may change the Timer (spec v0.9, §6.6). The key has no
    /// values of its own: being there is the whole of it.
    #[serde(default, deserialize_with = "present")]
    pub control: bool,
}

/// A capability with nothing inside it: `true` when the key is there, whatever it holds.
fn present<'de, D: serde::Deserializer<'de>>(deserializer: D) -> Result<bool, D::Error> {
    serde::de::IgnoredAny::deserialize(deserializer).map(|_| true)
}

/// A claim that holds control of a Timer, as a `control` message names it.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub struct OftHolder {
    /// The claim's id. Not reused while the Timer runs.
    pub id: u32,
    /// The name the client claimed under, for people to read.
    #[serde(default)]
    pub name: String,
}

/// Who may change a Timer, as one `control` message leaves it for the stream it came on.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum ControlStanding {
    /// Nobody holds control, so any client may write.
    Nobody,
    /// This stream's own claim holds control. Writes carry `key`.
    Ours { key: String },
    /// Another client holds control. Its name is for people to read.
    Other { name: String },
}

impl ControlStanding {
    /// Read a `control` message's fields. `holder` is the claim that holds control,
    /// `claim` is this stream's own claim, and `key` is only sent to the holder.
    pub fn read(holder: Option<&OftHolder>, claim: Option<u32>, key: Option<&str>) -> Self {
        match (holder, key) {
            (None, _) => Self::Nobody,
            (Some(holder), Some(key)) if Some(holder.id) == claim => Self::Ours {
                key: key.to_owned(),
            },
            (Some(holder), _) => Self::Other {
                name: holder.name.clone(),
            },
        }
    }
}

/// The longest name a claim can have (spec §6.6).
pub const CLAIM_NAME_MAX: usize = 32;

/// A name to claim control under: `wanted` with everything a Timer would drop taken out
/// (anything but printable ASCII, and `"` and `\`), cut to [`CLAIM_NAME_MAX`]. Grid cleans
/// the name itself so the name it shows people is the one the Timer lists.
pub fn claim_name(wanted: &str) -> String {
    let name: String = wanted
        .trim()
        .chars()
        .filter(|c| (' '..='~').contains(c) && *c != '"' && *c != '\\')
        .take(CLAIM_NAME_MAX)
        .collect();
    let name = name.trim_end();
    if name.is_empty() {
        "GridFPV".to_owned()
    } else {
        name.to_owned()
    }
}

/// The message that claims control of a Timer under `name` (spec §6.6). With the `key` of
/// a claim Grid held before the link dropped, the Timer gives that claim back.
pub fn claim(name: &str, key: Option<&str>) -> String {
    let mut message = serde_json::json!({ "type": "control", "claim": claim_name(name) });
    if let Some(key) = key {
        message["key"] = key.into();
    }
    message.to_string()
}

/// What a Timer's `/config` accepts.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default, Deserialize)]
pub struct OftConfigCapability {
    /// Whether each seat can carry its own threshold (spec v0.4).
    #[serde(default)]
    pub seat_thresholds: bool,
    /// Whether `/config/save` works: the Timer can keep its settings across a restart.
    #[serde(default)]
    pub persist: bool,
    /// Whether the Timer has a pass window (spec v0.6).
    #[serde(default)]
    pub pass_window_ms: bool,
}

/// One message from a Timer's WebSocket. Fields Grid does not use are left out; unknown
/// fields and unknown message types are ignored, as the spec requires.
#[derive(Debug, Clone, PartialEq, Deserialize)]
#[serde(tag = "type", rename_all = "snake_case")]
pub enum OftMessage {
    /// Sent once on connect.
    Hello {
        /// The Timer's id ("oft-3fa2").
        #[serde(default)]
        timer: String,
        /// Changes every time the Timer boots. Crossing `seq` numbers restart with it.
        boot_id: String,
        /// The Timer's clock now, in microseconds since it booted.
        #[serde(default)]
        time_us: u64,
        #[serde(default)]
        seats: Vec<OftSeat>,
        /// Whether dB levels are tenths of a dBm (true) or relative tenths of a dB.
        #[serde(default)]
        calibrated: bool,
        /// The Timer's Nodes, each with the unit of its levels (spec v0.8). Empty while no
        /// Node has reported in, and on a Timer older than v0.8 that lists none.
        #[serde(default)]
        nodes: Vec<OftNode>,
        /// What the Timer can do. Only the keys Grid reads are picked out.
        #[serde(default)]
        capabilities: OftCapabilities,
    },
    /// A seat crossed the gate.
    Crossing {
        /// Counts up by one per crossing since boot.
        seq: u64,
        seat: u32,
        /// The lap instant: the middle of the crossing, on the Timer's clock.
        t_mid: u64,
        /// Peak level, in the unit of the seat's Node.
        #[serde(default)]
        peak: Option<i32>,
    },
    /// The answer to a `ping`: the Timer's clock now.
    Pong { time_us: u64 },
    /// A batch of signal samples for one seat.
    Samples {
        seat: u32,
        /// The Timer-clock time of the first sample.
        t0: u64,
        /// Microseconds between samples.
        dt_us: u32,
        /// Levels, in the unit of the seat's Node.
        p: Vec<i32>,
        /// The noise floor, in the same unit.
        #[serde(default)]
        nf: Option<i32>,
    },
    /// Periodic health, with each seat's levels right now.
    Status {
        #[serde(default)]
        seats: Vec<OftSeatStatus>,
        /// A number that changes whenever the Timer's settings, or whether they are saved,
        /// change (spec v0.9). It starts again when the Timer does. Absent on an older Timer.
        #[serde(default)]
        config_rev: Option<u32>,
        /// What is wrong with the Timer, as short names (spec v0.12, §6.3): `node_missing`,
        /// `safe_mode`, `crashed`, or a name Grid does not know. Empty: nothing is. Absent
        /// on an older Timer, which is not the same as empty.
        #[serde(default)]
        problems: Option<Vec<String>>,
        /// How many clients are on the Timer's stream right now, this one included. Absent
        /// on a Timer that does not say.
        #[serde(default)]
        clients: Option<u32>,
    },
    /// Who may change the Timer (spec v0.9, §6.6). Sent after `hello` and whenever it
    /// changes. See [`ControlStanding::read`].
    Control {
        #[serde(default)]
        holder: Option<OftHolder>,
        /// This stream's own claim.
        #[serde(default)]
        claim: Option<u32>,
        /// What the holder's writes must carry. Only on the holder's stream.
        #[serde(default)]
        key: Option<String>,
    },
    /// The Timer acknowledged a subscription.
    Ack {},
    /// The Timer refused something the client sent.
    Error {
        #[serde(default)]
        code: String,
        #[serde(default)]
        msg: String,
    },
    /// A message type this adapter does not know. Ignored.
    #[serde(other)]
    Unknown,
}

impl OftMessage {
    /// Parse one WebSocket text frame.
    pub fn parse(frame: &str) -> Result<Self, serde_json::Error> {
        serde_json::from_str(frame)
    }
}

/// The Grid seat handle for an OFT seat index. A handle, not a name: a console shows
/// "Seat 1" for seat 0.
pub fn seat_ref(seat: u32) -> SeatRef {
    SeatRef(seat.to_string())
}

/// The translator for one Timer.
#[derive(Debug, Clone)]
pub struct OftAdapter {
    id: AdapterId,
    /// The boot the `seq` numbers below belong to.
    boot_id: Option<String>,
    /// The highest crossing `seq` seen this boot.
    last_seq: Option<u64>,
    /// Whether the Timer said its dB levels are calibrated.
    calibrated: bool,
    /// The unit of each Node's levels, by Node id, as the Timer last listed them.
    node_units: BTreeMap<String, SignalUnit>,
    /// The Node serving each seat, from the Timer's `status` messages.
    seat_nodes: BTreeMap<u32, String>,
}

impl OftAdapter {
    /// A translator for the Timer Grid knows by `id`.
    pub fn new(id: AdapterId) -> Self {
        Self {
            id,
            boot_id: None,
            last_seq: None,
            calibrated: false,
            node_units: BTreeMap::new(),
            seat_nodes: BTreeMap::new(),
        }
    }

    /// Take the Timer's list of Nodes, from a `hello` or from `/info`. It replaces what was
    /// known: a Node can be swapped, or come back from a firmware update measuring in
    /// another unit.
    pub fn learn_nodes(&mut self, nodes: &[OftNode], calibrated: bool) {
        self.calibrated = calibrated;
        self.node_units = nodes
            .iter()
            .map(|node| (node.id.clone(), unit_of(node.level.as_ref(), calibrated)))
            .collect();
    }

    /// The unit of one seat's levels: the unit of the Node serving it (spec §6.4).
    ///
    /// Until a `status` has said which Node that is, the unit every listed Node shares is
    /// used; a Timer with one Node, or with Nodes all of one kind, is never in doubt. With
    /// no Node listed at all (an older Timer, or no Node yet) it is tenths of a dB, as the
    /// spec says.
    pub fn unit(&self, seat: u32) -> SignalUnit {
        let db = if self.calibrated {
            SignalUnit::TenthsDbm
        } else {
            SignalUnit::TenthsDb
        };
        if let Some(unit) = self
            .seat_nodes
            .get(&seat)
            .and_then(|node| self.node_units.get(node))
        {
            return *unit;
        }
        let mut units = self.node_units.values();
        match units.next() {
            Some(first) if units.all(|unit| unit == first) => *first,
            _ => db,
        }
    }

    /// The one unit every seat of the Timer reports in, when there is one. `None` while
    /// Nodes of different units serve its seats.
    pub fn shared_unit(&self) -> Option<SignalUnit> {
        let mut units = self.node_units.values();
        match units.next() {
            Some(first) => units.all(|unit| unit == first).then_some(*first),
            None => Some(self.unit(0)),
        }
    }

    /// Whether a `status` names a Node the Timer's last list did not have: a Node that
    /// reported in after the `hello`. The list should be read again (`/info`).
    pub fn has_unlisted_node(&self) -> bool {
        !self.unlisted_nodes().is_empty()
    }

    /// The Nodes a `status` names that the Timer's last list did not have.
    pub fn unlisted_nodes(&self) -> BTreeSet<String> {
        self.seat_nodes
            .values()
            .filter(|node| !self.node_units.contains_key(*node))
            .cloned()
            .collect()
    }

    /// The subscription to send after `hello`: every crossing after the last one seen, so a
    /// reconnect picks up what was missed. After a reboot, or on first contact, everything
    /// the Timer still holds.
    /// It also asks for every seat's signal at the Timer's full rate: Grid keeps signal as
    /// fine as the Timer has it.
    pub fn subscription(&self) -> String {
        let samples = r#""samples":{"seats":"all","decimate":1},"status":true"#;
        match self.last_seq {
            Some(seq) => {
                format!(r#"{{"type":"sub","crossings":{{"since":{seq}}},{samples}}}"#)
            }
            None => format!(r#"{{"type":"sub","crossings":{{}},{samples}}}"#),
        }
    }
}

impl Adapter for OftAdapter {
    type Raw = OftMessage;

    fn id(&self) -> &AdapterId {
        &self.id
    }

    fn capabilities(&self) -> Capabilities {
        Capabilities::none()
            .with_live_passes()
            .with_signal_context()
            .with_frequency_mgmt()
            .with_calibration()
    }

    fn translate(&mut self, raw: OftMessage) -> Vec<Event> {
        match raw {
            OftMessage::Hello {
                boot_id,
                seats,
                calibrated,
                nodes,
                ..
            } => {
                self.learn_nodes(&nodes, calibrated);
                // Which Node serves which seat is said again by the next `status`.
                self.seat_nodes.clear();
                let new_boot = self.boot_id.as_deref() != Some(boot_id.as_str());
                if new_boot {
                    // A new boot: the Timer's crossing numbers start again.
                    self.boot_id = Some(boot_id.clone());
                    self.last_seq = None;
                }
                let mut events = vec![Event::AdapterConnected {
                    adapter: self.id.clone(),
                }];
                if new_boot {
                    // The Timer's clock started again with this boot. Saying so in the log
                    // is what stops times from two boots being compared.
                    events.push(Event::SessionStarted {
                        adapter: self.id.clone(),
                        session: SessionId(boot_id),
                    });
                }
                events.extend(seats.into_iter().map(|seat| Event::SeatSeen {
                    adapter: self.id.clone(),
                    seat: seat_ref(seat.seat),
                }));
                events
            }
            OftMessage::Crossing {
                seq,
                seat,
                t_mid,
                peak,
            } => {
                // A replay after a reconnect repeats crossings already logged.
                if self.last_seq.is_some_and(|last| seq <= last) {
                    return Vec::new();
                }
                self.last_seq = Some(seq);
                vec![Event::Pass(Pass {
                    adapter: self.id.clone(),
                    seat: seat_ref(seat),
                    at: SourceTime::from_micros(i64::try_from(t_mid).unwrap_or(i64::MAX)),
                    sequence: Some(seq),
                    gate: GateIndex::LAP,
                    signal: peak.map(|level| SignalContext {
                        rssi_peak: Some(level as f32 / self.unit(seat).per_shown() as f32),
                    }),
                    race: None,
                })]
            }
            OftMessage::Samples {
                seat,
                t0,
                dt_us,
                p,
                nf,
            } => vec![Event::SignalChunk(SignalChunk {
                adapter: self.id.clone(),
                seat: seat_ref(seat),
                from: SourceTime::from_micros(i64::try_from(t0).unwrap_or(i64::MAX)),
                period_micros: dt_us,
                levels: p,
                unit: self.unit(seat),
                noise_floor: nf,
            })],
            OftMessage::Status { seats, .. } => {
                // No events: only which Node serves each seat is kept, for its unit.
                self.seat_nodes = seats
                    .into_iter()
                    .filter_map(|seat| Some((seat.seat, seat.node?)))
                    .collect();
                Vec::new()
            }
            OftMessage::Pong { .. }
            | OftMessage::Ack {}
            | OftMessage::Error { .. }
            | OftMessage::Control { .. }
            | OftMessage::Unknown => Vec::new(),
        }
    }
}

/// Maps the Director's clock onto a Timer's clock, from ping round trips.
///
/// Each sample is one `ping`: when it was sent and when the `pong` came back, both on the
/// Director's clock, and the Timer's clock in the `pong`. The Timer read its clock somewhere
/// inside the round trip; the middle is the best guess, and the error is at most half the
/// round trip. So the fit uses the sample with the **shortest round trip** (spec §7), out
/// of the latest [`ClockFit::WINDOW`] pings.
///
/// Lap times never use this: they come from the Timer's clock alone. It is used to place
/// the start tone, which the Director decides, on the Timer's clock.
#[derive(Debug, Clone, PartialEq, Eq, Default)]
pub struct ClockFit {
    /// The latest pings, oldest first: (Timer clock − Director clock, round trip).
    recent: std::collections::VecDeque<(i64, i64)>,
}

impl ClockFit {
    /// How many pings are kept. Two clocks drift apart (tens of microseconds a second is
    /// normal), so an old ping, however quick, stops being true. Only the latest ones count.
    pub const WINDOW: usize = 30;

    /// A fit with no samples yet.
    pub fn new() -> Self {
        Self::default()
    }

    /// Add one ping. Times are microseconds: `sent` and `received` on the Director's clock,
    /// `timer_us` from the `pong`. A sample that came back before it was sent is dropped.
    pub fn sample(&mut self, sent: i64, received: i64, timer_us: u64) {
        let round_trip = received - sent;
        if round_trip < 0 {
            return;
        }
        let middle = sent + round_trip / 2;
        let offset = i64::try_from(timer_us).unwrap_or(i64::MAX) - middle;
        if self.recent.len() == Self::WINDOW {
            self.recent.pop_front();
        }
        self.recent.push_back((offset, round_trip));
    }

    /// The kept ping with the shortest round trip.
    fn best(&self) -> Option<(i64, i64)> {
        self.recent
            .iter()
            .copied()
            .min_by_key(|(_, round_trip)| *round_trip)
    }

    /// The Timer's clock minus the Director's, in microseconds. `None` until there is a
    /// sample.
    pub fn offset_micros(&self) -> Option<i64> {
        self.best().map(|(offset, _)| offset)
    }

    /// A moment on the Director's clock, as the Timer's clock would read it. `None` until
    /// there is a sample.
    pub fn to_timer(&self, director_micros: i64) -> Option<SourceTime> {
        self.offset_micros()
            .map(|offset| SourceTime::from_micros(director_micros + offset))
    }

    /// The most the mapping can be off by, in microseconds: half the best round trip.
    pub fn error_micros(&self) -> Option<i64> {
        self.best().map(|(_, round_trip)| round_trip / 2)
    }

    /// Forget every sample. Call this when the Timer reboots: its clock started again.
    pub fn reset(&mut self) {
        self.recent.clear();
    }
}

/// Decides which signal chunks are logged, and joins small ones into bigger ones.
///
/// A Timer sends signal all day, in batches a few tens of milliseconds long. Logging all of
/// it would bury an event's log, and logging none would leave a marshal nothing to review.
/// So:
///
/// - While a race is **on** (counting down or running), everything is logged.
/// - The last [`SignalBuffer::LEAD_MICROS`] before a race came on is logged too, so the
///   trace shows the pilots sitting on the start, and so is the
///   [`SignalBuffer::TAIL_MICROS`] after it went off.
/// - Outside that, signal is held briefly and then dropped.
///
/// Batches are joined into chunks about a second long before they are logged, so a race is
/// a few hundred log entries, not tens of thousands. Joining changes no sample value. Only
/// batches that follow on from each other (to within half a sample), at the same rate and
/// unit, are joined; a real gap starts a new chunk. A chunk is kept to about a second so
/// that the time of a sample inside it, counted from the chunk's start, stays true to a
/// small fraction of a sample even when the Timer's clocks drift. The joined chunk carries
/// the latest noise floor of its batches.
///
/// Times are on the Timer's clock, taken from the samples themselves. This is pure: no clock
/// is read.
#[derive(Debug, Clone, Default)]
pub struct SignalBuffer {
    /// Held while no race is on: the last few seconds per seat.
    lead: BTreeMap<SeatRef, VecDeque<SignalChunk>>,
    /// Being joined while a race is on (or its tail runs): one growing chunk per seat.
    open: BTreeMap<SeatRef, SignalChunk>,
    /// While the tail after a race runs: the Timer-clock time it ends at.
    tail_until: Option<i64>,
    was_on: bool,
}

/// The Timer-clock time just after a chunk's last sample.
fn end_of(chunk: &SignalChunk) -> i64 {
    chunk.from.micros + chunk.levels.len() as i64 * i64::from(chunk.period_micros)
}

impl SignalBuffer {
    /// How much signal from before a race came on is kept.
    pub const LEAD_MICROS: i64 = 3_000_000;
    /// How much signal from after a race went off is kept.
    pub const TAIL_MICROS: i64 = 3_000_000;
    /// A joined chunk is logged once it is this long.
    pub const CHUNK_MICROS: i64 = 1_000_000;

    /// An empty buffer.
    pub fn new() -> Self {
        Self::default()
    }

    /// Take one chunk from the Timer. `race_on` says whether a race is counting down or
    /// running right now. Gives back the chunks to log, in order.
    pub fn push(&mut self, chunk: SignalChunk, race_on: bool) -> Vec<SignalChunk> {
        let now = end_of(&chunk);
        let mut out = Vec::new();
        if race_on {
            self.tail_until = None;
            if !self.was_on {
                // The race just came on: what was held becomes the start of the trace.
                let held = std::mem::take(&mut self.lead);
                for chunk in held.into_values().flatten() {
                    self.join(chunk, &mut out);
                }
            }
        } else if self.was_on {
            self.tail_until = Some(now + Self::TAIL_MICROS);
        }
        self.was_on = race_on;

        let logging = race_on
            || self
                .tail_until
                .is_some_and(|until| chunk.from.micros < until);
        if logging {
            self.join(chunk, &mut out);
        } else {
            if self.tail_until.take().is_some() {
                // The tail just ended: log what was still being joined.
                out.extend(std::mem::take(&mut self.open).into_values());
            }
            let held = self.lead.entry(chunk.seat.clone()).or_default();
            held.push_back(chunk);
            while held
                .front()
                .is_some_and(|oldest| end_of(oldest) < now - Self::LEAD_MICROS)
            {
                held.pop_front();
            }
        }
        out
    }

    /// Everything still being joined, to log now. Call this when the link drops, so a race
    /// in progress keeps what it had.
    pub fn flush(&mut self) -> Vec<SignalChunk> {
        self.tail_until = None;
        std::mem::take(&mut self.open).into_values().collect()
    }

    /// Add a chunk to its seat's growing chunk, logging that one first if this does not
    /// follow on from it, or once it is long enough.
    fn join(&mut self, chunk: SignalChunk, out: &mut Vec<SignalChunk>) {
        let seat = chunk.seat.clone();
        // "Follows on" allows for less than half a sample of slack. A real Timer maps its
        // receiver's clock onto its own, so a batch starts a microsecond or two off where
        // the one before ended (*seen* against `oftd`: -1, 0 or +1 µs).
        let follows = self.open.get(&seat).is_some_and(|open| {
            (end_of(open) - chunk.from.micros).abs() * 2 < i64::from(open.period_micros)
                && open.period_micros == chunk.period_micros
                && open.unit == chunk.unit
        });
        match self.open.get_mut(&seat) {
            Some(open) if follows => {
                open.levels.extend(chunk.levels);
                open.noise_floor = chunk.noise_floor.or(open.noise_floor);
            }
            _ => {
                if let Some(done) = self.open.insert(seat.clone(), chunk) {
                    out.push(done);
                }
            }
        }
        let long_enough = self
            .open
            .get(&seat)
            .is_some_and(|open| end_of(open) - open.from.micros >= Self::CHUNK_MICROS);
        if long_enough {
            out.extend(self.open.remove(&seat));
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn adapter() -> OftAdapter {
        OftAdapter::new(AdapterId("gate".into()))
    }

    /// The `hello` from the spec (§6.4), with the seat list `oftd` adds.
    const HELLO: &str = r#"{
        "type": "hello", "proto": 1, "timer": "oft-3fa2", "boot_id": "9c1e",
        "time_us": 81234567, "level": "L3", "encodings": ["json"],
        "seats": [{"seat": 0, "node": 0, "rate_hz": 500}, {"seat": 1, "node": 0, "rate_hz": 500}],
        "capabilities": { "crossings": { "algorithms": ["edge_mid"], "replay": 256 } }
    }"#;

    /// The `crossing` from the spec (§6.4).
    const CROSSING: &str = r#"{"type":"crossing","seq":42,"seat":0,"t_enter":81230120,
        "t_exit":81262480,"t_mid":81246300,"peak":-235,"snr":685,"flags":[]}"#;

    fn crossing(seq: u64, seat: u32, t_mid: u64) -> OftMessage {
        OftMessage::Crossing {
            seq,
            seat,
            t_mid,
            peak: None,
        }
    }

    #[test]
    fn a_hello_reports_the_timer_and_its_seats() {
        let mut adapter = adapter();
        let events = adapter.translate(OftMessage::parse(HELLO).unwrap());
        assert_eq!(
            events,
            vec![
                Event::AdapterConnected {
                    adapter: AdapterId("gate".into())
                },
                Event::SessionStarted {
                    adapter: AdapterId("gate".into()),
                    session: SessionId("9c1e".into()),
                },
                Event::SeatSeen {
                    adapter: AdapterId("gate".into()),
                    seat: SeatRef("0".into())
                },
                Event::SeatSeen {
                    adapter: AdapterId("gate".into()),
                    seat: SeatRef("1".into())
                },
            ]
        );
    }

    #[test]
    fn a_crossing_is_a_pass_at_its_middle_instant() {
        let mut adapter = adapter();
        let events = adapter.translate(OftMessage::parse(CROSSING).unwrap());
        let [Event::Pass(pass)] = &events[..] else {
            panic!("expected one pass, got {events:?}");
        };
        assert_eq!(pass.adapter, AdapterId("gate".into()));
        assert_eq!(pass.seat, SeatRef("0".into()));
        assert_eq!(pass.at, SourceTime::from_micros(81_246_300));
        assert_eq!(pass.sequence, Some(42));
        assert_eq!(pass.signal.unwrap().rssi_peak, Some(-23.5));
        // The adapter does not know the race. The Director stamps it.
        assert_eq!(pass.race, None);
    }

    #[test]
    fn a_replay_after_a_reconnect_adds_no_duplicates() {
        let mut adapter = adapter();
        adapter.translate(OftMessage::parse(HELLO).unwrap());
        assert_eq!(
            adapter.subscription(),
            r#"{"type":"sub","crossings":{},"samples":{"seats":"all","decimate":1},"status":true}"#
        );
        assert_eq!(adapter.translate(crossing(1, 0, 100)).len(), 1);
        assert_eq!(adapter.translate(crossing(2, 0, 200)).len(), 1);
        // The link drops. The same Timer says hello again, and Grid asks from where it was.
        adapter.translate(OftMessage::parse(HELLO).unwrap());
        assert_eq!(
            adapter.subscription(),
            r#"{"type":"sub","crossings":{"since":2},"samples":{"seats":"all","decimate":1},"status":true}"#
        );
        // A Timer that replays more than was asked for still adds nothing twice.
        assert!(adapter.translate(crossing(2, 0, 200)).is_empty());
        assert_eq!(adapter.translate(crossing(3, 0, 300)).len(), 1);
    }

    #[test]
    fn a_reboot_starts_the_crossing_numbers_again() {
        let mut adapter = adapter();
        adapter.translate(OftMessage::parse(HELLO).unwrap());
        adapter.translate(crossing(7, 0, 100));
        let rebooted = HELLO.replace("9c1e", "a000");
        adapter.translate(OftMessage::parse(&rebooted).unwrap());
        assert!(adapter.subscription().contains(r#""crossings":{}"#));
        // Crossing 1 of the new boot is new, though 1 is below 7.
        assert_eq!(adapter.translate(crossing(1, 0, 50)).len(), 1);
    }

    #[test]
    fn messages_grid_does_not_use_yet_are_parsed_and_ignored() {
        let mut adapter = adapter();
        for frame in [
            r#"{"type":"status","uptime_s":3600,"temp_c":41,"dropped":0,"clock_err_us":40}"#,
            r#"{"type":"ack","for":"sub"}"#,
            r#"{"type":"error","code":"unsupported","msg":"no samples"}"#,
            r#"{"type":"something_from_v2","x":1}"#,
        ] {
            let message = OftMessage::parse(frame).unwrap();
            assert!(adapter.translate(message).is_empty(), "{frame}");
        }
        assert!(OftMessage::parse("not json").is_err());
    }

    #[test]
    fn the_clock_fit_keeps_the_ping_with_the_shortest_round_trip() {
        let mut fit = ClockFit::new();
        assert_eq!(fit.to_timer(0), None);
        // A slow ping: 10 ms round trip. The Timer's clock is 1 s behind, give or take.
        fit.sample(5_000_000, 5_010_000, 4_006_000);
        assert_eq!(fit.error_micros(), Some(5_000));
        // A fast ping: 400 µs round trip, and a truer reading.
        fit.sample(6_000_000, 6_000_400, 5_000_200);
        assert_eq!(fit.error_micros(), Some(200));
        assert_eq!(
            fit.to_timer(7_000_000),
            Some(SourceTime::from_micros(6_000_000))
        );
        // A later slow ping does not displace it.
        fit.sample(8_000_000, 8_050_000, 7_040_000);
        assert_eq!(fit.error_micros(), Some(200));
        assert_eq!(fit.offset_micros(), Some(-1_000_000));
        // Clocks drift, so the quick ping only counts while it is recent.
        for i in 0..ClockFit::WINDOW as i64 {
            let sent = 9_000_000 + i * 1_000_000;
            fit.sample(sent, sent + 2_000, (sent + 1_000 - 999_000) as u64);
        }
        assert_eq!(fit.offset_micros(), Some(-999_000));
        assert_eq!(fit.error_micros(), Some(1_000));
        fit.reset();
        assert_eq!(fit.to_timer(0), None);
    }

    #[test]
    fn samples_keep_every_level_as_the_timer_sent_it() {
        let mut adapter = adapter();
        let frame = r#"{"type":"samples","seat":0,"t0":81234000,"dt_us":1000,"p":[-912,-910,-640,-235],"nf":-920}"#;
        let events = adapter.translate(OftMessage::parse(frame).unwrap());
        assert_eq!(
            events,
            vec![Event::SignalChunk(SignalChunk {
                adapter: AdapterId("gate".into()),
                seat: SeatRef("0".into()),
                from: SourceTime::from_micros(81_234_000),
                period_micros: 1000,
                levels: vec![-912, -910, -640, -235],
                unit: SignalUnit::TenthsDb,
                noise_floor: Some(-920),
            })]
        );
        // A calibrated Timer's levels are tenths of a dBm.
        let calibrated = HELLO.replace(r#""level": "L3""#, r#""level": "L3", "calibrated": true"#);
        adapter.translate(OftMessage::parse(&calibrated).unwrap());
        let events = adapter.translate(OftMessage::parse(frame).unwrap());
        let [Event::SignalChunk(chunk)] = &events[..] else {
            panic!("expected one chunk");
        };
        assert_eq!(chunk.unit, SignalUnit::TenthsDbm);
    }

    /// A `hello` whose Timer lists these Nodes.
    fn hello_with_nodes(nodes: &str) -> OftMessage {
        let hello = HELLO.replace(
            r#""capabilities""#,
            &format!(r#""nodes": {nodes}, "capabilities""#),
        );
        OftMessage::parse(&hello).unwrap()
    }

    fn status_naming(seats: &[(u32, &str)]) -> OftMessage {
        let seats: Vec<String> = seats
            .iter()
            .map(|(seat, node)| {
                format!(r#"{{"seat":{seat},"node":"{node}","enter":600,"exit":550}}"#)
            })
            .collect();
        OftMessage::parse(&format!(
            r#"{{"type":"status","seats":[{}]}}"#,
            seats.join(",")
        ))
        .unwrap()
    }

    fn chunk_unit(adapter: &mut OftAdapter, seat: u32) -> SignalUnit {
        let frame = format!(r#"{{"type":"samples","seat":{seat},"t0":0,"dt_us":1000,"p":[1]}}"#);
        let events = adapter.translate(OftMessage::parse(&frame).unwrap());
        let [Event::SignalChunk(chunk)] = &events[..] else {
            panic!("expected one chunk");
        };
        chunk.unit
    }

    #[test]
    fn a_node_says_what_its_levels_measure_and_a_seat_takes_its_nodes_unit() {
        // Spec v0.8, §6.4. An STM32 + RX5808 Node reports millivolts.
        let mut adapter = adapter();
        adapter.translate(hello_with_nodes(
            r#"[{"id":"aa","chip":"stm32f1-rx5808","level":{"unit":"mV","scale":1}}]"#,
        ));
        assert_eq!(adapter.shared_unit(), Some(SignalUnit::Millivolts));
        // One Node: every seat is its, even before a status says so.
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::Millivolts);
        // A crossing's peak is millivolts, not tenths of anything.
        let events = adapter.translate(OftMessage::Crossing {
            seq: 1,
            seat: 0,
            t_mid: 100,
            peak: Some(742),
        });
        let [Event::Pass(pass)] = &events[..] else {
            panic!("expected a pass");
        };
        assert_eq!(pass.signal.unwrap().rssi_peak, Some(742.0));

        // A dB Node, the reference ESP32-C5: tenths of a dB, dBm when calibrated.
        let db = r#"[{"id":"bb","chip":"esp32c5","level":{"unit":"dB","scale":0.1}}]"#;
        adapter.translate(hello_with_nodes(db));
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::TenthsDb);
        adapter.learn_nodes(&serde_json::from_str::<Vec<OftNode>>(db).unwrap(), true);
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::TenthsDbm);
    }

    #[test]
    fn a_timer_with_no_unit_or_no_node_means_tenths_of_a_db() {
        let mut adapter = adapter();
        // A Timer older than v0.8 lists no Nodes at all.
        adapter.translate(OftMessage::parse(HELLO).unwrap());
        assert_eq!(adapter.shared_unit(), Some(SignalUnit::TenthsDb));
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::TenthsDb);
        // A Node listed with no `level` is the same.
        adapter.translate(hello_with_nodes(r#"[{"id":"aa","chip":"esp32c5"}]"#));
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::TenthsDb);
    }

    #[test]
    fn a_unit_grid_does_not_know_is_kept_as_plain_counts() {
        let mut adapter = adapter();
        adapter.translate(hello_with_nodes(
            r#"[{"id":"aa","level":{"unit":"counts","scale":1}}]"#,
        ));
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::Counts);
        // A known name on a scale Grid does not hold levels in is not that unit either:
        // whole dB shown as tenths would be ten times out.
        adapter.translate(hello_with_nodes(
            r#"[{"id":"aa","level":{"unit":"dB","scale":1}}]"#,
        ));
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::Counts);
    }

    #[test]
    fn seats_on_nodes_of_different_units_each_keep_their_own() {
        let mut adapter = adapter();
        adapter.translate(hello_with_nodes(
            r#"[{"id":"aa","level":{"unit":"dB","scale":0.1}},
                {"id":"bb","level":{"unit":"mV","scale":1}}]"#,
        ));
        assert_eq!(adapter.shared_unit(), None);
        adapter.translate(status_naming(&[(0, "aa"), (1, "bb")]));
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::TenthsDb);
        assert_eq!(chunk_unit(&mut adapter, 1), SignalUnit::Millivolts);
        assert!(!adapter.has_unlisted_node());
    }

    #[test]
    fn a_node_that_reports_in_after_the_hello_is_noticed_and_learned() {
        let mut adapter = adapter();
        adapter.translate(hello_with_nodes("[]"));
        assert!(!adapter.has_unlisted_node());
        // The status names a Node the hello did not list: the list must be read again.
        adapter.translate(status_naming(&[(0, "aa")]));
        assert!(adapter.has_unlisted_node());
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::TenthsDb);
        // `/info`, read again, has it.
        let info: OftInfo = serde_json::from_str(
            r#"{"id":"oft-1","calibrated":false,
                "nodes":[{"id":"aa","chip":"stm32f1-rx5808","level":{"unit":"mV","scale":1}}]}"#,
        )
        .unwrap();
        adapter.learn_nodes(&info.nodes, info.calibrated);
        assert!(!adapter.has_unlisted_node());
        assert_eq!(chunk_unit(&mut adapter, 0), SignalUnit::Millivolts);
    }

    /// A 50 ms batch at 1 kHz for a seat, starting at `from_ms`, every level equal to `from_ms`.
    fn batch(seat: &str, from_ms: i64) -> SignalChunk {
        SignalChunk {
            adapter: AdapterId("gate".into()),
            seat: SeatRef(seat.into()),
            from: SourceTime::from_micros(from_ms * 1000),
            period_micros: 1000,
            levels: vec![from_ms as i32; 50],
            unit: SignalUnit::TenthsDb,
            noise_floor: Some(-900),
        }
    }

    /// Feed batches covering `[from_ms, to_ms)` and collect what is logged.
    fn feed(
        buffer: &mut SignalBuffer,
        from_ms: i64,
        to_ms: i64,
        race_on: bool,
    ) -> Vec<SignalChunk> {
        (from_ms..to_ms)
            .step_by(50)
            .flat_map(|ms| buffer.push(batch("0", ms), race_on))
            .collect()
    }

    fn span(chunks: &[SignalChunk]) -> (i64, i64) {
        (
            chunks.first().unwrap().from.micros / 1000,
            end_of(chunks.last().unwrap()) / 1000,
        )
    }

    #[test]
    fn signal_outside_a_race_is_not_logged() {
        let mut buffer = SignalBuffer::new();
        assert!(feed(&mut buffer, 0, 60_000, false).is_empty());
    }

    #[test]
    fn a_race_logs_its_signal_with_a_lead_and_a_tail_in_one_second_chunks() {
        let mut buffer = SignalBuffer::new();
        let mut logged = feed(&mut buffer, 0, 10_000, false);
        // The race comes on at 10 s and goes off at 20 s.
        logged.extend(feed(&mut buffer, 10_000, 20_000, true));
        logged.extend(feed(&mut buffer, 20_000, 40_000, false));
        // Three seconds of lead, the race, three seconds of tail (to the batch edge).
        let (from, to) = span(&logged);
        assert!((6_900..=7_000).contains(&from), "lead starts at {from} ms");
        assert!((23_000..=23_100).contains(&to), "tail ends at {to} ms");
        // Joined into chunks of about a second, with nothing lost and nothing repeated.
        assert!(logged.len() <= 18, "{} chunks", logged.len());
        for pair in logged.windows(2) {
            assert_eq!(end_of(&pair[0]), pair[1].from.micros);
        }
        let levels: Vec<i32> = logged.iter().flat_map(|c| c.levels.clone()).collect();
        assert_eq!(levels.len() as i64, to - from);
        // Every sample is the one the Timer sent: batch N holds the value N.
        assert_eq!(levels[0] as i64, from);
        assert_eq!(*levels.last().unwrap() as i64, to - 50);
    }

    #[test]
    fn a_gap_in_the_signal_is_never_joined_over() {
        let mut buffer = SignalBuffer::new();
        let mut logged = buffer.push(batch("0", 0), true);
        // 50 ms are missing here.
        logged.extend(buffer.push(batch("0", 100), true));
        logged.extend(buffer.flush());
        assert_eq!(logged.len(), 2);
        assert_eq!(logged[0].levels.len(), 50);
        assert_eq!(logged[1].from, SourceTime::from_micros(100_000));
    }

    #[test]
    fn seats_are_joined_apart_and_a_dropped_link_keeps_what_it_had() {
        let mut buffer = SignalBuffer::new();
        let mut logged = Vec::new();
        for ms in (0..500).step_by(50) {
            logged.extend(buffer.push(batch("0", ms), true));
            logged.extend(buffer.push(batch("1", ms), true));
        }
        // Half a second each: not long enough to log yet.
        assert!(logged.is_empty());
        let flushed = buffer.flush();
        assert_eq!(flushed.len(), 2);
        assert!(flushed.iter().all(|chunk| chunk.levels.len() == 500));
        assert!(buffer.flush().is_empty());
    }

    #[test]
    fn a_status_message_carries_each_seats_levels() {
        let frame = r#"{"type":"status","uptime_s":12,"time_us":12000000,"temp_c":41.5,
            "dropped":0,"clock_err_us":null,"clock_synced":false,"clock_source":"ping",
            "drift_ppm":null,"node_connected":true,"clients":1,
            "seats":[{"seat":0,"node":"00aabbccddee","rate_hz":1000,"rssi":-880,
                      "floor":-900,"enter":-750,"exit":-800,"crossing":false}]}"#;
        let OftMessage::Status {
            seats, config_rev, ..
        } = OftMessage::parse(frame).unwrap()
        else {
            panic!("expected a status");
        };
        // A Timer older than v0.9 has no `config_rev`.
        assert_eq!(config_rev, None);
        assert_eq!(
            seats,
            vec![OftSeatStatus {
                seat: 0,
                node: Some("00aabbccddee".into()),
                rssi: Some(-880),
                floor: Some(-900),
                enter: -750,
                exit: -800,
                crossing: false,
            }]
        );
    }

    #[test]
    fn a_timers_settings_round_trip_in_the_timers_own_shape() {
        // The default `/config` of `oftd`.
        let body = r#"{"seats":[{"seat":0,"freq_mhz":5800,"enabled":true}],
            "threshold":{"mode":"auto","snr_enter":150,"hysteresis":50},"min_lap_ms":2000}"#;
        let config: OftConfig = serde_json::from_str(body).unwrap();
        assert_eq!(
            config.threshold,
            OftThreshold::Auto {
                snr_enter: 150,
                hysteresis: 50
            }
        );
        let again: serde_json::Value = serde_json::to_value(&config).unwrap();
        assert_eq!(
            again,
            serde_json::from_str::<serde_json::Value>(body).unwrap()
        );
        let manual = r#"{"mode":"manual","enter":-700,"exit":-760}"#;
        assert_eq!(
            serde_json::from_str::<OftThreshold>(manual).unwrap(),
            OftThreshold::Manual {
                enter: -700,
                exit: -760
            }
        );
    }

    #[test]
    fn batches_a_microsecond_off_are_joined_as_a_real_timer_sends_them() {
        let mut buffer = SignalBuffer::new();
        let mut second = batch("0", 50);
        second.from = SourceTime::from_micros(50_001);
        let mut third = batch("0", 100);
        third.from = SourceTime::from_micros(99_999);
        let mut logged = buffer.push(batch("0", 0), true);
        logged.extend(buffer.push(second, true));
        logged.extend(buffer.push(third, true));
        logged.extend(buffer.flush());
        assert_eq!(logged.len(), 1);
        assert_eq!(logged[0].levels.len(), 150);
        assert_eq!(logged[0].from, SourceTime::from_micros(0));
    }

    #[test]
    fn the_exit_hold_is_kept_when_the_timer_has_it_and_never_sent_when_it_does_not() {
        let with = r#"{"seats":[],"threshold":{"mode":"auto","snr_enter":150,"hysteresis":50},"min_lap_ms":2000,"exit_hold_ms":30}"#;
        let config: OftConfig = serde_json::from_str(with).unwrap();
        assert_eq!(config.exit_hold_ms, Some(30));
        assert_eq!(serde_json::to_string(&config).unwrap(), with);
        let without = with.replace(r#","exit_hold_ms":30"#, "");
        let config: OftConfig = serde_json::from_str(&without).unwrap();
        assert_eq!(config.exit_hold_ms, None);
        assert_eq!(serde_json::to_string(&config).unwrap(), without);
    }

    #[test]
    fn a_timer_says_whether_it_can_keep_its_settings() {
        let hello = HELLO.replace(
            r#""crossings": { "algorithms": ["edge_mid"], "replay": 256 }"#,
            r#""crossings": { "algorithms": ["edge_mid"], "replay": 256 },
               "config": { "persist": true }"#,
        );
        let OftMessage::Hello { capabilities, .. } = OftMessage::parse(&hello).unwrap() else {
            panic!("expected a hello");
        };
        assert!(capabilities.config.persist);
    }

    #[test]
    fn seats_per_node_from_an_older_timer_is_read_past_and_never_sent() {
        // A v0.4 `/config` still has the field; spec v0.5 dropped it.
        let body = r#"{"seats":[{"seat":0,"freq_mhz":5800,"enabled":true}],"seats_per_node":8,
            "threshold":{"mode":"auto","snr_enter":150,"hysteresis":50},"min_lap_ms":2000}"#;
        let config: OftConfig = serde_json::from_str(body).unwrap();
        let sent = serde_json::to_value(&config).unwrap();
        assert!(sent.get("seats_per_node").is_none(), "{sent}");
    }

    #[test]
    fn a_v0_4_timer_says_it_takes_a_threshold_per_seat_and_its_settings_carry_them() {
        // The capability, as `oftd` sends it from spec v0.4.
        let hello = HELLO.replace(
            r#""crossings": { "algorithms": ["edge_mid"], "replay": 256 }"#,
            r#""crossings": { "algorithms": ["edge_mid"], "replay": 256 },
               "config": { "persist": false, "threshold_modes": ["auto", "manual"],
                           "min_lap_ms": true, "seat_thresholds": true }"#,
        );
        let OftMessage::Hello { capabilities, .. } = OftMessage::parse(&hello).unwrap() else {
            panic!("expected a hello");
        };
        assert!(capabilities.config.seat_thresholds);
        assert!(!capabilities.config.persist);
        // A v0.3 hello has no such key.
        let OftMessage::Hello { capabilities, .. } = OftMessage::parse(HELLO).unwrap() else {
            panic!("expected a hello");
        };
        assert!(!capabilities.config.seat_thresholds);

        // The example `/config` body from the spec: seat 1 has its own, seat 0 does not.
        let body = r#"{"seats":[{"seat":0,"freq_mhz":5658,"enabled":true},{"seat":1,"freq_mhz":5732,"enabled":true,"threshold":{"mode":"manual","enter":-700,"exit":-760}}],"threshold":{"mode":"auto","snr_enter":150,"hysteresis":50},"min_lap_ms":2000}"#;
        let config: OftConfig = serde_json::from_str(body).unwrap();
        assert_eq!(config.seats[0].threshold, None);
        assert_eq!(
            config.seats[1].threshold,
            Some(OftThreshold::Manual {
                enter: -700,
                exit: -760
            })
        );
        // It goes back out the same: a seat with no threshold has no key, never a null.
        assert_eq!(
            serde_json::to_value(&config).unwrap(),
            serde_json::from_str::<serde_json::Value>(body).unwrap()
        );
    }

    #[test]
    fn a_v0_12_timer_says_where_its_own_page_is() {
        // As the reference Timers send it: relative to the address they were reached at.
        let info: OftInfo =
            serde_json::from_str(r#"{"nodes":[],"calibrated":false,"manage_url":"/"}"#).unwrap();
        assert_eq!(info.manage_url.as_deref(), Some("/"));
        let page = |url| manage_page("192.168.1.50:7270", Some(url));
        assert_eq!(page("/").as_deref(), Some("http://192.168.1.50:7270/"));
        assert_eq!(page("").as_deref(), Some("http://192.168.1.50:7270/"));
        assert_eq!(
            page("/manage?tab=net").as_deref(),
            Some("http://192.168.1.50:7270/manage?tab=net")
        );
        assert_eq!(
            page("timer.html").as_deref(),
            Some("http://192.168.1.50:7270/timer.html")
        );
        // A path may have a colon after its first part.
        assert_eq!(
            page("page/a:b").as_deref(),
            Some("http://192.168.1.50:7270/page/a:b")
        );
        // Absolute: taken as it is, on whatever host and port it names.
        assert_eq!(
            page("http://192.168.1.50/").as_deref(),
            Some("http://192.168.1.50/")
        );
        assert_eq!(
            page("HTTPS://timer.example/x").as_deref(),
            Some("HTTPS://timer.example/x")
        );
        assert_eq!(
            page("//timer.local/").as_deref(),
            Some("http://timer.local/")
        );
        // Not a web page: no link is made of it.
        assert_eq!(page("javascript:alert(1)"), None);
        assert_eq!(page("JavaScript:alert(1)"), None);
        assert_eq!(page("file:///etc/passwd"), None);
        assert_eq!(page("data:text/html,x"), None);
        assert_eq!(page("/a b"), None);
        assert_eq!(page("java\nscript:x"), None);
        // An older Timer, or one with no page, says nothing.
        let info: OftInfo = serde_json::from_str(r#"{"nodes":[]}"#).unwrap();
        assert_eq!(info.manage_url, None);
        assert_eq!(manage_page("192.168.1.50:7270", None), None);
    }

    #[test]
    fn a_v0_12_status_says_what_is_wrong_and_an_older_one_says_nothing() {
        let problems = |frame: &str| match OftMessage::parse(frame).unwrap() {
            OftMessage::Status { problems, .. } => problems,
            other => panic!("expected a status, got {other:?}"),
        };
        assert_eq!(
            problems(r#"{"type":"status","problems":["node_missing","crashed"],"seats":[]}"#),
            Some(vec!["node_missing".to_owned(), "crashed".to_owned()])
        );
        // Nothing wrong is an empty list. No list at all is a Timer from before v0.12.
        assert_eq!(
            problems(r#"{"type":"status","problems":[],"seats":[]}"#),
            Some(vec![])
        );
        assert_eq!(problems(r#"{"type":"status","seats":[]}"#), None);
        // A name Grid does not know is kept as it stands.
        assert_eq!(
            problems(r#"{"type":"status","problems":["low_voltage"]}"#),
            Some(vec!["low_voltage".to_owned()])
        );
    }

    #[test]
    fn a_v0_9_timer_says_it_has_control_and_its_status_carries_config_rev() {
        // `oftd` sends the capability as an empty object.
        let hello = HELLO.replace(
            r#""crossings": { "algorithms": ["edge_mid"], "replay": 256 }"#,
            r#""crossings": { "algorithms": ["edge_mid"], "replay": 256 }, "control": {}"#,
        );
        let OftMessage::Hello { capabilities, .. } = OftMessage::parse(&hello).unwrap() else {
            panic!("expected a hello");
        };
        assert!(capabilities.control);
        // An older Timer has no such key.
        let OftMessage::Hello { capabilities, .. } = OftMessage::parse(HELLO).unwrap() else {
            panic!("expected a hello");
        };
        assert!(!capabilities.control);

        let frame = r#"{"type":"status","seats":[],"clients":2,"config_rev":7,
            "control":{"id":3,"name":"RotorHazard"}}"#;
        let OftMessage::Status {
            config_rev,
            clients,
            ..
        } = OftMessage::parse(frame).unwrap()
        else {
            panic!("expected a status");
        };
        assert_eq!(config_rev, Some(7));
        // The stream's client count, this client included.
        assert_eq!(clients, Some(2));
        // An older Timer does not say.
        let OftMessage::Status { clients, .. } =
            OftMessage::parse(r#"{"type":"status","seats":[]}"#).unwrap()
        else {
            panic!("expected a status");
        };
        assert_eq!(clients, None);
    }

    /// Where a `control` frame leaves the stream it came on.
    fn standing(frame: &str) -> ControlStanding {
        let OftMessage::Control { holder, claim, key } = OftMessage::parse(frame).unwrap() else {
            panic!("expected a control message: {frame}");
        };
        ControlStanding::read(holder.as_ref(), claim, key.as_deref())
    }

    #[test]
    fn a_control_message_says_who_may_write() {
        // The three examples from the spec, §6.6.
        assert_eq!(
            standing(r#"{"type":"control","holder":{"id":3,"name":"RotorHazard"},"claim":5}"#),
            ControlStanding::Other {
                name: "RotorHazard".into()
            }
        );
        assert_eq!(
            standing(
                r#"{"type":"control","holder":{"id":3,"name":"RotorHazard"},"claim":3,"key":"9f3a61c2"}"#
            ),
            ControlStanding::Ours {
                key: "9f3a61c2".into()
            }
        );
        assert_eq!(
            standing(r#"{"type":"control","holder":null,"claim":null}"#),
            ControlStanding::Nobody
        );
        // Straight after `hello`, before this stream has claimed: another holds control.
        assert_eq!(
            standing(r#"{"type":"control","holder":{"id":3,"name":"Timer page"},"claim":null}"#),
            ControlStanding::Other {
                name: "Timer page".into()
            }
        );
        // Nobody holds control though this stream has a claim (the Timer's page freed it).
        assert_eq!(
            standing(r#"{"type":"control","holder":null,"claim":5}"#),
            ControlStanding::Nobody
        );
        // A key is never trusted without the claim it belongs to.
        assert_eq!(
            standing(r#"{"type":"control","holder":{"id":3,"name":"X"},"claim":5,"key":"k"}"#),
            ControlStanding::Other { name: "X".into() }
        );
        // A control message gives no events.
        let message =
            OftMessage::parse(r#"{"type":"control","holder":null,"claim":null}"#).unwrap();
        assert!(adapter().translate(message).is_empty());
    }

    #[test]
    fn a_claim_carries_a_clean_name_and_the_key_only_when_there_is_one() {
        let sent: serde_json::Value =
            serde_json::from_str(&claim("GridFPV race-laptop", None)).unwrap();
        assert_eq!(
            sent,
            serde_json::json!({"type": "control", "claim": "GridFPV race-laptop"})
        );
        let sent: serde_json::Value =
            serde_json::from_str(&claim("GridFPV race-laptop", Some("9f3a61c2"))).unwrap();
        assert_eq!(sent["key"], "9f3a61c2");

        // What a Timer would drop is dropped here, so the name shown is the name listed.
        assert_eq!(claim_name("  Grid \"FPV\" \\ caf\u{e9}\n"), "Grid FPV  caf");
        assert_eq!(claim_name("\u{1f3c1}"), "GridFPV");
        assert_eq!(claim_name(""), "GridFPV");
        let long = claim_name(&"a".repeat(40));
        assert_eq!(long.len(), CLAIM_NAME_MAX);
        // Cut at 32, a name does not end in a space.
        assert_eq!(
            claim_name(&format!("{} tail", "b".repeat(31))),
            "b".repeat(31)
        );
    }
}

//! Finding OFT timers on the network.
//!
//! An OFT timer advertises itself over mDNS as `_oft._tcp` (spec §6.1): its name, its port
//! and a few facts about itself. [`spawn`] listens for those for as long as the Director
//! runs and keeps the timer directory's "found on the network" list up to date. It asks the
//! network again every few seconds, so a timer switched on later is seen soon after.
//!
//! Finding a timer adds nothing. A person adds it, from that list, and then it is a timer
//! like any other. A timer that is already added is followed: found again at a new address
//! under the same id of its own, its record moves there (`TimerDirectory::found`).
//!
//! mDNS needs the network to allow multicast. Where it does not (some sandboxes, some
//! locked-down networks) nothing is found, a line goes in the log, and everything else
//! works: a timer can always be added by typing its address.

use std::collections::{BTreeMap, BTreeSet};
use std::net::Ipv4Addr;
use std::time::{Duration, Instant};

use gridfpv_server::events::EventRegistry;
use gridfpv_server::timers::DiscoveredTimer;
use mdns_sd::{ServiceDaemon, ServiceEvent};

/// The service an OFT timer advertises.
const SERVICE: &str = "_oft._tcp.local.";

/// What a timer said about itself, turned into a list entry. `None` when it gave no usable
/// address.
///
/// A timer on a machine with several addresses advertises all of them: loopback, and
/// sometimes ones only that machine can use (a container bridge, say). So the first one
/// that `reachable` says answers is taken. They are tried in a fixed order, one that is not
/// loopback first, so the entry does not flip between two that both answer.
fn describe(
    name: &str,
    id: Option<&str>,
    addresses: impl IntoIterator<Item = Ipv4Addr>,
    port: u16,
    seats: Option<&str>,
    reachable: impl Fn(Ipv4Addr, u16) -> bool,
) -> Option<DiscoveredTimer> {
    let mut addresses: Vec<Ipv4Addr> = addresses.into_iter().collect();
    addresses.sort_by_key(|ip| (ip.is_loopback(), *ip));
    let ip = addresses.iter().find(|ip| reachable(**ip, port))?;
    Some(DiscoveredTimer {
        name: name.to_owned(),
        id: id.map(str::to_owned),
        address: format!("{ip}:{port}"),
        seats: seats.and_then(|seats| seats.parse().ok()),
        added: false,
    })
}

/// Whether something answers at an address, tried for a fifth of a second. That is plenty
/// on a race network, and short enough that an address that goes nowhere costs little.
fn answers(ip: Ipv4Addr, port: u16) -> bool {
    let address = std::net::SocketAddr::from((ip, port));
    std::net::TcpStream::connect_timeout(&address, Duration::from_millis(200)).is_ok()
}

/// How long an address that answered is taken to still answer. Every check is a connection
/// opened and closed on the timer, and the network is asked again every [`ASK_AGAIN`]: a
/// check each time was twelve bare connections a minute to every timer, for as long as the
/// Director ran, race or no race (#619). A small timer feels each one.
const CHECK_AGAIN: Duration = Duration::from_secs(600);

/// What the last check of one advertised timer found.
struct Checked {
    addresses: Vec<Ipv4Addr>,
    port: u16,
    answered: Ipv4Addr,
    at: Instant,
}

/// Which of each advertised timer's addresses answers, remembered between rounds so a
/// timer is not checked every time it is heard from.
#[derive(Default)]
struct Reach(BTreeMap<String, Checked>);

impl Reach {
    /// The address to list a timer at, or `None` when none of them answers.
    ///
    /// - An address Grid is connected to a timer at answers, plainly. Nothing is checked.
    /// - The address that answered last time is used again for [`CHECK_AGAIN`], while the
    ///   timer advertises the same addresses and port.
    /// - Otherwise each address is tried with `probe`, one that is not loopback first.
    ///   A timer where nothing answered is tried again the next time it is heard from: it
    ///   may have announced itself a moment before it could answer.
    fn address(
        &mut self,
        fullname: &str,
        addresses: impl IntoIterator<Item = Ipv4Addr>,
        port: u16,
        now: Instant,
        connected: impl Fn(Ipv4Addr, u16) -> bool,
        probe: impl Fn(Ipv4Addr, u16) -> bool,
    ) -> Option<Ipv4Addr> {
        let mut addresses: Vec<Ipv4Addr> = addresses.into_iter().collect();
        addresses.sort_by_key(|ip| (ip.is_loopback(), *ip));
        if let Some(ip) = addresses.iter().find(|ip| connected(**ip, port)) {
            return Some(*ip);
        }
        if let Some(known) = self.0.get(fullname)
            && known.addresses == addresses
            && known.port == port
            && now.duration_since(known.at) < CHECK_AGAIN
        {
            return Some(known.answered);
        }
        let answered = addresses.iter().copied().find(|ip| probe(*ip, port));
        match answered {
            Some(answered) => {
                self.0.insert(
                    fullname.to_owned(),
                    Checked {
                        addresses,
                        port,
                        answered,
                        at: now,
                    },
                );
            }
            None => {
                self.0.remove(fullname);
            }
        }
        answered
    }

    fn forget(&mut self, fullname: &str) {
        self.0.remove(fullname);
    }
}

/// The name a timer advertises under, from its full mDNS name
/// ("oft-dev._oft._tcp.local." → "oft-dev").
fn instance_name(fullname: &str) -> &str {
    fullname
        .strip_suffix(SERVICE)
        .map_or(fullname, |name| name.trim_end_matches('.'))
}

/// How often the network is asked again. A search that is only started once asks less and
/// less often (the library backs off to once an hour), so a timer switched on after the
/// Director would wait a long time to be seen. A timer that announced itself a moment
/// before it could answer would be missed for good.
const ASK_AGAIN: Duration = Duration::from_secs(5);

/// Start listening for timers. The listener runs on its own thread until the returned
/// handle is dropped.
pub fn spawn(registry: EventRegistry) -> Option<Discovery> {
    let daemon = match ServiceDaemon::new() {
        Ok(daemon) => daemon,
        Err(e) => {
            eprintln!("WARNING: cannot look for timers on the network (mDNS): {e}");
            return None;
        }
    };
    // Asked once here so a network that does not allow it is reported at startup.
    let mut found = match daemon.browse(SERVICE) {
        Ok(found) => found,
        Err(e) => {
            eprintln!("WARNING: cannot look for timers on the network (mDNS): {e}");
            let _ = daemon.shutdown();
            return None;
        }
    };
    let asker = daemon.clone();
    std::thread::spawn(move || {
        // The timers listed after the round before this one, by the name they advertise under.
        let mut listed: BTreeSet<String> = BTreeSet::new();
        let mut reach = Reach::default();
        loop {
            // One round: everything the network says for a few seconds. Each round starts
            // with a fresh question, and the library answers it first from what it already
            // knows, so every timer still there is heard from again and checked again.
            let mut heard: BTreeSet<String> = BTreeSet::new();
            let until = Instant::now() + ASK_AGAIN;
            loop {
                match found.recv_deadline(until) {
                    Ok(ServiceEvent::ServiceResolved(service)) => {
                        // The id a timer gives itself is also the best name for it. One
                        // that announces no id is named by what it advertises under, and
                        // cannot be followed to a new address.
                        let id = service.txt_properties.get_property_val_str("id");
                        let name = id
                            .unwrap_or_else(|| instance_name(&service.fullname))
                            .to_owned();
                        let seats = service.txt_properties.get_property_val_str("seats");
                        // The addresses Grid has a timer's stream open at right now.
                        let linked: BTreeSet<String> = registry
                            .timers()
                            .list()
                            .into_iter()
                            .filter(|view| view.status.connected)
                            .map(|view| view.timer.address)
                            .collect();
                        let at = reach.address(
                            &service.fullname,
                            service.get_addresses_v4(),
                            service.port,
                            Instant::now(),
                            |ip, port| linked.contains(&format!("{ip}:{port}")),
                            answers,
                        );
                        let described = describe(
                            &name,
                            id,
                            service.get_addresses_v4(),
                            service.port,
                            seats,
                            |ip, _| at == Some(ip),
                        );
                        match described {
                            Some(timer) => {
                                registry.timers().found(&service.fullname, timer);
                                heard.insert(service.fullname.clone());
                            }
                            None => {
                                registry.timers().lost(&service.fullname);
                                heard.remove(&service.fullname);
                            }
                        }
                    }
                    Ok(ServiceEvent::ServiceRemoved(_, fullname)) => {
                        reach.forget(&fullname);
                        registry.timers().lost(&fullname);
                        heard.remove(&fullname);
                    }
                    Ok(_) => {}
                    // The daemon was shut down: the Director is stopping.
                    Err(_) if found.is_disconnected() => return,
                    // The round is over.
                    Err(_) => break,
                }
            }
            // A timer listed before and not heard from in a whole round has gone.
            for gone in listed.difference(&heard) {
                registry.timers().lost(gone);
            }
            listed = heard;
            let _ = asker.stop_browse(SERVICE);
            found = match asker.browse(SERVICE) {
                Ok(found) => found,
                Err(_) => return,
            };
        }
    });
    Some(Discovery(daemon))
}

/// The running listener. Dropping it stops the listening.
pub struct Discovery(ServiceDaemon);

impl Drop for Discovery {
    fn drop(&mut self) {
        let _ = self.0.shutdown();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_timer_is_listed_at_the_first_address_that_answers() {
        let loopback = Ipv4Addr::new(127, 0, 0, 1);
        let lan = Ipv4Addr::new(192, 168, 1, 50);
        let bridge = Ipv4Addr::new(172, 17, 0, 1);
        let all = |_: Ipv4Addr, _: u16| true;
        let timer = describe(
            "oft-dev",
            Some("oft-dev"),
            [loopback, lan, bridge],
            7270,
            Some("2"),
            all,
        )
        .unwrap();
        assert_eq!(timer.name, "oft-dev");
        assert_eq!(timer.id.as_deref(), Some("oft-dev"));
        // With every address answering: not loopback, and the lowest so it does not flip.
        assert_eq!(timer.address, "172.17.0.1:7270");
        assert_eq!(timer.seats, Some(2));
        assert!(!timer.added);
        // An address only the timer's own machine can use does not answer from here: the
        // one that does is taken.
        let only_lan = |ip: Ipv4Addr, _: u16| ip == lan;
        assert_eq!(
            describe(
                "oft-dev",
                None,
                [loopback, lan, bridge],
                7270,
                None,
                only_lan
            )
            .unwrap()
            .address,
            "192.168.1.50:7270"
        );
        // Only loopback answers: still usable from this machine.
        let only_loopback = |ip: Ipv4Addr, _: u16| ip.is_loopback();
        assert_eq!(
            describe("oft-dev", None, [loopback, lan], 7270, None, only_loopback)
                .unwrap()
                .address,
            "127.0.0.1:7270"
        );
        // A seat count that is not a number is left out, not guessed.
        assert_eq!(
            describe("x", None, [lan], 7270, Some("many"), all)
                .unwrap()
                .seats,
            None
        );
        // Nothing answers, or no address at all: no entry.
        assert_eq!(describe("x", None, [lan], 7270, None, |_, _| false), None);
        assert_eq!(describe("x", None, [], 7270, None, all), None);
    }

    #[test]
    fn a_timer_is_not_checked_every_time_it_is_heard_from() {
        use std::cell::Cell;
        let lan = Ipv4Addr::new(192, 168, 1, 50);
        let bridge = Ipv4Addr::new(172, 17, 0, 1);
        let probes = Cell::new(0u32);
        let probe = |ip: Ipv4Addr, _: u16| {
            probes.set(probes.get() + 1);
            ip == lan
        };
        let nobody = |_: Ipv4Addr, _: u16| false;
        let mut reach = Reach::default();
        let start = Instant::now();
        let name = "oft-dev._oft._tcp.local.";

        // First heard from: each address is tried until one answers.
        assert_eq!(
            reach.address(name, [lan, bridge], 7270, start, nobody, probe),
            Some(lan)
        );
        assert_eq!(
            probes.get(),
            2,
            "the bridge address, then the one that answers"
        );
        // Heard from every five seconds for the next minute: nothing is opened on it. That
        // it is still there is the network's to say; the check only picks an address.
        for round in 1..12 {
            let at = start + ASK_AGAIN * round;
            assert_eq!(
                reach.address(name, [bridge, lan], 7270, at, nobody, probe),
                Some(lan)
            );
        }
        assert_eq!(probes.get(), 2);
        // After ten minutes it is checked once more.
        let later = start + CHECK_AGAIN;
        assert_eq!(
            reach.address(name, [lan, bridge], 7270, later, nobody, probe),
            Some(lan)
        );
        assert_eq!(probes.get(), 4);

        // It moves: other addresses are another question, asked at once.
        let moved = Ipv4Addr::new(192, 168, 1, 77);
        let probe_moved = |ip: Ipv4Addr, _: u16| {
            probes.set(probes.get() + 1);
            ip == moved
        };
        assert_eq!(
            reach.address(name, [moved], 7270, later, nobody, probe_moved),
            Some(moved)
        );
        assert_eq!(probes.get(), 5);

        // A timer Grid has a stream open to is never checked: the stream says it answers.
        let linked = |ip: Ipv4Addr, port: u16| ip == moved && port == 7270;
        for round in 0..100 {
            let at = later + CHECK_AGAIN * round;
            assert_eq!(
                reach.address(name, [moved], 7270, at, linked, probe_moved),
                Some(moved)
            );
        }
        assert_eq!(probes.get(), 5);
    }

    #[test]
    fn a_timer_that_does_not_answer_yet_is_tried_again_the_next_time_it_is_heard_from() {
        use std::cell::Cell;
        let lan = Ipv4Addr::new(192, 168, 1, 50);
        let up = Cell::new(false);
        let probes = Cell::new(0u32);
        let probe = |_: Ipv4Addr, _: u16| {
            probes.set(probes.get() + 1);
            up.get()
        };
        let nobody = |_: Ipv4Addr, _: u16| false;
        let mut reach = Reach::default();
        let start = Instant::now();
        // It announced itself a moment before it could answer.
        assert_eq!(reach.address("t", [lan], 7270, start, nobody, probe), None);
        up.set(true);
        let next = start + ASK_AGAIN;
        assert_eq!(
            reach.address("t", [lan], 7270, next, nobody, probe),
            Some(lan)
        );
        assert_eq!(probes.get(), 2);
        // Forgotten when the network says it has gone, so it is checked afresh if it returns.
        reach.forget("t");
        assert_eq!(
            reach.address("t", [lan], 7270, next, nobody, probe),
            Some(lan)
        );
        assert_eq!(probes.get(), 3);
    }

    #[test]
    fn the_name_comes_from_the_advertised_name() {
        assert_eq!(instance_name("oft-dev._oft._tcp.local."), "oft-dev");
        assert_eq!(instance_name("odd"), "odd");
    }
}

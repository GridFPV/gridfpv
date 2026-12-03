# Grid primitives

**Status:** revision 10 (2026-11-26): the design to build against, with build progress in §8.
Revision 1 was written from the design discussion of that day; revisions 2 to 7 fold in
Ryan's notes and answers. Sections marked **Agreed** record what Ryan decided.

**This is the current design.** Every other doc in this folder is either marked old or marked
under review (§10). Where another doc disagrees with this one, this one wins.

To change it, add `//NOTE:` lines anywhere, as before.

**What changed in revision 2:** "seat" replaces "lane"; a class is not a phase (§5.3);
"format" is the named, reusable bundle of rules and is inherited down the tree (§5.6); rules
are data so custom ones can be defined (§5.5); presets leave a display hint (§6); a false
start always means a restart (§5.7); the run queue (§5.9); the roster replaces "entry" (§4).

**What changed in revision 3:** a ranked phase serves exactly one class (§5.3); pilots who
never flew rank below everyone who did (§5.5); teams are planned for but not built (§4); all
the questions from revisions 1 and 2 are answered.

**What changed in revision 4:** the doc audit added §5.10 and twelve questions, now all
answered. A saved race can be discarded (§5.1); a phase can be unlocked and protests block a
lock (§5.8); there is one way to remove a lap (§5.7); a practice seat can be left open
(§5.4); a seat has an address that depends on the timer (§3.2); classes and tracks outlive
events and pilots carry outside ids (§4); a field can be seeded from an imported list
(§5.2); OFT is used from the local checkout for now (§8).

**What changed in revision 5:** removing a lap always folds its time into the next lap; a
restart point is the separate case (§5.7).

**What changed in revision 10** (Ryan, 2026-11-26): §13 is new. It is the design of the
remote server: three tiers, what a server stores, how a Director sends to it and hears from
it, accounts and claiming results, and the order of work. None of it is built.

**What changed in revision 9** (Ryan, 2026-11-16): §11 is new. It covers the people at a
race who are not the director: spectators and pilots on their own phones, how a pilot signs
in, and pilots signing up for heats. It also sets the rules a remote server must keep. None
of it is built.

**What changed in revision 8** (Ryan, after the first night on real hardware): the minimum
lap and "ignore crossings before" are lap rules of the **event**, set once (§5.1, §5.6). A
timer keeps a separate lap cooldown for bounce (§3.2). A crossing a lap rule left out can be
ruled to count (§5.7). Full mode is built first, shaped like grid-rh's pages (§7).

**What changed in revision 7:** the six questions from building the engine are answered (§9
says where each answer went). A disqualified pilot's earned place passes down by default and
the director can keep it empty (§5.7). What starts the first lap is a race rule, hole shot by
default (§5.6). Brackets are generated for any field and heat size (§6). A lone pilot may fly
or be waved through (§5.4). A position override is set on a heat (§5.7).

---

## 1. Why this doc exists

Grid's earlier model called three round types (Practice, Time Trial, Head-to-Head) its
primitives. They were presets. Each one bundled three separate decisions: who flies together,
how one race ends, and how results become a ranking. The engine grew a generator per type, and
every new shape (open-ended runs, rotations, brackets, mains) needed a special case.

grid-rh had the same problem from the other side. It inherited RotorHazard's shape, where a
"heat" is a group and a "round" is a re-run of that group.

The rule from here on (**Agreed**):

- **Build a small set of primitives. Build everything else on top of them.** Event types,
  brackets, mains, single pilot mode and UI modes are all compositions.
- **Build for club racing.** Single pilot racing is a simplified mode on the same primitives,
  never a separate kind of event.
- **RotorHazard is not the reference.** Its vocabulary and structure are used only inside
  the RotorHazard adapter.
- **Grid works across all timers.** No primitive may assume one timer's behaviour.
- **Never down-convert data.** Keep the most granular value the source gives.

---

## 2. The primitives at a glance

| Group | Primitive | One line |
|---|---|---|
| Instruments | **Timer** | A device that reports crossings. Controlled, never consulted. |
| | **Seat** | One pilot's timing slot on a timer: a channel plus thresholds. |
| | **Profile** | A saved set of seat settings for a timer. Lives outside any event. |
| | **Pass** | One crossing: timer, seat, gate, time on the timer's clock. |
| | **Signal samples** | The raw signal behind the passes, in the source's own units. |
| People | **Pilot** | A person in the persistent roster. |
| | **Class** | A name plus the pilots racing in it at this event. |
| Competition | **Race** | One start-to-stop flight. The atom. |
| | **Phase** | Field in, ranking out. Nests freely. |
| | **Heat** | The leaf phase: a lineup that is raced one or more times. |
| | **Ranking rule** | A pure function that turns results into a strict order. |
| | **Completion rule** | Says when a phase is done. |
| | **Format** | A named, reusable bundle: race rules, completion rule, ranking rule. |
| | **Seat reference** | A place in a lineup: a pilot, or "position N of phase X". |
| | **Ruling** | A human decision recorded as a fact. |

Underneath all of them sits the part of Grid that does not change: an append-only log, pure
adapters, pure folds, and a race clock set by the server. See §8.

**A word collision to know about.** The old docs use "phase" for two other things: a step of
the event pipeline (setup, practice, qualifying, mains, season) and a state of the old heat
state machine. In this doc **phase** means only the nesting container defined in §5.2.

---

## 3. Instruments

### 3.1 Timer (Agreed)

A timer is an instrument. Grid owns every setting and every record. Grid writes settings to
the timer and never reads them back as truth (old decisions D26 and D27, carried forward).

Timers differ in who owns the start of a race. This is recorded on each race (§5.1):

| Timer | Who starts the race | What Grid tells the timer |
|---|---|---|
| OFT | Grid | Nothing. The timer always listens and always reports. |
| RotorHazard | Grid | Start and stop, because RotorHazard needs them. |
| Velocidrone | The sim | Nothing. Grid follows the sim's race. |

OFT is the model of a well-behaved timer: Grid updates its config and receives crossings and
samples. Grid never tells it a race is starting or stopping.

**One program at a time changes an OFT timer** (OFT spec v0.9; built 2026-11-22). A timer
can be shared: Grid, RotorHazard through its plugin, and the timer's own page can all be
connected to it. Every one of them reads and gets laps. Only the one that has **control**
may change the timer's settings. Grid asks for control each time it connects, and the first
program to ask has it. When another program has it, Grid says so by name, changes nothing,
and points the director at the timer's own page, which is the one place control is moved.
This keeps programs that mean well out of each other's way. It is not security.

### 3.2 Seat and Profile (Agreed)

- A **seat** is one pilot's timing slot on a timer. It has a channel and thresholds (fixed
  enter/exit values, or automatic).
- **A seat is not a receiver.** A timer says how many seats it has, and how it serves them is
  the timer's business. One OFT receiver can serve several seats by hopping between
  channels, at a lower sample rate per seat. OFT reports each seat's real sample rate, and
  Grid shows it so the director can see the cost of adding seats.
- **A seat has an address, and its form depends on the timer.** On a video timer it is a
  channel. On Velocidrone it is a player name. On a transponder timer it is a transponder id.
  Players a sim sees are offered for adding to the roster. They are never added silently.
- A **profile** is a saved set of seat settings for a timer.
- Seats and profiles belong to the **timer**, outside any event.
- A timer may keep a **lap cooldown**: after a crossing on a seat it reports no other on
  that seat for a short while (2 seconds by default on OFT). It is there to swallow the
  bounce of one pass at the timer, so Grid is not shown a handful of crossings for one
  trip through the gate. It is a timer setting, saved in the profile. It is **not** the
  minimum lap (§5.1), and it should be shorter than it.
- A heat's lineup puts pilots on seats (§5.4). That lineup **is** the link between a pilot and
  a seat. There is no separate registration step.

This replaces the three-scope channel layout model (allowed set on the timer, per-event
layouts, per-heat binds and overrides).

Tuning follows grid-rh's Tune page: record a seat for as long as the director wants, draw the
trace, and adjust the thresholds against it.

### 3.3 Pass and signal samples (Agreed)

- A **pass** is one crossing on one seat at one gate. Its time is on the timer's own clock.
- Lap times are differences between pass times on that one clock. The time a pass arrived at
  Grid never affects a lap time.
- **Signal samples** are stored in the source's own units at the source's own resolution. An
  OFT receiver reports tenths of a dB, or millivolts if it reads a signal-strength pin;
  RotorHazard reports counts. Each stream carries a unit tag. Nothing is converted down, and
  nothing is converted from one unit to another.

### 3.4 Discovery (Agreed)

- The **Timers page lists every timer found by mDNS**, with a Connect button on each.
- A laptop, a timer and a plain switch have no DHCP server, so discovery must work on
  link-local addresses. IPv6 link-local is always present; IPv4 link-local is the fallback.
- A typed address always works as a last resort.
- **A timer keeps its identity when its address changes** (Ryan, 2026-11-13). An OFT timer
  has an id of its own. Grid keeps it with the timer, and when the timer shows up on the
  network at a new address (a new DHCP lease), Grid follows it there. It is still the same
  timer: its heats, its profiles and its laps are untouched. The id is an OFT thing; a kind
  of timer without one stays at the address it was given.
- **A timer's name is Grid's own, and a person can change it** (Ryan, 2026-11-22; built). A
  timer added from the network starts with the name it gives itself ("oft-3fa2"). **Rename**
  on the Timers page gives it a friendly one ("Start gate"), and that name is what every
  list, heat and page shows. The timer is not told. The name the timer gives itself is still
  shown, as "Calls itself …", on the Timers page and on the timer's own settings page, so a
  person can match a row to the box and to what the network shows. Renaming changes nothing
  that was timed: passes carry Grid's handle for the timer, not its name.

---

## 4. People

- **Pilot** (Agreed): a person in a roster that outlives any event. A pilot may carry ids
  from other systems, such as a MultiGP id and a sim handle.
- **Classes and tracks outlive events too** (Agreed). They are app-level lists, like pilots.
  An event picks its classes and its track from them. This is what lets a season treat
  "Open" at two events as the same class, and tells Velocidrone which track is flown.
- **Class** (Agreed): a name plus its **roster**, the pilots racing in that class at this
  event. A class is not a phase (§5.3).
- **Seed:** a pilot's position in a phase's field (§5.2).

A class simply has a roster (Agreed). There is no separate "entry" record.

### 4.1 The event's pilot list (Ryan, 2026-11-30; built, #617)

There are three lists, each a part of the one before:

1. **Grid's pilot list.** Every pilot Grid knows, for every event.
2. **The event's pilot list.** The pilots who are at this event. The director ticks them
   on the event's Details page.
3. **A class's roster.** The pilots racing in that class at this event. A pilot can be in
   many classes.

- A pilot on the event's list is **in the event** with no class and no heat. So a day of
  open practice, with no class set up, still has pilots: they get sign-in codes and can
  check in to an open seat from their phones. (This is what went wrong on the first whoop
  night: no class, so no pilots, so no codes.)
- A pilot in a class roster or named in a heat is in the event too, listed or not. Taking
  a pilot off the list never takes them out of a class or a heat; the dialog will not
  untick a pilot a class holds.
- The list keeps the director's order. It is one fact, `EventPilotsSet`, with the whole
  list each time.
- **Imports** (the server, MultiGP): into Grid's list first, then into the event's list
  when what is being imported is for one event.
  - **From the server (built).** When the event goes to a club on a server, the Pilots
    card on the Details page has **From the server**. It offers the club's pilots and
    members that Grid does not have yet (§13.7). The ones picked are added to Grid's list,
    tied to their accounts, and put on this event's list, in one step.
  - A club pilot Grid already has is not offered there. They are ticked with **Edit
    pilots**, like anyone else.
  - MultiGP is not built.
- **A class or a heat is filled from the event's pilots only** (Ryan, 2026-11-30; built).
  The class roster, heat, bracket and round robin pickers offer the pilots at the event
  and nobody else. A pilot who is not there is ticked on the Details page first. With
  nobody at the event yet, a picker says so and links to that page.
- A pilot already in a roster or a heat stays shown in its picker, at the event or not,
  so an older event still opens and can be changed.
- This is a rule of the console's pickers. The Director still takes a roster or a heat
  that names any pilot Grid has.

- **Check-in** to a class roster comes later. When it does, a pilot joins a class roster at
  check-in. (Checking in to an open **seat** during practice is built: §11.9.)
- **Pilots and spectators on their own phones**, and pilots signing up for heats, are in §11.
- **Teams** may come later, and the design leaves room for them (Agreed): a team is a named
  group of pilots at an event. Lineups, passes and races stay about pilots. Team results are
  a ranking rule that combines the results of a team's members. Nothing in §5 has to change
  to add this.

---

## 5. Competition

### 5.1 Race (Agreed)

A race is one start-to-stop flight. It is the atom. Every race has its own id and belongs to
one heat.

**States:**

```
ready → running → stopped → saved → discarded
                          → discarded
```

- The staging countdown is part of the start. It is not a state.
- **The director must save a race.** A stopped race is undecided until the director saves or
  discards it. No other race can start until they do.
- A save may carry a **needs marshal** flag and a note.
- A discard may carry a **reason**: false start, crash or obstruction, timer problem, or
  other. **The reason is optional and is one tap to pick.** A note is optional too.
- **A saved race can still be discarded**, in one step, until a phase that contains it is
  locked. The director does not have to un-save it first. This is how a false start called
  after the race is handled.
- A discarded race stays in the log. It does not count toward any ranking.

**Facts in the log:**

| Fact | Carries |
|---|---|
| Race started | race id, heat, lineup, who owned the start |
| Race stopped | race id |
| Race saved | race id, optional needs-marshal flag and note |
| Race discarded | race id, optional reason and note |

**Restarts** (Agreed): there is no "restart" type. A restart is a discard followed by the next
race of the same heat. The reason lives on the discard.

**Race rules** are the settings for one race. They are not set on the race. They come from the
format in force for the heat (§5.6).

- Start procedure: staging time, random hold, start tone. The console plays the tone.
- End condition: first to N laps, a fixed time plus a grace window, or open until stopped.
- Lap filters: minimum lap time, and "ignore crossings before" at the start. These two are
  **lap rules of the event** (Agreed, 2026-11-12): set once, on the Event page, and in force
  for every race of the event, flown or still to fly. A format may carry a minimum lap of
  its own for the rare phase that needs one; the nearest wins. Grid applies them to what the
  timer reports. A crossing they leave out stays in the log as "not counted", so nothing is
  lost. Nothing is written to a timer when a race starts.

- **New lap after a gap** (Ryan, 2026-11-30; built, #620). A format may set a time, in
  seconds. When a seat has had no counted crossing for that long, the next crossing
  **starts** a lap. It does not end one. The quiet in between is a **gap**: it has no lap
  time, does not count, and a run of laps in a row may not reach across it, like a
  restart. This is for practice, where a pilot lands, swaps a battery or hands the seat
  on, and the wait must not show as one long lap.
  - Nobody is dropped from a seat by it. A seat keeps its pilot (he liked that on the
    first whoop night). "Drop an idle seat" is a separate setting and stays empty.
  - It is measured from the last crossing that **counted**. A crossing the minimum lap
    left out does not start the wait again. A quiet of exactly the time is a gap.
  - With the first lap timed from the tone, a first crossing that late starts lap 1.
  - A person's ruling wins: a long lap the marshal put in or ruled to count is a lap.
  - Any format may set it, ranked or not. It must be longer than the minimum lap.
  - Marshal shows the gap as its own row ("Gap", no lap time) and a "G" on the trace.

### 5.2 Phase (Agreed)

A phase takes a **field** in and gives a **ranking** out. A phase may hold other phases, to
any depth. The same shape is used at every level: qualifying, a main, a bracket round and a
heat are all phases.

- **Field:** an ordered list of pilots. It is built from one or more slices, each a class
  roster, a pilot, "positions A to B of phase X", or an **imported list** (a Velocidrone
  leaderboard or a MultiGP list). The order of the field is the seed order, so a bracket can
  be seeded from an imported list with no qualifying flown.
- **Ranking:** a strict order of the field. Each place also carries the result behind it
  (laps, time, points, wins), so that a parent phase can combine rankings.
- **Label:** the director's own name for it (Qualifying, C-Main, Winners Round 2). The word
  "phase" appears in code and docs, rarely in the UI.

Free nesting is the model. Common shapes are offered as presets (§6) so nobody has to build a
tree by hand.

### 5.3 Event, class and phases (Agreed)

An event holds classes and phases. A class is not a phase.

```
Event
├─ Classes:  Open (roster),  Spec (roster)
└─ Phases
    ├─ Practice           serves Open and Spec
    ├─ Open Qualifying    serves Open
    ├─ Open Mains         serves Open
    ├─ Spec Qualifying    serves Spec
    └─ Spec Mains         serves Spec
```

- Each class generally has its own set of phases (qualifying, mains).
- **A ranked phase serves exactly one class.** The same pilots are often in several classes,
  so results are kept apart by class. There is no combined qualifying.
- Only an unranked phase can serve more than one class. Shared practice is the case.
- **Class standings** (Agreed; worked out by Grid since 2026-11-19): each class has the
  phases that count toward its result, in order. The first one decides: for a class with
  mains, the Mains ranking is the class standings. An earlier phase is only **reached back
  to** when the first leaves pilots unplaced or level, for example pilots who never made a
  main are ordered by Qualifying. Practice never counts. This is what gives every class a
  ranking from 1 to n.
  - **Which phases:** the director does not pick them. A phase is **for a class** when, in
    this order: the director said so when making it (a bracket or a round robin made from a
    class's roster keeps the class even if the pilots are then changed by hand); its field
    is that class's roster; it takes its pilots from a phase of that class; the phases
    inside it are for that class (a "Mains" holding heats seeded from qualifying); or the
    phase that holds it is. Every ranked phase that is for the class counts, as one unit:
    Qualifying with its heats is one phase, a bracket with its rounds is one. A phase that
    only names pilots, with no class said, is for no class.
  - **In what order:** the latest phase first, so the last thing raced decides.
  - **What the director can change:** the order (`StandingsSet`), and whether a phase counts
    at all (`PhaseCounts`): a fun race or a warm-up can be left out. A phase added after the
    order was set goes ahead of it.

### 5.4 Heat (Agreed)

A heat is the leaf phase. It holds a **lineup** and an ordered list of **races**.

- A heat can be raced more than once. Restarts, repeat runs, points over several races and
  Chase the Ace all use this.
- A lineup has one **seat reference** per seat: a named pilot, or "position N of phase X". A
  reference to an unfinished phase shows as its description ("Winner of Heat 3") until it
  resolves.

**Open seats in practice:** in an unranked phase a seat may be left open, with no pilot
named. Whoever flies on it is timed, and nothing is ranked.

In the console, **Add a heat** has an **Open seats** switch (built 2026-11-29). On, every
seat of the timer with no pilot named on it is left open, and the heat needs no pilot at
all. It starts on when the heat's format ranks nobody, and off otherwise. This is the only
setup check-in needs (§11.9): it is a thing of the heat's lineup, not of the format or the
phase. A heat already made has the same switch in Edit (§12.4).

**Channels when a lineup resolves:** each pilot keeps the channel they had in their previous
heat where possible. When two pilots in a heat collide, the **lower seed moves**. The
director can override the result, and the override is a ruling.

**A pilot who does not show:** they have no laps, so they rank last in the heat. Several
no-shows are ordered by seed. The director may also remove them from the heat, which is a
ruling. Removing them does not improve their place: see the no-show rule in §5.5.

**A pilot alone in a heat** (Agreed): byes in a bracket can leave one pilot in a heat. That
is the director's and the pilot's choice. The pilot can fly it, or the director can call the
heat done and the pilot advances without flying. The director can call any heat done this
way, whatever its completion rule says.

### 5.5 Ranking rules and completion rules (Agreed)

A **ranking rule** is a pure function. On a heat it reads the heat's saved races. On any other
phase it reads the rankings of its children.

Rules for a heat:

- finish order
- most laps
- best lap
- best N consecutive laps
- most wins across its races (Chase the Ace)
- **points summed across its races** (the pro-spec style: one heat flies N races, each race
  scores points, and the total decides the heat)

Rules for a phase with children:

- **stack in order:** place pilots by the highest child they reached (mains, brackets)
- **sum points** (round robin, season)
- **best result** across children (time trial over several rounds)

Three guarantees hold for every ranking rule:

1. **A ranking is a strict order.** Every rule ends in a tie-break chain. The last link is
   always the pilot's seed coming into the phase. For a bracket the chain is: finish position
   in the heat where the pilot went out, then seed.
2. **Pilots who never flew rank below everyone who did.** In any phase, a pilot with no
   race flown in that phase is placed after every pilot who flew, whatever their seed. Among
   themselves they are ordered by seed. In a 16 pilot bracket where the 8th seed misses
   their heats and everyone else races, the 8th seed finishes 16th.
3. **A ranking contains every pilot in the field exactly once.** Class standings therefore
   run from 1 to n, where n is the number of pilots in the class. Every preset is tested for
   this.

A **completion rule** says when a phase is done.

| Rule | Used by |
|---|---|
| After one saved race | Most heats, including the final of a lower main |
| After N saved races | Repeat runs, points over N races |
| When a pilot has N wins | Chase the Ace (N = 2) |
| When the director says so | Practice, single pilot runs |
| When every child is done | Any phase that holds phases |

**Rules are data, so custom rules can be defined** (Agreed).
The built-in rules above are not special code. Each is made from the same small set of
**measures** that Grid folds from races and heats:

- per heat: saved race count, time elapsed
- per pilot: laps, best lap, best N consecutive, total time, finish position, wins, points

A completion rule is a condition on measures ("any pilot's wins ≥ 2", "saved races ≥ 3"). A
ranking rule is an ordered list of measures to sort by, ending in seed. The first build ships
the named rules only. A rule editor comes later, and needs no engine change because the
named rules are already stored in this form.

### 5.6 Format (Agreed)

A **format** is a named, reusable bundle: race rules, a completion rule and a ranking rule for
heats, plus a points table when the ranking uses points.

- A format is set on a phase and **applies to every heat beneath it**.
- A phase lower down can set its own. The nearest one wins.

So a director sets "2 minutes, most laps" once on Qualifying. In a multi-main, each main
carries "first to 3 laps, one race", and only the A-Main final heat carries the Chase the Ace
format.

**What starts the first lap** (Agreed) is one of the race rules:

- **Hole shot** (the default): the pilot's first crossing starts lap 1. That crossing has no
  lap time.
- **From the tone:** the start tone starts lap 1, so the first crossing ends it.

**How a first-to-N race stops** (Agreed) is a race rule too. By default the director stops
it. As an option it stops by itself a set wait after every pilot has finished. The wait is
there for a hard track, where extra crossings are likely and the director may need the race
kept open to sort laps out. If a finishing lap is removed during the wait, the race keeps
going. A pilot who never finishes means the race never stops by itself, unless the director
marks them **out** (below).

**A time limit** (Agreed) can be set on any race that is not timed: first-to-N or open. The
race stops by itself at the limit, whoever has or has not finished. With both a limit and
the wait above, whichever comes first stops the race. The default is no limit.

Timing from the tone needs the tone's time on the timer's own clock. The same is true of the
filter that ignores crossings before the start. A timer that cannot give that time falls back
to the hole shot and filters nothing at the start. OFT can give it.

### 5.7 Ruling (Agreed)

A ruling is a human decision recorded as a fact in the log. Rulings are never automatic.

- Lap corrections: remove, insert, adjust, split.
- **Count a crossing** (Agreed, 2026-11-12): a crossing left out by a lap rule (too soon
  after the one before, or in the ignored stretch after the start) can be ruled to count.
  From then on no lap rule leaves it out. A lap put in by hand is the same: the lap rules
  are for what a timer reports, never for a person's call. Removing it is the way back.
- **There is one way to remove a lap, and it always behaves the same.** Take laps A, B and C
  in a row. Removing B leaves A as it was, because A was a full lap. C now starts where A
  ended, so B's time becomes part of C. Like a race discard, a removal takes an optional
  reason that is one tap to pick (false detection, incorrect lap, other). The reason is a
  label only and never changes the result. A removal can be undone.
- **Restart point:** the one other thing that can happen to lap B. Marking B as a restart
  means B has no lap time at all, and A and C both stay as they were. A and C can never be
  used together: "best N consecutive" may not span a restart. Always marked by a person.
- **False start:** names the pilot and the race.
- **Out** (Built 2026-11-18, #510): names the pilot and the race. The pilot crashed or will
  not finish. It answers the two open questions this way:
  - "DNF" and "crashed" are **one thing**, called Out. Grid does not ask why.
  - **It changes when the race ends, never the result.** A race that stops by itself stops
    waiting for a pilot who is out. The laps they flew still count, and they are ranked on
    them like anyone else. In a first-to-N race that already puts them below every pilot
    who finished, since they have fewer laps.
  - It can be marked while the race is staging, running or stopped, and taken back
    ("Back in"). Once the race is saved the mark stays as part of the record.
  - **Not built:** ignoring gate crossings after the mark. A quad carried back through the
    gate still counts a lap, and the marshal removes it.
- Penalties: time added, points changed, disqualification.
- **Position override:** the director can always set a pilot's position **in a heat**. It
  takes effect from there on: every lineup and ranking that reads the heat sees the new
  order. It holds until the director clears it. Positions in a phase above a heat are never
  set by hand; they follow from the heats.
- Lineup and channel overrides, including removing a no-show.

**False starts:**

- **A false start always means a restart.** If it is called during the race, the race is
  stopped and discarded. If it is called after the full race has run, that race is discarded
  and re-run. A race never stands with a false start in it.
- The false start is recorded against the pilot, so it can be counted.
- A phase may carry a **false start limit**. The count covers every race under that phase.
- When a pilot reaches the limit, Grid shows the count and proposes the disqualification. The
  director confirms it.
- A disqualified pilot is dropped from later lineups in that phase and ranked below everyone
  who kept racing.
- **A place the pilot had already earned** (a bump-up spot they won): by default the next
  pilot moves up and takes it. When disqualifying, the director can choose to **keep the
  place empty** instead. Then nobody moves up, and that seat in the next heat stays empty.
- Default limits for presets: none in qualifying; **2 across a whole multi-main**; 2 across a
  whole bracket.

### 5.8 Official results (Agreed)

Results become official by **locking a phase**. Locking a phase locks everything beneath it.

- A race's result can be protested, and rulings can change it, until a phase that contains it
  is locked.
- **A locked phase can be unlocked** by the director. Unlocking is a ruling and is logged.
- **Protests:** a protest is filed against a race and resolved once. A phase cannot be
  locked while it holds an open protest. There is no timed protest window; the lock is the
  cut-off.
- Single pilot mode never shows the lock or the protest tools.
- When a ruling changes a finished heat that later lineups refer to: lineups that
  have not raced yet update by themselves. A heat that has already raced is flagged for the
  director and is not changed.

### 5.9 The run queue (Agreed)

The director decides the order heats are flown.

- **Any heat whose lineup has resolved can be started at any time.** Grid never forces an
  order.
- Grid keeps a **run queue**: a suggested order the director can drag around.
- The default queue runs one phase to completion, class by class.
- Helpers reorder it on request, for example alternating two classes, or spacing out a pilot
  who flies in both.

### 5.10 Details filled in from the doc audit (Agreed)

The section-by-section audit of the older docs (§10) found things the old design handled that
this doc had not said. These are the ones with an obvious answer. The ones that need Ryan's
call were put to him and are folded in above.

- **A pass is tied to a race.** When a pass is logged while a race is running, it is stamped
  with that race's id. Passes outside any race are logged without one. (Old decision D20.)
- **The seat settings in force are logged with the race.** The race started fact carries
  each seat's channel and thresholds, so a trace can be reviewed honestly later even after
  the profile has changed.
- **One shared countdown.** A "race starting" fact is logged when staging begins and carries
  the planned tone time on the server clock. Every console and overlay counts down from it.
  The race started fact is logged at the tone.
- **A timer says what it can do.** Signal samples, adjustable thresholds, tunable channels,
  several gates, and who owns the start are declared by the adapter. Grid hides what a timer
  cannot do.
- **Sources also report session edges.** A sim reports when its own race starts and ends.
  That is how "the sim owns the start" (§3.1) works.
- **Rulings name their race.** A lap correction or penalty carries a race id. A ruling on a
  discarded race is rejected. A removal can be undone, and a removed crossing is never
  proposed again. (Old decisions D23 and D25.)
- **A format is frozen once it has saved races under it.** To change the rules mid-phase,
  the director sets a new format on the phases still to run. (Old decision D24.)
- **Provisional and official.** A saved race is provisional. A locked phase is official.
  Readers such as overlays and exports can see which. A discarded race is never shown as a
  result and never pushed to an outside service.
- **Tune recordings belong to the timer.** They are stored with the timer, outside any event.

---

### 5.11 Start sounds (Wanted 2026-11-19, not designed, not built)

Notes from a night of flying. This also takes over from issue #193 (the sounds panel),
which was closed in favour of this section.

**Today.** The console plays three pips in the last three seconds and a long tone at the
start. That is fixed in the code. The format holds a staging time and nothing else about
the start. The random hold in §5.1 is not built. Laps are spoken. A hole shot makes no
sound.

**Wanted.**

- **A tone on the hole shot.** Always wanted.
- **A choice of start sounds**, because it changes from night to night:
  - one tone, on go only;
  - a tone every second, then go;
  - a few pips, then go (what there is today).
- **A spoken start with a random wait.** A voice says "Arm your quads. On the tone in less
  than N." N is the longest wait of a random start between M and N seconds. Nothing sounds
  during the wait. One tone sounds on go.
- **A sounds panel** (from #193), one place to set sound up:
  - a test tone, to check the speakers before a race;
  - volume and mute;
  - the start tone's sound;
  - lap callouts on or off, and what they say.

**To decide before building.**

- Where the choice lives: on the format (it travels with the race rules), on the event, or
  on the console as a setting. The random wait (M and N) changes when the race starts, so
  it is a race rule. Which sounds play is closer to a console setting.
- The random wait needs the Director to pick the time and keep it off every screen, so
  nobody can see the tone coming. Today every console counts down to a tone time it is told.
- Whether a tone sounds on every lap, or only on the hole shot.
- What the voice says for a start with no random wait.

## 6. Presets

A preset is a **generator**. It runs once, sized to the field, and writes plain phases, heats,
seat references and formats. The director can then edit any part by hand.

| Shape | Composition |
|---|---|
| Practice | Heats with no ranking rule, done when the director says so |
| Time trial | Lineups from the roster; each heat ranked by best N consecutive; parent takes each pilot's best result |
| Head-to-head round | Lineups from a seed; ranked by points or finish order |
| Points heat | One heat, N races, points summed across them |
| Round robin | R rounds of heats, pilots dealt differently each round; ranked by points summed across every heat |
| Bracket | A chain of rounds where each lineup refers to earlier heats (see below). Every round is a phase that holds its heats, the final too, so each round opens the same way |
| Mains | Brackets stacked with bump-ups (§6.1) |
| Chase the Ace | One heat, raced until a pilot has two wins |
| Single pilot | One heat with one pilot, done when the director says so, best 3 consecutive |
| Season | A ranking rule over several events |

**Built 2026-11-18:** a generated bracket makes every round a phase, even a round with one
heat (it used to put a one-heat round straight in the bracket). The Director keeps a
bracket's rounds latest first, because the ranking stacks them in that order. The console
shows them in the order they can be flown: a round comes after every round that feeds it.
Where two could go in either order the losers round is first, so double elimination reads
a winners round, then the losers rounds it feeds, then the next winners round (Ryan,
2026-11-18). A bracket, a set of mains and a round robin keep every heat in their rounds, so
the console offers no "+ Heat" or sign-up on the phase itself, and its page shows a
"Ranking" card where a plain phase shows "Heats and ranking".

**Built 2026-11-18:** the console has one Add phase dialog for every kind (Ryan: no row
of different "add" buttons). Its "Kind" is Empty, Bracket, Multi-Main or Round Robin. A new generator is
one more kind there. A phase's own page has Add phase too, for a phase inside it. Mains are
kept best first (A-Main first) and shown bottom main first, the order they are flown.

**Built 2026-11-18: the round robin preset** (#69). It writes one phase holding a phase for
each round, each holding that round's heats. Rules it keeps:

- A round has as few heats as hold the field, the same size or one apart. Round 1 spreads
  the seeds across the heats.
- **Seats are always mixed** (Ryan, 2026-11-18; the first build kept a pilot on one seat
  all day, which meant pilots who shared a seat never met). Any two pilots can meet. The
  later rounds are mixed so that pairs of pilots meet as evenly as they can. Where the
  numbers allow a perfect mix, the deal finds it: 16 pilots in heats of four over five
  rounds meet each other exactly once.
- **Then seats are chosen for the fewest seat changes**, because a change of seat is a
  change of video channel. Even meetings always win over fewer changes. In practice a pilot
  changes seat about one round in four.
- The deal is worked out from fixed numbers, so the same request always gives the same
  heats and seats.
- It ranks by the format's points summed across every heat, then wins, then best lap. Each
  round has its own table too.
- Lineups are named pilots, or places of another phase's ranking, so every heat is ready as
  soon as the field is known.

**Decided 2026-11-18:** Chase the Ace stays one heat, raced until a pilot has two wins. It
is not split into several heats in a phase. In a bracket that heat still sits in its own
"Final" phase, like every other round, so the final is never a heat on its own.

**Brackets** (Agreed). One generator covers every shape Ryan runs: single or double
elimination, heats of 2 to 8 pilots, and any field from 3 pilots up. The director picks the
heat size (how many seats), how many advance from each heat (at most half), and single or
double.

- Round 1 deals the field into as few heats as hold it, all the same size or one apart.
  Seeds are spread by a snake: with 8 pilots and 4 seats, 1-4-5-8 race 2-3-6-7.
- The top pilots of each heat advance, round after round, until one heat is left. Two pilots
  out of the same heat are kept apart in the next round where that is possible.
- **Single elimination:** fail to advance and you are out. The last heat is the final.
- **Double elimination:** fail to advance and you drop to the losers side. The losers side
  races down between each drop. The best of the winners final and of the losers final meet
  in the final.
- A field that fits in one heat is just a final.
- Pilots are placed by the last round they flew. Pilots who go out in the same round are
  ordered by their place in their heat, then by seed.
- A 16 pilot double elimination with 4 seats is 14 heats.

**Big events** (70 to 100 pilots) run as mains of 16: the generator takes the number per
main and the number who bump up, and says how many mains the field needs. 96 pilots with 2
bumping up is 7 mains.

**The display hint** (Agreed in aim). The engine never needs to know which preset made a
tree. Views and overlays do: a double elimination bracket, a mains ladder and a points table
each want to be drawn their own way. So a preset stamps the phase it creates with a **display
hint** naming that layout.

- Only views and overlays read the hint. Rankings, completion and seat references never do.
- If the director edits the tree until the layout no longer fits, the view falls back to the
  plain list of heats.
- When the modular overlay system arrives, a custom overlay picks its layout from the same
  hint.

### 6.1 The hardest case: multi-main with double elimination (Agreed)

This is the test the model was checked against.

```
Open (class)
├─ Qualifying                  no false start limit
└─ Mains                       false start limit 2; ranking: stack the mains
    ├─ D-Main  (double elimination; final is one race)
    ├─ C-Main  (field = a qualifying slice + D-Main top n)
    ├─ B-Main  (field = a qualifying slice + C-Main top n)
    └─ A-Main  (field = a qualifying slice + B-Main top n; final is Chase the Ace)
```

- Each main is a double elimination bracket: phases of heats whose lineups refer to earlier
  heats.
- The top n of each main bump up into the next one. That is a field built from two slices.
- The finals differ only by format:

| Final | Completion rule | Ranking rule |
|---|---|---|
| D, C and B mains | after one saved race | finish order |
| A-Main | when a pilot has two wins | wins, then finish order |

- The class standings run across all the mains, 1 to n:

| Places | Who |
|---|---|
| 1 to a | A-Main's ranking, including pilots who bumped up into it |
| next | pilots who finished in B-Main and did not bump up, in B-Main order |
| next | the same for C-Main, then D-Main |
| last | pilots in the class who never flew a main, in qualifying order |

- A false start in D-Main and another in B-Main add up to two, because the limit sits on the
  Mains phase.

---

## 7. UI modes (Agreed, detail later)

A mode chooses what the UI shows. It never changes the model underneath.

**Full mode is built first** (Ryan, 2026-11-12). The other modes come once a single pilot
can run a home series in full mode. Full mode takes its shape from grid-rh, one page per
job. The pages are on two sides with a switch between them (Ryan, 2026-11-13). **Setup** is
what is kept for every event: Events, Timers, Seats, Pilots, Classes, Formats, Video. **Event** is
the open event: Details, Phases, Run, Marshal, Results, Overlays. Each side remembers its
page, and Help is on both. What it keeps from grid-rh: lap rules set once on the
event, seat profiles, the format list, the Run and Marshal pages, tuning on a recording,
and built-in help. What it leaves behind: teams (individual is the norm), archives, and
RotorHazard's shape of stages, heats and rounds.

- **Single pilot mode:** close to what RaceGOW mode shows in grid-rh. Hides locking and
  protests.
- **Simple mode.**
- **Full mode.**
- Later: custom modes, where the director picks what is shown.

Overlays start as a simple integration. Later they become a modular system that people can
pull data from to build their own. The video features of grid-rh's companion should end up in
Grid.

---

## 8. What stays, what is rebuilt

Work happens in this repo on the `primitives` branch, cut from `devel`.

| Area | Plan |
|---|---|
| Build system: `xtask`, CI, release, Tauri, Docker | Keep |
| The log, storage, replay | Keep |
| Adapter interface, clock alignment, dedup | Keep |
| OFT adapter | New, and built first, against `oftd --fake` |
| RotorHazard adapter and plugin | Full rewrite, after OFT. The verified RotorHazard facts in `transport.rs` and `rotorhazard-plugin.html` are kept as the record |
| Velocidrone adapter | Never finished or tested. Rebuilt after RotorHazard; unmerged work is on branch `vd-core-484` |
| Component library and the UI look | Keep |
| Event vocabulary for competition | Replace with §5 |
| Engine: formats, rounds, the six-state heat | Rebuild on the primitives |
| Projections | Rebuild; keep the corrected-passes folds |
| Server: rounds, heats, channels, control | Rebuild; keep auth, streaming, timers, pilots |
| Console screens | Rebuild; take the Run, Tune and Marshal designs from grid-rh |

**Order** (Ryan left this to Claude), with progress as of 2026-11-09:

1. Settle this doc. **Done.**
2. Audit the docs marked under review. **Done**; wholly old docs are in `docs/archive/`.
3. Cut the code down to a skeleton that still builds and passes CI. **Done.**
   `docs/port-list.md` lists what was removed that is worth porting back.
4. Grow the primitives upward from the race, each with tests. **The engine is built**
   (`crates/engine`, pure, about 100 tests):
   - `race`: the race states and checked commands (§5.1).
   - `laps`: laps per seat, with remove, restore, insert, adjust and restart (§5.7).
   - `heat`: a race's finishing order, heat standings, completion rules (§5.4, §5.5).
   - `phase`: the tree, fields, seat references, combined rankings, inherited formats.
   - `presets`: brackets of any shape and stacked mains, checked against §6.1 and against
     96 pilots in mains of 16.
   - `rulings`: false starts, disqualification, locking, protests (§5.7, §5.8).
5. Wire the engine into the Director. **Done** for the server side:
   - `engine::state`: one event's whole state, the one check every command goes through,
     and the facts time alone makes true (a countdown reaching its tone, a timed race
     running out).
   - `server::control`: `GET /events/{id}/state` (one snapshot), `POST …/commands`,
     `POST …/presets/bracket` and `…/presets/mains`, `POST …/passes`, and
     `GET …/changes` (a feed of the log cursor; a console that hears a new cursor reads the
     snapshot again).
   - The console: the event page (phases, "Up next", classes with rosters and standings,
     rulings on heats and phases), the Run page (start, countdown and tone, stop, save or
     discard), and the Marshal page (a to-do list, lap rulings, the race's signal trace,
     protests). A heat is timed by a timer, or by the bench, where crossings are a button.
   - The race overlay (`#/overlay/race`, a page for an OBS browser source) is the panel
     grid-rh's race overlay drew, on Grid's data: the same sizes, the run's name as the
     title, the hole shot, pilot colours, and two logos. Where it sits (corner, offsets,
     size, background) is one look for the whole Director, set on the Overlays page and
     used live, in the replay and in every redrawn video.
6. Timers. **The OFT adapter is built:**
   - `adapters::oft`: a Timer's messages translated to Grid's events, and the clock fit.
     Pure, tested with messages from the spec.
   - `server::timers`: the timer directory (`GET`/`POST /timers`, `DELETE /timers/{id}`),
     with each timer's live status.
   - `app::oft`: one connection per OFT timer. It resumes after a dropped link without
     losing or repeating a crossing, logs into the active event, and measures the timer's
     clock so the start tone can be placed on it.
   - Tested in CI against a fake timer inside the test, and by hand against `oftd --fake`.
   - **Signal:** a signal chunk now holds signed levels in the timer's own unit (counts,
     tenths of a dB, or tenths of a dBm), never converted. OFT signal is taken at full rate
     and logged while a race is on, with three seconds either side, in chunks about a
     second long. Signal outside a race is not kept.
   - **Console:** a Timers page (add, remove, live status), and the add-heat and
     add-bracket dialogs pick which timer times the heat. "Bench" stays as a choice with
     no timer, where crossings are logged by hand.
   - Checked by hand on 2026-11-10: a heat run against `oftd --fake` through the Director
     gave laps from the timer, lap 1 timed from the tone, and the race's signal in the log.
   - **Settings and live signal** (server side): `GET`/`PUT /timers/{id}/config` read and
     write the timer's seats, frequencies, threshold and minimum lap. Every write is read
     back, and a write the timer did not keep is reported as refused. `GET
     /timers/{id}/live` sends live signal and each seat's levels for tuning; none of that is
     logged. Checked by hand against `oftd --fake`.
   - **Tune page** in the console: each seat's frequency and on/off, a live signal trace
     per seat with the enter, exit and noise floor levels drawn on it, and the detection
     settings. Changes are a draft until "Apply to timer". Not yet run against a real timer.
   - **OFT protocol v0.4, server side:** a seat can carry its own threshold on a timer
     that says it takes them, and OFT timers are found on the network (`GET
     /timers/discovered`). The Tune page has a seat's own levels and the Timers page has
     "Found on the network". Both were checked in a browser against the real daemon.
   - **OFT changes of 2026-11-12:** the exit hold (how long the signal must stay below the
     exit level before a crossing ends) is read, shown on the Tune page and written back.
     Before this, every "Apply to timer" put it back to the timer's default. A timer that
     can keep its settings across a restart is asked to keep them after every change; this
     part is tested against a fake only, because `oftd` cannot keep settings. The timer's
     network address and restart are left to the timer's own page.
   - **Minimum lap and lap cooldown (2026-11-12, Ryan):** the minimum lap is a lap rule of
     the event (§5.1), applied by Grid. The timer's own `min_lap_ms` is treated as a lap
     cooldown for bounce: a timer setting on the Seats page, 2 seconds by default, saved in
     the seat profile. Grid no longer writes to a timer when a race starts. (For one
     evening Grid set the timer's minimum lap to the format's at every start; that is
     gone.)
   - **OFT spec v0.5 (2026-11-12):** `seats_per_node` is gone from the protocol; the timer
     decides how seats are spread over its receivers. Grid no longer reads, shows or sends
     it. A v0.4 timer, which needs the field in a write, refuses "Apply to timer" until its
     firmware is updated.
   - **OFT spec v0.8 (2026-11-22): level units.** A receiver says what its level numbers
     measure, and a timer passes that on for each receiver: tenths of a dB, or millivolts
     for a receiver built on an RX5808. Grid used to call every OFT level tenths of a dB.
     Now each seat's signal, its logged enter and exit levels and a crossing's peak carry
     the unit of the receiver serving that seat. The Tune page shows and takes numbers in
     the timer's unit (dB with one decimal, whole millivolts). A unit Grid does not know
     is kept as plain counts, with no unit claimed. Grid reads the timer's receiver list
     again every 15 seconds, since a receiver can report in, or come back from a firmware
     update in another unit, after the timer's `hello`. A saved seat profile records its
     unit and is refused on a timer that now measures in another: 150 is 15 dB on one
     receiver and 150 mV on another.
     - From v0.7 and v0.8 Grid does not use: the wiring pins (`/pins`), a receiver's chip
       name, and `fw.update.node_image`. Those belong to the timer's own page.
     - Not done: the Tune page shows one unit for a whole timer. A timer whose seats are
       on receivers of different units shows each seat's live numbers in its own unit, but
       the timer-wide levels fields in one.
   - **OFT spec v0.9 (2026-11-22): control, and `config_rev`.** One program at a time may
     change a timer (§3.1).
     - Grid claims control on its stream when it connects, as "GridFPV" and the
       computer's name, so two installations can be told apart on the timer's page. While
       Grid has control, the key the timer gave it rides on every write (the settings, "keep
       these", the pass window). The key never leaves the Director.
     - `TimerStatus.control` says who has control: nobody, Grid, or another program by
       name. `control_name` is the name Grid claimed under. A timer older than v0.9 has
       neither, and is written to as before.
     - When another program has control, Grid does not send the write at all, and the
       answer names the program. A `423` from the timer is put into the same words. The
       Timers, Seats and Tune pages show a notice with a link to the timer's own page;
       "Apply to timer" and the profile box are off. The Run page's pass window warning
       says the same when the timer's window is not the event's.
     - After a dropped link Grid claims again with its key and gets its place back (the
       timer holds it for ten seconds). A restarted timer is claimed afresh.
     - Control reaches Grid a moment before Grid hears of it, so a write refused with a
       `423` waits up to a second for a new key and is sent once more.
     - When control comes to Grid, or to nobody, Grid checks the event's pass window on
       the timer and puts it back. That is the only setting Grid sends again: the rest of
       a timer's settings live on the timer, and Grid reads them from it.
     - `config_rev` is a count the timer moves whenever its settings change, whoever
       changed them. `TimerStatus.config_rev` carries it. When it moves, the Director reads
       the seat channels again and checks the pass window, and the Seats and Tune pages
       read the settings again. A draft the director was making is kept, with a notice
       that the timer changed under it.
     - Grid never sends `POST /control`. Only the timer's own page chooses the writer.
     - Tested in CI against the fake timer, which keeps claims the way the spec says, and
       against the real daemon (`oft_live.rs`) with a second program holding control.
   - **OFT spec v0.12 (2026-11-28): the timer's own page, and what is wrong.** A timer's
     own management (its network address, wiring pins, firmware, restart) left the
     protocol. Grid never used those endpoints or the `network`, `pins` and `fw.update`
     capabilities, so nothing was taken out.
     - `/info` may carry `manage_url`, the address of the timer's own page.
       `TimerStatus.manage_url` carries it as a full address. Grid reads `/info` as soon
       as a timer connects. The Timers page has a **Timer page** link, and the "another
       program has control" warning links there. Grid no longer guesses that the page is
       at the timer's address: a timer that names no page gets no link. Only `http` and
       `https` addresses are made into links.
     - A timer's `status` carries `problems`, a list of short names.
       `TimerStatus.timer_problems` carries them, and the console turns `node_missing`,
       `safe_mode` and `crashed` into words on the Timers page and as warnings on the Run
       page. A name Grid does not know is shown as the timer wrote it. They are cleared
       when the link drops. A problem does not block Start: like a timer that is not
       connected, it is a warning and the director decides.
     - Grid reads `problems` from the stream's `status` message, which both reference
       timers send it in. The spec names only `GET /status`; a timer that sent it only
       there would show no problems in Grid.
     - Receiver ids changed with Node firmware 0.2.0. Grid keeps a receiver's id only in
       memory, to know each seat's unit, and learns it again at every connect. Nothing
       stored names a receiver.
   - **A timer that restarts mid-race:** its clock begins again. The laps either side are
     kept, and the stretch across the restart has no time.
   - **Tested against the real daemon** (`crates/app/tests/oft_live.rs`, local only):
     settings, races, the race's signal, a restart between races and one mid-race.
7. Rewrite each as-built doc (protocol, live state, testing, marshaling) when its area is
   rebuilt, not before. **Started:** `docs/api.md` lists every route as built, and the
   Protocol doc's banner points at it.

8. Full mode in the console (2026-11-12). **Built**, one page per job, on two sides
   (Setup and Event) with a switch between them:
   - **Details** (the event's first page): details with Edit (`PUT /events/{id}`), the
     event's lap rules, classes.
   - **Seats:** one timer's seats, live signal and timer settings, as a draft that is
     applied and read back. Seat **profiles** (`GET`/`POST /timers/{id}/profiles`, apply
     writes to the timer). **Tune** on a seat records its signal and sets the enter and
     exit levels on the recording; the passes shown follow the timer's own rule with its
     exit hold. A recording lives in the page only.
   - **Timers:** the directory, with timers found on the network.
   - **Pilots** and **Classes:** the lists that outlive events.
   - **Phases:** a short list (one line a phase, with where it stands and the heat on the
     timer), then Up next, then heats that stand alone; and Add phase, Add heat, Add
     bracket. A line opens **the phase's own page**: its own heats and lineups, its ranking
     and rulings, and its sign-up sheet. A phase inside a phase (a bracket's round) is not
     shown there in full: the page lists the phases inside as lines, and each has a page
     of its own. On the list, a phase that holds phases unfolds to show them. A phase or
     heat is given a saved format; a heat under a phase can use the phase's. (Reworked
     2026-11-17: the page used to be one long tree with every sign-up sheet stacked above
     it.)
   - **Formats:** the saved formats (`/formats`) as a table, with an editor over the same
     rules-as-data the engine reads (§5.5). A new Director starts with four.
   - **Run:** a phase, then one of its heats, on the timer. Keyboard shortcuts, lap
     callouts, and the best run of N laps on a seat card.
   - **Marshal:** opens on the race that most needs a look; the race list shows one phase
     at a time and leaves discarded races out unless asked.
   - **Results:** class standings and each phase's ranking with the numbers behind it.
   - **Help:** one page per console page, Markdown in `docs/help/`, bundled into the
     console so it works with no internet.

**Built in the engine since the first pass:** the run queue (§5.9: the ready heats, the
director's order, and a helper that spaces pilots out), class standings (§5.3), a first-to-N
race that can stop itself, and a time limit for races that are not timed (§5.6).

**Also built:** a pilot keeps their seat, and so their channel, from one heat to the next
(§5.4). Only seats filled from another phase are moved; when two pilots last flew the same
seat, the higher seed keeps it. A director's override of the result is not built.

**Not built yet in the engine:** time and points penalties.

**Known loose ends** (as of 2026-11-10; none blocks a race):

- The overlay, the Run page and the Results page work out "best N consecutive laps"
  themselves (one shared helper), as the engine also does. The Director should serve it, so
  the rule lives in one place.
- A phase's format cannot be changed in the console once it is added; the phase is removed
  and added again. A phase cannot be renamed or moved.
- Tune recordings live in the page. §5.10 says they belong to the timer and are stored
  with it; that is not built.
- The event's lap rules apply to races under a locked phase too. Changing them after a
  lock changes an official result without an unlock.
- A race has no "saved at" time in the snapshot, so the overlay infers how long to keep a
  result on screen.
- The trace of a race in which the timer restarted is drawn on two clocks at once. The lap
  list is right; the picture is not.
- A class cannot be removed from an event in the console. A timer can be removed while a
  heat still uses it.
- Every unlocked phase row has a Lock button, which is a lot on a big bracket.
- The timer list and the active event are polled, not pushed. So are the saved formats
  and the seat profiles: a second console sees a change on its next read.
- Refusing a start with no countdown on a timer that needs warning is not enforced.
- The desktop app is not compiled or run by any gate on this machine.

**OFT in tests** (Agreed): the OFT repos will live on GitHub eventually. Until then Grid
uses the local checkout at `~/development/fpv/open-fpv-timer`, and tests that need a fake
Timer run locally only. Anything that depends on the local checkout sits behind a cargo
feature that CI does not enable, so CI on GitHub stays green.

**Not in the first build:** timing with no timer (a manual adapter where the director taps
laps), and seasons. Season rules such as "best N of M events" need measures that §5.5 does
not have yet; they are added when seasons are built. Seasons are for the server only
(§13.11).

**Video in marshaling: built** (asked for by Ryan on 2026-11-10, released in v0.5.1; the
plan is kept here as written). When reviewing laps today,
Ryan opens the OBS recording made through grid-rh's video page and reads the lap times off
the overlay. Grid should do this natively:

- In Marshal, picking a heat opens a small window with that race's recorded video.
- The video follows the marker on the signal trace. Where there is no signal data, it
  follows the race time instead.
- This means grid-rh's video features move into Grid, as already planned.

What the design must leave room for, and does: a race already has its start on the server
clock, and every crossing has a time. A recording only needs one more fact in the log, saying
which race it covers and what server time its first frame is. Then any moment in the race
maps to a moment in the video. Nothing in §5 changes.

**Video, step 1: built** (Ryan, 2026-11-15: "it should be built in to Grid itself, no need
for a separate app"). grid-rh's video companion is being ported into the Director, not
kept as a second program. The Director talks to OBS itself and has it record each race:
started at the countdown, stopped a few seconds after the stop, named after the race,
moved to a trash folder on a discard. The fact described above is in the log
(`VideoRecorded`: the file, and the Director's clock at its first frame). Settings and
status are on the Video page under Setup, and the Run page says before Start if a race
would not be recorded. Grid is run as the native app on the OBS machine, so moving files is
the normal case.

**Video, step 2: built** (Ryan, 2026-11-15: "do redrawing and then the source record now
together"). Two things, which need each other:

- **A scene of its own.** Instead of OBS's own recording, the Director can record one
  scene through the Source Record plugin: the clean scene, with the camera and no overlay.
  A second scene with the live overlay on it can be recorded alongside. OBS's own recording
  and stream are left alone.
- **Drawing the overlay afterwards.** The overlay has a replay page, which shows a
  finished race as it stood at any moment of its recording. The Director opens that page in
  a browser with no window, takes a picture of it for every frame, and has ffmpeg lay the
  pictures over the clean recording. So a lap fixed in Marshal shows in the video: fix the
  lap, draw again.

Two more facts carry this. `VideoRecorded` says whether the file is clean, where the
overlay scene's file is, and a mark of the laps that one was filmed with. `VideoRendered`
names a drawn video and the mark of the laps it shows. The mark is worked out from the
race's laps, so the snapshot can say for every race whether its overlaid video still
matches: filmed, drawn, none yet, or laps changed. Neither fact changes a result.

The Marshal page plays a race's video lined up with its clock: a line on each signal trace
shows where the video is, and a click on a trace moves the video there.

ffmpeg is not shipped with Grid and there is no installer to fetch it. The Video page has a
**Get ffmpeg** button: the Director downloads a ready-made build with the system's `curl`
and `tar` and keeps it in `tools` in the data folder. This keeps the desktop app one
portable file with its data beside it.

**Moving to another computer: built** (Ryan, 2026-11-15: "an easy way to copy or export all
our grid data so we can move it between computers"). The Data page saves one zip of
everything that is not tied to a computer: pilots, classes, formats, seat profiles, timers,
the open event and every event's log. The video setup stays behind (it holds the OBS
password and paths on that machine), and so do recordings. Bringing a copy in **replaces**
the data; it does not merge. The Director only checks and keeps the file. The swap happens
at the next start, before any file is open, and what was there is moved to a `backups`
folder. Nothing is deleted.

**To discuss once the base is done:** whether Grid should control video itself, the way
FPVTrackside does, instead of leaving capture to OBS. This was decided against for grid-rh.
Ryan wants the question opened again for the native app.

**Decided elsewhere and unchanged:**

- grid-rh stays a separate project. It is dropped once Grid does the job.
- The kit always has an OFT Timer. The Director does not act as a timer itself.
- Re-detection is deferred. The path is `oft-core` compiled to WASM in the console.
- Per-seat thresholds go into OFT spec v0.4.

**Old decisions carried forward** (by title; each to be re-checked during the doc revision):
D4 (the console owns the start tone), D9 (the desktop app embeds the Director), D16 (the
RotorHazard plugin), D21 and D22 (runtime clocks, serialized writes), D25 (the removal
record), D26 and D27 (timers are instruments). The rest of the old decision log describes the
round and heat model that this doc replaces.

---

## 9. Questions from the build (all answered)

Six questions came up while building the engine. Ryan answered them on 2026-11-09. Each
answer is now part of the section named, and is built and tested unless it says otherwise.

| Question | Answer | Where |
|---|---|---|
| A disqualified pilot had won a bump-up spot. Who gets it? | The next pilot, by default. The director can keep the spot empty instead | §5.7 |
| Is the first crossing always the hole shot? | It is a race rule. Hole shot is the default; timing from the tone is the other choice | §5.6 |
| Which bracket shapes? | All of them: heats of 2 to 8, single and double elimination, 3 pilots up to 100, big events as mains of 16 | §6 |
| Must a pilot alone in a heat fly? | Director's and pilot's choice: fly it, or the director calls the heat done | §5.4 |
| Does a position override stick? | It is set on a heat and takes effect from there on, until cleared | §5.7 |
| "Ignore crossings before the start" | Comes with the OFT adapter. The filter is built; it needs the tone on the timer's clock | §5.6 |

**Still open:** time and points penalties are not designed in detail yet. They are added
when the Marshal page is built.

---

## 10. Status of the other docs

Nothing was deleted. Each older doc carries a banner at the top. Docs that are wholly old were
moved to `docs/archive/`. Docs under review stay in `docs/` until they are rewritten.

**Old design, kept for history.** These live in `docs/archive/`. Do not build against them.

| Doc | Why it is old |
|---|---|
| `format-model.html` | Three round types as primitives; replaced by §5 and §6 |
| `race-engine.html` | Format generators and the round model |
| `heat-lifecycle.html` | The six-state heat; replaced by the race states in §5.1 |
| `channel-model.html` | Three-scope channel layouts; replaced by seats and profiles |
| `decisions.html` | The old decision log; a new log starts with this doc |
| `event-pipeline.html` and the five `pipeline-*.html` | A fixed pipeline of event stages; replaced by free nesting |
| `roadmap.html` | The old build plan |
| `marshaling-plan.html` | A finished build plan |
| `release-audit-2026-07.html` | An audit of code that is being rebuilt |
| `board-reconciliation-2026-08.md` | A finished working ledger |
| `portable-race-day-2026-11.md` | The proposal this doc grew out of; its vocabulary advice was rejected |
| `timer-hardware-research-2026-11.md` | Research toward a timer of Grid's own. Grid has none: timers and their protocol are the OFT project |

**Under review.** The spine parts still stand. The competition vocabulary is old. Every one
of these was read in full on 2026-11-09, and its banner names the sections that are old.

| Doc | What still stands |
|---|---|
| `vision.html` | The thesis and principles |
| `architecture.html` | The log, the stack, one protocol |
| `timer-adapters.html` | The adapter interface, clocks, passes |
| `live-state-clock.html` | The live fold and the server race clock |
| `protocol.html` | Snapshot plus change stream, auth |
| `marshaling.html` | Lap corrections, signal as evidence, audit |
| `testing-strategy.html` | Golden cases and replay |
| `rotorhazard-plugin.html` | The RotorHazard integration as built |
| `clients.html`, `streaming.html`, `integrations.html` | Surfaces, OBS control, MultiGP and open data |
| `cloud.html` | The push, the warehouse, accounts; its season layer is old |
| `code-conventions.html` | Workspace rules; the crate list will change |
| `mock-race-day.md` | The mock harness; its steps follow the old heat flow |

**Current:** this doc, and `conventions.html` (how docs are written).

---

## 11. People at the race: spectators, pilots and sign-up (Agreed, not built)

Agreed with Ryan on 2026-11-16, over one long discussion. Nothing here is built. The
GitHub issues are #14 (the page), #432 (who may do what) and #16 (the remote server).

Until now only the director used Grid. This section adds the other people at a race.

**Built so far** (2026-11-16):

- **Step 1, letting other devices in safely.** The desktop app answered only its own
  computer, and anything that could reach the Director could run the race. Now a switch on
  the Network page (off by default) starts a second listener for other devices. A device
  that is not the Grid computer is a **visitor**: it can read the public pages and nothing
  else. A director on another device signs in with the access token. The rules and the
  routes are in `docs/api.md` ("Who may do what").
- **Step 2, the spectator's page** (§11.2). A visitor's browser shows the open event: the
  race that is on with a running clock and each lap as it is flown, or how the last race
  ended; the heats coming up with who is in them; and the results. It updates by itself and
  follows the director to another event. It reads the console's own snapshot through
  `/public/event…`, with the director's things taken out (video paths, notes, protests, a
  pilot's real name and outside ids, a timer's address).
- **Step 3, a pilot signs in** (§11.3). Each pilot in an event has a six-character code.
  The director opens the **Pilot sign-in** card on the event's Details page and shows a
  pilot theirs, as letters or as a QR code. The pilot types it on their phone, or scans
  it, and the page then knows them by name. One device at a time; one event; the director
  can give a new code or sign a phone out.
- **Step 4, what a pilot sees** (§11.2). A signed-in pilot gets a **Me** tab: their heats
  in the order they will fly, how many heats away each is, the seat and, for a seat on a
  timer, its channel; and their own races lap by lap with the best lap marked. An alert
  sits above every tab when they are two heats away or closer, next, or flying now, and
  the phone buzzes each time it gets closer. It only reaches a phone with the page open.
  Everyone, pilot or not, sees each seat's channel in the heats coming up. A pilot's row
  is marked in the race, the heats and the results.
- **Step 5, sign-up** (§11.5). A phase that holds heats can be set for pilots to sign up.
  The director turns it on from the Phases page and gets a sheet: heats down, seats across.
  Pilots take a free seat, leave theirs, or take the next free spot on a seat, from a
  **Sign up** tab on their phones. Heats are plain heats under the phase, numbered as they
  appear; at most N that are open and not full exist at once, and the next appears when one
  fills, is started, or is closed. The limits (spots held, runs, rest) bind pilots; the
  director is bound only by what cannot be otherwise. The director adds, drops (counted or
  not), pulls forward on the same seat, closes a heat to pilots, and gives runs to everyone
  or to one pilot.

  Where the build differs from the text below, and why:

  - **"On the timer."** As §11.5 says, a heat locks to pilots when the director puts it on
    the timer, and the director can add a pilot up to the start. (The first build could
    not do this, because the heat on the timer was kept only in the console's address
    bar. Since step 8 the Director keeps it.) Taking a heat off the timer without flying
    it opens it to pilots again. The **Close to pilots** button is still there, for
    closing a heat that is not on the timer.
  - **A drop after the race.** A pilot in a saved race has used a run. To give it back,
    the director gives that pilot one more run, since a flown heat cannot be changed.
  - **Not built:** opening and closing sign-up on a set time.
- **Step 6, the kiosk** (§11.4). A tablet at the race director's stand, opened at
  `#/kiosk`. **Only the director makes a tablet a kiosk**: the Network page makes a
  **kiosk code**, the director types it on the tablet, and the code is used up. One code,
  one tablet. The tablet is then listed on the Network page until the director removes
  it. A pilot's phone cannot become a kiosk.

  With nobody at it a kiosk shows a code box and nothing else. A pilot types their own
  code (or a handheld scanner types the link in their QR code) and gets the sign-up sheet
  as a large grid for a tablet on its side. They press **Done** when finished. The page
  signs them out by itself after 45 seconds with no touch, counting down for the last 15.
  A reload signs the pilot out too; the tablet stays a kiosk.

  A code typed at a kiosk does **not** count as the pilot's one device, so it never signs
  their phone out. The Director gives the kiosk a **pass** that lives in memory only,
  works for that pilot and event, only on a tablet that is still a kiosk, and stops 2
  minutes after it was last used, or when the director gives the pilot a new code or
  signs them out.

  - Kiosks come in on the same listener as phones. What keeps a phone from being a kiosk
    is the kiosk code, not the port (agreed with Ryan, 2026-11-17).
  - **Not built: the tablet's camera reading a QR code.** A browser only gives a page the
    camera over HTTPS or on the computer itself, and Grid at the field is plain HTTP on
    the local network. A cheap handheld scanner that types what it reads works today.
- **Step 7, the pages after the first try-out** (Ryan, 2026-11-17).
  - **Spectators** get the race, the heats coming up and the results. They do not see
    sign-up at all.
  - **Pilots** get the same three, plus **Me** and **Sign up**. The way in is a **Pilot**
    link in the top corner; signed in, their callsign and **Sign out** are there.
  - **Results** are picked phase first, then **Overall** or one heat. A heat shows each
    of its races, and a race opens to its lap times in a large format. So does a race on
    the pilot's own tab.
  - **One race tab, always called Current race** (Ryan, 2026-11-17). It shows **the heat
    on the timer**, always with a clock: who is in it before it is flown, its race while
    that is on, and its result once it is saved. The result stays until the director puts
    another heat on the timer.
  - **A seat is named with its channel wherever it is named**: "Seat 2 · R2". The channel
    is what a pilot needs. It comes from the timer, so a bench seat has none. The console
    and the visitor's page read it the same way, into the one name resolver.
  - **The sign-up sheet a pilot sees lists only heats still open.** A heat that is closed,
    on or flown is off it. A full open heat stays, since someone may drop out. The
    director's sheet shows every heat.
  - **Kiosks can be named** on the Network page ("By the gate"), and a kiosk shows its
    name while it waits. Kiosks stay on the same listener as phones (agreed).
  - **The director's sign-in** from another device is at `#/director`. Nothing on the
    visitor's page links to it. The director is expected at the Grid computer.
- **Step 8, the heat on the timer is the Director's** (Ryan, 2026-11-17: "I have to set
  the heat that is on the timer. That is always the heat I am referring to when I say the
  active race. You absolutely should know about it").
  - **On the timer** is one heat: the one the director is running now, whether its race
    has started or not. The director puts a heat there from the Run page or with **Run**
    on a heat. Starting a race puts its heat there too. It stays after the race is saved,
    until another heat is put on.
  - It is a fact in the event's log (`HeatOnTimer`), so every console, the spectators'
    page, the pilots' alerts and sign-up all read the same heat, and it is kept when Grid
    is closed and opened.
  - While a race is waiting to be saved or thrown out, no other heat can go on the timer.
  - **"The current race" means the heat on the timer, everywhere.**
  - Before the director has put anything on the timer, the Run page shows the heat that
    would be run first and tells the Director so.
  - The kiosk shows one sign-up sheet at a time, with a picker when a pilot is in more
    than one, and only the sheets that pilot is in.

### 11.1 Two parts, and the rule between them

- **Local:** people at the race use their own phones, on the field's network, served by
  the Director. No internet is needed.
- **Remote:** a server away from the field shows the same things and keeps long-term
  records. It is covered in §11.7, as rules only.

**The rule:** race day never needs the remote part. Grid must never rely on any one hosted
service. Everything in §11.2 to §11.6 works with the laptop alone.

### 11.2 Two kinds of visitor

| Visitor | Signs in? | Can do |
|---|---|---|
| **Spectator** | No | Look only |
| **Pilot** | Yes (§11.3) | Everything a spectator can, plus their own things |

**A spectator sees:** the race that is on, results and standings, and the heats coming up
with who is in them.

**A pilot also sees:** their own upcoming heats, the channel for each one, the sign-up
(§11.5), and their own race data laid out more cleanly.

**Alerts** for a pilot: "you are 2 heats out", "you are next". With no internet these can
only reach a phone that has the page open (a sound, a buzz, a banner). Alerts to a locked
phone go through Apple's and Google's services, which need internet, so those belong to the
remote part.

The director's console is not part of this. It keeps its own access rules.

### 11.3 Who a pilot is, at the race

- **The Director's pilot list is who people are at a race.** It works with no internet.
- **The director adds every pilot,** by hand or by import (from MultiGP, for example). A
  pilot never adds themselves.
- **Signing in:** each pilot has a short **code** for the event. The director shows it
  from the console as a **QR code** and the pilot scans it, or the pilot types the code.
  The QR code is only the code in a form a camera can read.
- **It lasts for that event only.**
- **One device.** If a pilot signs in on a second phone, the first one is signed out.
- A pilot who is signed in through a remote server account does not need the event sign-in.

There are two QR codes, for two jobs:

| Code | Who it is for | What it does |
|---|---|---|
| **Event code** | Anyone | Opens the page as a spectator. It can be printed or put on a screen |
| **Pilot code** | One pilot | Signs that pilot in. The director shows it from the console |

### 11.4 The kiosk

A **kiosk** is a tablet the director sets up at the race director's stand, for a pilot
with no phone or a flat battery. It must exist. Only the director can make one, with a
kiosk code that works once (Ryan, 2026-11-17).

A pilot does **not** just tap their name. To act at the kiosk they prove who they are with
their code (§11.3): they type it, or hold up its QR code, on a phone or printed. There is
no separate PIN.

### 11.5 Sign-up

A phase can be set so that **pilots put themselves into heats**. This is for practice and
qualifying, in general.

**Sign-up is never required.** A practice with open seats (§5.4) always works: the timer
runs, pilots go up when they like and sort it out between themselves, and lap times are
called out by seat or channel, not by name.

**The rules:**

- **Where it is set:** on the phase.
- **Who can sign up:** the pilots registered for that phase. Where a phase serves two
  classes, pilots from both can share a heat.
- **When:** the director opens sign-up and closes it. The director can also set a time
  for it to open and a time for it to close, so it happens by itself.
- **Heats:** each has its number from the moment it appears, and heats fly in number
  order. So a pilot who signed up for heat 7 knows heat 6 flies first.
- **How many are open:** at most **N** heats that are not full are open at once. The
  director sets N. When one fills, the next one opens.

  Say N is 3. Heats 1, 2 and 3 open. Heat 1 gets one pilot, heat 2 fills, heat 3 gets
  three. Heat 4 opens, because only heats 1 and 3 are not full. When heat 4 fills, heat 5
  opens.
- **A heat that is not full can still fly.** It is the director's job to see that no heat
  flies with one pilot. The tool for that is the **pull** (below).
- **Taking a spot:** a pilot picks a heat and a free seat. Any free seat: Grid does not
  give pilots a seat. A seat is a channel, and it is the same channel for the whole phase.
  There is also **next free** on a seat, which takes the first open spot on that seat.
- **More than one spot:** a pilot can hold spots in several heats, even two in a row.

**Limits**, all set by the director:

| Limit | What it caps | Default |
|---|---|---|
| **Open heats (N)** | How many heats that are not full are open at once | 3 |
| **Spots held at once** | How many spots a pilot can hold that are not flown yet | To be chosen |
| **Total runs** | How many heats a pilot can fly in the phase | To be chosen |
| **Rest between heats** | Heats a pilot must sit out between two of theirs | Off |

The director raises a limit for **everyone at once**. That is the normal case ("one more
run each"). The director can also change it for **one pilot**, at any time.

**What uses up a run:** a race that is saved. A race that is discarded or flown again does
not.

**Leaving and dropping:**

- A pilot can leave a spot until the director puts the heat on the timer.
- From then on the heat is **locked** to pilots. Only the director can change it. The
  director can still add a pilot up to the moment of Start.
- The director can **drop** a pilot from a heat, and chooses whether it counts as a run.
  Not counting it is for a pilot who never got to fly, or had video trouble.

**The pull:** when a heat is thin, the director can pull a pilot forward from a later
heat. A pilot is only pulled onto **the same seat** they signed up for, so their channel
does not change. The pilot gets an alert. Grid does not ask them: the director asks in
person first.

**Three ways in:** the pilot's own phone, the kiosk, and the director's console.

**Results:** every run a pilot flies in the phase feeds the phase's ranking under its
format (§5.5, §5.6). Sign-up adds no new ranking rule.

### 11.6 What is taken from ZippyQ, and what is not

MultiGP's ZippyQ does a similar job and was looked at for ideas. Its rules are a good
start. Ryan's view of its screens: "a pain and not user friendly". So Grid takes rules, not
screens.

- **Taken:** a limit on spots held at once beside the total; one button for the next free
  spot; a kiosk; the run count shown beside each name; moving pilots up to fill a thin
  heat.
- **Different:** ZippyQ is one line per channel, and a pilot gets the next slot in it. In
  Grid a pilot picks a heat and a seat, with N heats open, so friends can fly together.

### 11.7 The remote server: rules only

The server is not designed yet. These rules are agreed, and anything built must keep them.

- **No reliance.** Grid never depends on any one hosted service. Race day works without
  the server (§11.1).
- **Self-hosted and hosted.** Anyone can run their own server. A hosted one may also be
  offered.
- **The open-source version always has every feature.** A hosted service may keep some
  things private, but never a feature.
- **Accounts belong to a server.** No single account for the whole world is needed.
- **If there is ever one central Grid service,** accounts on it must be free, and it is
  the most trusted source of who a pilot is.
- **Matching a pilot to an account:** a pilot has an id on each server and gives it to the
  director, who puts it on the pilot. It is one more outside id (§4).
- **A pilot can link their accounts** on two servers. Both servers must agree to the link,
  and servers need stronger sign-in than the event code. Once linked, the pilot can see
  their data from either server.
- **The server shows what the local page shows**, plus long-term records. So the page and
  its reads should be one thing, served from two places.
- **Video** on the server comes later.

### 11.8 Order of work, and what is not decided

**Local comes first** (Ryan, 2026-11-16). The remote part is second: "once we figure out
local, then remote becomes easier." Long-term records come last.

One case shows what remote is for. Ryan runs RaceGOW on a laptop in the garage and wants to
see the results on his desktop upstairs while editing. A computer on the same home network
can already do that by opening the local page. A server is for when the two are not on the
same network, or the laptop is switched off.

**Not decided yet:**

- The defaults for spots held at once and total runs.
- What the server stores, and how a Director sends it when there is internet. Settled
  2026-11-26: §13.
- Which long-term records come first: results per pilot, seasons, records per track.

Lap callouts on an open seat (checked 2026-11-29): a seat nobody holds is called by its
seat, "Seat 2, lap 3, 31.20". Once a pilot checks in, their laps are called by callsign.
Nothing is said at the moment a seat changes hands. The channel is not spoken.

Callouts never fall behind (Ryan, 2026-11-30, after a whoop night on a short track). One
line is said at a time. A seat has at most one lap waiting, its newest. A lap that has
waited more than 15 seconds is not called. While laps are waiting the line is short, with
no lap number: "Ana, 6.77".

### 11.9 Check-in to an open seat (Built 2026-11-18, #399)

This is for practice run as **one long heat**. The heat has open seats (§5.4), the director
starts its race, and the timer just runs. Sign-up (§11.5) is for practice planned as heats.
Check-in is for practice with no plan at all.

- **Taking a seat.** A pilot who wants to fly takes an open seat. Only a seat with no pilot
  named on it can be taken, and only while the race is counting down or running.
- **Whose laps.** The pilot's **first pass after taking the seat starts their first lap**.
  The lap that was under way when they took it is not theirs. This is decided by the order
  of the log, never by a clock.
- **When it ends.** A pilot keeps the seat until someone else takes it, they drop it, or the
  director drops them. Their laps stay theirs. One spell on a seat is a **stint**.
- **One seat at a time.** A pilot who takes a second seat leaves the first.
- **Idle drop.** A format can set "drop an idle seat after N seconds". A seat with no pass
  for that long is dropped by the Director. The wait starts again at each pass. Left empty,
  nobody is dropped.
- **Practice laps are the pilot's, ranked or not.** They show on the pilot's own page under
  "My practice", live while they fly.
- **Ranking** (Ryan, 2026-11-18). A pilot who took a seat is in the heat, after the pilots
  its lineup names, and is ranked on **the laps they flew while they held a seat**. Laps
  flown on a seat nobody held are nobody's and rank nobody. If the format ranks nobody
  (open practice as it comes), nothing changes. Several stints by one pilot in a race are
  ranked together, and no lap or run of laps spans the gap between two stints.
- **Three ways in,** like sign-up: the pilot's phone, the kiosk, and the director's Run
  page. A pilot can only ever take or drop a seat for themselves.

**Not built:** a pilot marking themselves
"out" (a checked-in pilot drops the seat instead); check-in to a class roster (§4), which is
a different thing with the same name.

### 11.10 Three ways in: the Grid computer, Public and Remote RD (Built 2026-11-18)

Grid is reached three ways. Each is a listener on its own port, and the way a request came
in decides what it may do.

| Way in | For | Port | Switch |
|---|---|---|---|
| **The Grid computer** | The director, sitting at it. No password | 8080, this computer only | Always on |
| **Public** | Spectators, pilots, kiosks (§11.2 to §11.5) | 80, or 8081 when 80 cannot be used | **Enable Public** |
| **Remote RD** | The director, on another device. The whole console | 8082 | **Enable Remote RD** |

The rules:

- **The Grid computer's own listener is never put on the network.** Whoever reaches it is
  trusted as the director, so it only ever listens on this computer. There is no setting,
  flag or start-up option that changes this. A Director on a machine with no screen is
  reached through an SSH tunnel, which arrives as the machine itself.
- **Nobody is the director at the Public door.** A token or a director's sign-in sent
  there is not looked at, and the director's sign-in does not answer there. This holds even
  for a browser that is signed in at the Remote RD door: a browser sends its cookies to
  every port of an address, and at the Public door they count for nothing.
- **The Remote RD door is not for looking.** Until the access token is shown it gives the
  sign-in page and nothing about the race, not even the event's name.
- **Nobody who comes in by a door is local,** even from the Grid computer itself.
- **Both doors are off until switched on,** each by its own switch on the Network page.
  Switching one off closes every connection it had open.
- **Ports.** Each door has a usual port and the director can pick another. Public tries 80
  first, so the address is short to type and to put in a QR code; where the computer does
  not allow that, it uses 8081 and says so. The two doors and the Grid computer's own
  listener never share a port.

**The access token** is what the Remote RD door asks for.

- Grid makes it the first time the door is opened: twelve letters and digits, in three
  groups, with none that look alike. The director can type their own instead.
- It is **shown on the Grid computer**, at any time. A device that signed in with it is
  never told it, and cannot change it.
- Changing it, or shutting the door, signs every other device out at once and closes what
  they had open.
- It is kept in `network.json`, which stays out of a copy made on the Data page.

A kiosk, a pilot's QR code and the spectator's page all use the **Public** address.

**The kiosk's QR code** (built 2026-11-18). While a kiosk waits for a pilot it shows a QR
code that opens the public pages on a pilot's own phone. It holds an address and nothing
else. It is drawn in Grid's colours, not black and white: Grid's dark ground for the
squares, a pale tint of Grid's green behind them. The squares are always the dark ones, so
every phone camera reads it. The address is the one the kiosk itself opened Grid by.

**The public address** (built 2026-11-18). The director types the address people should
use to reach the public pages, on the Network page. Every address Grid gives out for the
public pages, and every QR code (a pilot's, the printed sheet, the kiosk's), then uses it
and not a number. It is a whole address, with `http` or `https`, and nothing but a name and
a port: no path and nothing after `?` or `#`, so nothing can ride along in a QR code. It
covers two cases:

- **A name on the race network**, where the field's network has DNS: `http://grid.race.lan`.
- **An address on the internet.** The Director runs at the track on a hotspot or a
  satellite link, and a tunnel (Cloudflare Tunnel, or the like) carries an internet address
  such as `https://race.example.org` to the Public door. People then need not be on the
  field's network at all.

Grid does not run DNS or a tunnel itself; it only uses the address it is told. Only the
**Public** door is ever put behind a tunnel: the Remote RD door and the Grid computer's own
listener stay on the field's network.

**Agreed, not built.** Each of these is decided (Ryan, 2026-11-18) and waits its turn.

- **HTTPS.** Three ways, built in this order: the director's own key and certificate; a
  certificate Grid signs itself (every phone warns about it, so it suits Remote RD more
  than Public); and Certbot, as an option only, since it needs the internet and race day
  must not (§11.1). With HTTPS on, Public's usual port is 443.
- **Overlays for an OBS on a second computer.** Today the overlay pages are served by the
  Grid computer's own listener, so OBS must run on the Grid computer. The plan is to serve
  them at the Public door, since an overlay shows only what a spectator may see, and to
  keep the overlay settings for the director. To check first: that the overlay pages read
  nothing but the public routes.

## 12. Setup is set once (Agreed 2026-11-18)

**The rule:** Setup is what a director sets before the event and then leaves alone. During
an event the only Setup page they should need is a timer's seats. Anything that belongs to
one event is on the event's side.

What that changed (built 2026-11-18):

- **Overlays** is a Setup page. What an overlay shows is the open event, but where it
  sits, its logos and its URLs are the same for every event.
- **Video** in Setup is only how OBS is set up. What was recorded, and the overlay runs,
  are on the event's **Recordings** page.
- **Seats** puts the timer's own settings first, and each seat's signal inside that seat's
  row, with its settings.
- **Formats** is laid out like Classes: one row each.
- **Classes:** Grid still ships with the standard classes, and they are **not special**:
  each can be edited, hidden or removed like a class the director made. The ones removed
  can all be put back, as shipped. The tag beside a class is its **org**: free text, or
  empty. There is no fixed list of orgs, no "Custom" tag and no "Built-in" mark.
- **Data** is out of the menu. Grid is portable, so "where the data is" is not shown. The
  page still works at its address, and the Director's routes are unchanged.

**The event's pages** got the same pass (built 2026-11-18):

- **Details** says less. Each class is a block that is shut until opened; inside is its
  roster, changed in place.
- **Pilot codes** is a page of its own among the event's pages: the sign-in codes (§11.3),
  and a sheet of them to print, four or six to a page, with each pilot's callsign, QR code
  and code. The browser prints it, or saves it as a PDF.

### 12.1 More than one timer (Built 2026-11-28, the event owns its timing 2026-11-29, one timer counts per race 2026-11-29. Direction is not built)

A director with several timers gives each one a **part**. Four things were wanted. Three
are built.

- **Primary and alternates** (built). Two or more timers at the **same gate**, the
  start/finish. One is the **primary**. An **alternate** is the backup: it listens to
  every race, and a race's laps are counted from it when the primary fails.
- **Splits** (built). Timers at **other gates** round the course. A pass there is not a
  lap. It gives split times, and shows a pilot's progress during a lap.
- **Speed trap** (built). **Two gates and the distance between them.** Speed is that
  distance divided by the time between the two passes. It is the average speed over that
  stretch, not a top speed.
- **Direction** (wanted 2026-11-28, not built). Two timers at the **same gate**, one aimed
  at the side pilots come from, one at the side they leave by. See the end of this
  section.

**None of this knows what kind of timer it is.** A part is given to a timer by its handle.
The engine sees passes, each with a timer, a seat, a gate and a time. An OFT timer, a
RotorHazard timer and a sim are the same to it. A source that reports several gates by
itself (a sim) gives splits with no second timer: its own gate number is named as the
split gate's source.

#### The event's timing, and saved profiles

**An event owns its timing** (agreed 2026-11-29). The event's timing is the answer to
"which timer does what" at this event. It is set on the event's **Details** page.

It holds:

- the **primary**, the timer at the start/finish.
- the **alternates**, first choice first.
- the **split gates**, in the order a pilot meets them after the start/finish. Each has a
  name and one or more timers.
- the **speed traps**. Each names two gates and a distance in metres. The start/finish can
  be either end. The second gate must come after the first in the lap.
- the **unit** speeds are shown in: km/h or mph.

The event's timing is picked as one of two things:

- **One timer.** That timer is the primary and there is nothing else.
- **A saved profile.** The event gets a **copy**. Changing the copy does not change the
  saved profile, and changing the saved profile does not change the event.

After that it is changed in the event: a part for each timer, the gates, the traps.

**A change holds from the next race started.** This is how a timer that breaks down
mid-event is handled: the director changes the event's primary once, and every heat still
to fly follows. Nothing has to be done heat by heat.

A **saved profile** is a template. It is set on the **Timers** page in Setup and saved by
name, like a seat profile. It times nothing by itself. One saved profile is marked as the
one **new events start with**: a new event gets a copy of it. A director with two courses
keeps two profiles. On the Timers page, the first part ever picked makes a profile called
"Default" and marks it, so a small setup needs one click.

**Save to Setup** on the event's Timing card keeps the event's timing as a saved profile:
a **new** one, or **over** one that is there.

There is no profile kept for each timer. Picking one timer for an event does the same job,
and there is nothing to keep in step.

Removing a timer takes it out of every saved profile and out of every event's timing. An
alternate moves up when the primary is removed. Only the removed timer is taken out: an
event brought in from another computer keeps the timers it names, though this Director
does not have them.

#### What a heat is timed by

Each heat has a **Timed by** choice (agreed 2026-11-29):

- **Event timing** (the default). The heat's seats are the seats of the event's primary,
  by number. The heat does not hold the timer's name. It is worked out each time, so a
  heat made before the event's timing changed is flown on the timers the event has now.
  Its races get the event's alternates, split gates and speed traps.
- **One timer.** The heat is timed by that timer alone, whatever the event's timing says.
  A practice heat on another gate, or a rerun on the backup.
- **The Bench.** Crossings are logged by hand.

A heat cannot carry a whole timing of its own. If the course changes, the event's timing
changes.

A heat timed by the event's timing cannot be started while the event has no primary. It
is also refused, with the reason, when the primary has **fewer seats** than the heat uses
(a six-seat heat after a swap to a four-seat backup), or when the primary is a timer this
Director does not have (an event brought in from another computer).

A pilot **keeps their seat number** from one heat to the next across a change of primary,
and so keeps their channel.

**A race keeps the timers it was flown on.** When a race starts, the timers that time it
are written into the race (`RaceTiming` on `RaceSetup`). Changing the event's timing later
changes no race that was already flown.

In the code: the event's timing is `EventTiming`, set by the `TimingSet` fact in the
event's own log. A heat seat timed by the event carries the stand-in timer handle
`event-timing` and a seat number counted from 0; the engine swaps it for the primary when
it works the heat out (`crates/engine/src/phase.rs`).

#### Seats: seat 2 is seat 2 on every timer

A seat is matched across timers **by its number** (agreed 2026-11-28). The
**primary's channels are every timer's channels**: when the primary's seats are saved,
Grid writes the same channels, and which seats are on, to each alternate and each
split-gate timer, and reads them back. Each timer keeps **its own levels**, because it
stands in a different place.

The timers follow the **open event's** timing. With no event open, no timer follows
another.

- On the Seats page a following timer's channel fields are locked, with "Set on
  ‹primary›" as the tooltip.
- A timer with fewer seats than the primary covers the first ones, and says so.
- A timer Grid cannot write to (another program has control of it, §3.1) says so on the
  Timers page. Nothing is written while the primary's own channels are not known, so a
  primary that is switched off never switches the other timers' seats off.

#### Which timer counts

**A race's laps come from one timer** (agreed 2026-11-29, after the first build). That is
the primary, unless the race is switched to an alternate. Two timers' crossings are never
mixed into one pilot's laps.

The first build did mix them: a pass only the alternate heard counted as a lap. It took a
page of rules to say when two crossings were the same pass, two reviews found lost and
doubled laps in it, and no other race software we looked at does it (RotorHazard and
FPVTrackside have split gates only). So it was taken out. The alternate is there for when
the primary **fails**, not for when it misses one pass.

- **An alternate listens to the whole race.** Every crossing it hears is kept. None of
  them is a lap while the primary is the timer counted.
- **Switching counts the whole race from the alternate**, from the start, on the
  alternate's own clock. It is not joined on to the primary's laps part-way. If the
  primary dies on lap 3, the alternate heard laps 1 to 5 itself, and those are the laps.
  So there is no seam where a pass could be lost or counted twice.
- **It can be switched back.** Both timers' crossings are kept, so the race is simply
  read from the other one again.
- **Grid switches by itself once.** When the primary's link **drops during a running
  race** and has been down for **three seconds**, the race goes to the first alternate
  that is there: its link is up and its clock was measured for this race. The race then
  says Grid did this. After that, or once a person has set it, Grid never switches that
  race again: the choice is a person's.
- A primary that was **already away when the race started** is not switched by Grid. The
  director can see it is off before starting, and changes the event's primary.
- **A person can switch at any time** on the Marshal page, in either direction, until the
  race is locked.
- A primary that is **connected but deaf** cannot be seen by Grid. That one is always the
  marshal's call.
- **Rulings stay with the timer they were made on.** Removing or moving one timer's
  crossing changes nothing in the other timer's reading. A lap put in by hand belongs to
  the timer that was counted when it was put in.
- The lap filters (minimum lap, the start, the stretch after the start) work inside the
  one timer's crossings, the same as for a race with one timer.

**The alternate's times.** Each timer's start of the race is placed on its own clock once
and never moved. An alternate's laps are read on its **own clock**, against its **own
start**. So a lap time from the alternate is exactly what the alternate measured, and it
does not depend on the primary at all. The laps are then **shown** on the primary's clock,
moved by the gap between the two starts: one fixed amount for the whole race. If the
primary's start is only placed later (it was dead at the start and measured afterwards),
where the laps are shown moves and the laps themselves do not. Where the alternate's own
start was never placed (its clock was never measured), its laps are still read, with the
first crossing as the hole shot.

**Missed passes.** A pass an alternate counted, with no crossing of the counted timer
within **one second** of it (or within the minimum lap, when that is shorter), is shown
to the marshal as a pass the counted timer **missed**. It is not a lap. The marshal can add it as one with one click. A pass the
marshal already removed, or put in by hand, is not listed.

**How many each timer heard.** A race shows, for each timer at the start/finish, how many
of the race's passes it heard. The passes are the crossings that count plus the missed
ones. This tells the director whether a timer can be trusted. Nothing is scored on it.

In the code: the switch is the `LapTimerSet` fact. `RaceLaps::seat` reads the counted
timer, `RaceLaps::seat_heard_by` reads any one timer, and `RaceLaps::compare` gives the
missed passes and the counts (`crates/engine/src/laps.rs`).

#### Splits and speed

- A split pass belongs to the lap it falls in: after the crossing that started the lap
  and before the one that ended it. The lap being flown has its splits as they happen.
- A gate heard twice in one lap gives its **first** pass. A gate with two timers uses the
  first one in its list that heard the pilot.
- A split time is from the start of the lap. Pages also show the time since the gate
  before it.
- **No ranking rule uses splits or speeds.** They are shown, not scored.
- A speed above **500 km/h** is not shown. It comes from two clocks being a hair out of
  step over a short stretch, not from a drone.
- A first lap timed **from the tone** has no speed from the start/finish: the drone was
  standing on the pad, not flying through the gate.
- A speed is worked out inside one lap. The start/finish as the first gate is the lap's
  start; as the second, the lap's end.
- Shown on the **Run** page as they happen. The Run page names the fastest through each
  trap. Spectators get the same split times and speeds; which timer heard a pass is the
  marshal's business only.
- **A race that is over has no lap in the air.** A gate passed after the last lap (a
  cool-down pass, a landing) is no split and no top speed.
- On an **open seat**, the lap in the air belongs to whoever holds the seat only once they
  have started a lap of their own. The lap the pilot before them left is shown as nobody's.
- Shown after the race too (built 2026-11-29). The **Results** page has each pilot's top
  speed through every trap, the fastest through each trap, and a lap's splits and speeds
  in its tooltip. The **pilot and spectator page** has the same top speeds, and its
  **Lap times** box lists every lap's split times and speeds. A pilot's own races show
  their top speeds.
- **Who leads on the track** (built 2026-11-29). While a race with split gates is
  running, each pilot has a **track position**: who has passed the most gates (the
  start/finish and the split gates), and among those level, who got there first. Live
  pages show the order by it, so a pass at a split gate moves a pilot up before the lap
  ends. It is for showing only. The place in the race is still worked out from laps.
- **Splits are not marshalled** (agreed 2026-11-29). The Marshal page shows the primary
  and the alternates only. It has no split times or speeds on it.

#### The Marshal page: which timer to look at

A race with alternates has a **timer picker** on the Marshal page (agreed 2026-11-29). It
opens on the timer the laps are counted from, and marks it. Picking another timer shows
**that timer's** laps and signal for each seat, to look at only. Its trace is moved onto
the primary's clock so the two line up. **Count from** switches the race to the timer
being looked at. The page also shows how many passes each timer heard, the passes the
counted timer missed, and a notice when Grid switched the race itself.

#### Two clocks

A pass's time is on its own timer's clock (§3.3). Lap times always stay on one clock:
the clock of the timer that heard the laps.

- An **alternate's** crossings are laid beside the primary's by the gap between the two
  timers' starts of the race (see "Which timer counts"). That gap is fixed for the race.
- A **split** pass is put on the primary's clock through the offset Grid measures for
  each timer (`ClockOffset`, §8), as it stands when the pass comes in. A split timer
  whose clock was never measured gives no splits.
- A timer that **restarts** mid-race begins a new clock. Its own laps have no lap time
  across the restart. The other timers' laps are not touched.
- How good a split or a speed is depends on how well the two clocks are tied. Telling
  whether two timers heard the same pass needs about a tenth of a second and is safe. A speed over a short
  stretch needs a few thousandths: at 90 km/h a drone covers 5 m in 0.2 s, so an error
  of 0.01 s is 5% of the speed. The Timers page shows how well each clock is known, and
  a timer with a part in the event's timing gets a **warning** when its clock is not
  measured yet or is known only to worse than 5 thousandths of a second.
  **Still to measure on real timers:** how tight the tie is on a wired network.

#### Not built, and known limits

- **Direction** (wanted 2026-11-28). A drone flying the right way is loudest on the front
  timer first and on the rear timer second. The order of the two peaks says which way it
  went. Two ways to get it, and Grid should take both: the timer works it out (an OFT
  timer with two receivers per seat reports a pass **and its direction**; being talked
  about for OFT), or Grid works it out from two timers at the gate. Either way it is
  **extra data for the marshal** (agreed 2026-11-28): it never drops a pass by itself, and
  the Marshal page marks it **wrong way** or **direction missed**. Open: how a timer says
  the direction, how far apart the two peaks must be before their order is trusted, and
  what Grid does when one of the two timers drops.
- **A split pass cannot be removed or moved** by the marshal. Splits are not marshalled
  (see above). A false pass at a split gate leaves that lap with a wrong split time. No
  ranking uses it.
- An alternate whose clock was not measured for a race has no trace on the Marshal page
  for that race, and is left out of the missed passes and the counts. Its laps can still
  be looked at and counted.
- **A primary that restarts mid-race** has no lap time across the restart, like any
  timer. Switch the race to the alternate to get every lap timed. The lap in the air at
  that moment can show a split from before the restart.
- **Nothing is switched when the primary is connected but deaf**, when it was away
  before the race started, or when it drops out with no alternate there. The marshal
  switches the race.
- **A race whose counted timer restarted** has no missed passes and no counts: its later
  crossings are on a clock nothing can be laid beside. Look at the other timer and switch
  to it.
- **Open practice:** a pass an alternate heard keeps a checked-in pilot on their seat, the
  same as a pass the primary heard.
- A heat made before 2026-11-29 names its timer, so it is timed by that timer alone. Make
  the heat again to put it on the event's timing.
- **A trap that runs across the start/finish** (last split gate of one lap to the first
  of the next) gives nothing. Use the start/finish as one end.
- A following timer's channels are set only on an OFT timer. Another kind says "set them
  to match" and is left alone.
- The distance is the straight line between the gates. A drone that does not fly straight
  went further, so the speed shown is a little low.

### 12.2 Saved OBS profiles (Wanted, not designed)

A named set of video settings the director can switch between, as a seat profile is for a
timer. To decide: whether a profile holds only where OBS is (address and password), or also
what records, the scenes and where the files go. The password is never shown again once
stored (§ security), so a profile can be switched to but not read back.

### 12.2.1 Marshal one seat at a time, and a recording for each seat

**Built 2026-11-19: one seat at a time.** The Marshal page showed every seat of the race,
one under the other. Now a **Seats** card under the races lists each seat (pilot, seat,
laps, crossings not counted) and the page shows the one that is picked. The pick stays
from race to race, so a marshal can follow one seat through a heat. **Add a lap** sits
right under the signal trace, above the lap list.

The race's video is unchanged: one recording, taken to show every pilot, so it is the same
whichever seat is picked.

**Wanted, not designed, not built: a recording for each seat.**

- The director picks an OBS scene for each seat, and each is recorded.
- Or every seat shares one recording, when one scene shows all the pilots. That is what
  there is today.
- On the Marshal page, picking a seat would then show that seat's recording.
- To decide: how several scenes are recorded at once in OBS, where the scene for a seat is
  set (with the OBS profile of §12.2, most likely), and what a race with some seats
  recorded and some not looks like.

### 12.3 The Run page's seat cards with many laps (Built 2026-11-19)

A seat's card used to list every lap, so in a long open practice it grew without end.

- **The card shows the last 9 laps**, newest last. Its height is then fixed. With 9 laps or
  fewer nothing is hidden, so a short race looks as it does now.
- **Nine is the most a card ever lists.** The best lap is not kept as an extra chip. The
  card already shows the best time, so the lap's number goes beside it: "7.250 (lap 6)".
  The best run of N says its laps the same way: "(laps 5 to 7)". (Changed 2026-11-19 after
  flying: the extra chip made the card ten or more.)
- **In open practice the laps are the current pilot's:** the last 9 of whoever holds the
  seat now (§11.9), not the last 9 on the seat.
- **"All laps", under the cards, shut until opened.** One table for every seat: seat,
  pilot, lap and time. On an open seat a lap is shown under whoever held the seat, and a
  lap flown with nobody on it is shown as nobody's. It can be narrowed by seat and by pilot,
  and put fastest first.
- **The Marshal page still shows every lap.** That is where laps are changed.

### 12.4 Editing a phase (Built 2026-11-19)

A phase or a heat that is already in the event can be edited. A `PhaseDefined` fact for a
phase that exists is the edit; there is no other fact for it.

- **Its name** (and its layout hint and false start limit) can change at any time.
- **Its shape** is what kind of phase it is, its pilots, its format and the phase it sits
  under. The shape can change **until a race that counts has been saved** in it or anywhere
  beneath it, in a heat that is ranked. After that the Director refuses the change: it
  would alter results already flown. A race that was discarded protects nothing.
- **Practice is free.** An unranked heat has no result to protect, so it can be reshaped
  however often it was flown. Pilots come and go between races.
- **A locked phase** takes no edit at all until it is unlocked (§5.8).
- **Marshal's rulings** on a flown race are a separate thing and stay allowed.

In the console, **Edit** offers the name, the format and "Under". For a heat it also
offers the **lineup**: the pilots in seat order and the Open seats switch (built
2026-11-30, #616). There is no "can be changed" switch on a heat: the rules above decide,
so a practice heat can always be changed. A lineup Grid fills in (a seat that waits on
another phase, a sign-up heat) is not offered. A race already started keeps the lineup it
started with. For a phase a generator
made (a bracket, mains, a round robin), and for everything inside one, it offers the name
alone: the generator gave it its shape. That last rule is the console's; the Director
would take any edit the rules above allow.

### 12.5 A heat is always in a phase, in the console (Agreed and built 2026-11-19)

In the model a heat is a small phase and nesting is free (§5.2), so a heat at the top of
an event is allowed, and the Director takes one. **The console no longer makes one.**

- There is no "+ Add heat" at the top of the Phases page. A heat is added with "+ Heat" on
  a phase, and its "Under" has no "top of the event".
- An event with nothing in it offers **Add a practice phase**: one press makes a phase
  called Practice (with the first saved format that ranks nobody, when there is one) and
  goes straight on to its first heat.
- A heat that stands alone in an event from before still loads, shows and races. Edit
  moves it into a phase; once it is in one, the top is no longer offered.

**Why:** a lone heat has no class, so it counts toward nothing (§5.3); it carries its own
format; and every page had to treat it as a special case.

### 12.6 The pass window is an event lap rule (Agreed 2026-11-19, built)

Some tracks fly close by the gate just before going through it. The timer sees two
crossings. OFT spec v0.6 gives the Timer a **pass window** (`pass_window_ms`, 0 to 10000,
0 is off): crossings that start within the window are one pass, and the strongest is
reported.

- **It is set on the event, and only there.** `LapRules.pass_window_micros`, beside the
  minimum lap. The Seats page does not show it. A track needs it or does not, and the
  track belongs to the event.
- **The timer applies it.** Grid writes the open event's value to every connected timer
  that says it has one (`capabilities.config.pass_window_ms`), and reads it back. It does
  so when the lap rules change, a heat goes on the timer, a race starts, another event is
  opened, and a timer connects.
- **Nothing else on the timer is touched.** The write sends back what was read, with the
  window changed. A settings write from the Seats page carries the timer's window over,
  because a write without it would switch it off.
- **A timer that cannot is said, not hidden.** With a window on the event, the Run page
  says a timer with none does not have it in force. A write that fails shows the reason.
- **It does not change laps already recorded.** Unlike the minimum lap, it works before
  Grid sees the crossings.
- **Later, not built:** Grid merging close crossings itself, so the window holds on every
  kind of timer and can be changed after the race.

### 12.7 How Grid leans on a timer (Built 2026-11-30, #619)

A small timer has little to spare while it streams. On a race night a timer showed
"Connected" and would not give its settings; on the bench the cause was the timer, and
Grid made it worse. So Grid asks a timer for as little as it can.

- **One stream, kept open.** Passes, signal, status and the clock all ride on it.
- **Nothing is read on a clock.** The timer's settings are read when it connects and when
  it says they moved (`config_rev`). Its list of receivers is read when it connects, once
  for a receiver the list did not name, and every five minutes, never while a race is on.
  A timer that gives no `config_rev` cannot say when its settings move: it is asked once a
  minute, and not during a race.
- **A read a person is waiting for is tried three times**, half a second and then a second
  and a half apart. Grid's own reads are tried once. After two reads in a row fail, the
  timer is taken to be struggling and nothing is tried twice until a read works.
- **Finding timers does not knock on them.** Grid asks the network for timers every five
  seconds. It used to open and close a bare connection to every timer it heard from, each
  time: twelve a minute to each timer, race or no race, and a bare connection is the kind
  a small timer handles worst. Now a timer Grid has a stream open to is never checked, and
  any other is checked when it is first heard from, when its addresses change, and every
  ten minutes.
- **Something else on the stream is said.** The timer counts its stream's clients. More
  than Grid itself is shown as a problem on the Timers and Run pages: "Something else is
  connected to Gate." Most often it is the timer's own page left open in a browser. Every
  link to that page says to close it again.
- **Busy is not off.** A timer whose stream is up and that does not answer a request is
  "connected but too busy to answer", not "check that it is switched on".
- **The log says what happened**: each connect, each drop and why, each failed read and
  why (no answer in 3 s, or refused), other clients coming and going, and every five
  minutes how many requests Grid made and how many failed.

Not built: one HTTP connection reused for every request (sockets were not what ran out).

## 13. The remote server (Agreed 2026-11-26; built on `server`, see §13.12)

This is the remote part of §11.1. The rules in §11.7 still hold, and this section builds on
them.

### 13.1 Three tiers

| Tier | What it holds | Who it talks to |
| --- | --- | --- |
| **Director** | One event at a time, on the laptop at the race. | Pushes to a server, and pulls from it. |
| **Server** | Many events over time, for one club or several (§13.2). | Directors push to it and pull from it. It does not talk to other servers. |
| **Hub** | Pilots' results from many servers. | Directors push and pull, as with a server. It can also fetch a pilot's results from a server, using the pilot's own sign-in there (a linked account). |

- **A hub is a role, not separate software.** The open-source version always has every
  feature (§11.7), so any server can be a hub. A hosted Grid service would simply be the
  hub most people trust.
- **A pilot can have accounts on many servers.**
- **A pilot sees all their results in one place only on a hub.** A plain server shows what
  was pushed to it and nothing from elsewhere.

### 13.2 Clubs

A server can hold more than one club, and a director usually belongs to one.

- **Every event on a server belongs to a club.** So does every link token, invite and
  pilot list.
- **Roles are at two levels.**
  - **Server:** owners. They look after the server itself, make clubs, and name a club's
    first director. An owner may do anything a director can, in every club.
  - **Club:** directors. A director runs their own club and has no say in another club,
    unless they are made a director there too.
- **Only a club's directors hand out roles in that club** (and server owners, who may do
  everything).
- **An account is for the whole server.** One pilot can fly with several clubs on it, with
  one account.
- **A person's role is set club by club.** The same account can be a director in one club
  and a pilot in another.
- **The first build has one club,** made when the server is set up. Events are stored
  under a club from the start, so adding more clubs later changes nothing already stored.

**More than one club (decided 2026-11-27).** Built: making a club, its id and friendly
address, archiving, telling people about owners, the primary club with the front page
that opens on it, and the list of clubs in Grid. Ryan's answers:

- **Who it is for.** First, an owner who hosts a few clubs they know. A big shared server
  where strangers ask for a club comes later and stays small at first. No open sign-up
  for clubs is built now.
- **Server owners make clubs.** Nobody else does.
- **Owners make and remove owners, on the page (Ryan, 2026-12-03).** Nobody else does,
  for now. Under **Server → Owners** an owner makes any account an owner, or removes one.
  - Nobody changes this for themselves. Another owner does it, so one is always left.
  - A removed owner loses it at once, with no new sign-in, and keeps their account and
    their clubs.
  - The command line does the same when no owner can sign in (`owner add`, `owner remove`),
    and it alone can remove the last owner.
- **Owners control everything, and people are told so.** The sign-in page and the club's
  page say plainly that the owners of this server can see and change everything on it.
- **A club has an id that never changes, and a friendly address that can.** The id is
  random and is what the site's own links use. The friendly address is a short word made
  from the club's name, for handing out. It changes when the club is renamed. An old
  friendly address keeps leading to the club until another club takes that word.
- **The front page is the person's primary club.** A signed-in person marks one of their
  clubs as primary; it starts as the first one they joined. A visitor who is not signed in
  sees the list of clubs, or the club itself when the server has only one.
- **A club can be archived.** It leaves the main list and becomes read-only: pushes are
  refused with a plain reason, and there are no new invites, sign-ups or check-ins. Its
  results still open by link. An owner can bring it back. There is no true delete yet.
  - **Its members are detached while it is archived (Ryan, 2026-12-03).** It is not one
    of their clubs, their role in it opens nothing, and the pilots and results they hold
    there are not listed as theirs. Nothing is taken out of what is stored: an owner
    still sees who is in the club, and everything is back when the club is brought back.
- **Grid keeps a list of clubs.** On Grid's Server page a director saves several clubs
  (an address, a link token and a name). Each event picks one of them, or none.
  - **An event does not need a club.** A director can run an event with none. To send
    it to a server they pick the club.
  - **A new event goes to none** until the director picks.
  - **Only the club of the open event is connected.** Grid does not keep every saved
    club talking all the time. While connected it keeps every event of that club up to
    date. To send an event of another club, the director opens it.
- **One person, several clubs.** One account for the whole server. Today each club still
  keeps its own pilot entries, and the account ties them together: a person's results
  page shows every club's events. This is to change: see **Pilots on a server** in §13.7.

### 13.3 What a server stores

**The whole event**, not a summary: every lap, ruling and change, with the pilots and
classes the event uses. The server can then show the same pages from the same data (§11.7),
and new records can be worked out later from old events.

Video is not stored. It comes later (§11.7).

### 13.4 Director and server

- **The Director pushes.** It sends an event to the server as it happens when there is
  internet, and catches up afterwards when there is not.
- **The Director always connects outward.** Nothing reaches in to the laptop, so it works
  behind Starlink, a hotspot or a home router.
- **The Director is the only writer of an event.** A change asked for on the server, such
  as a pilot signing up for a heat, is a request. The Director fetches it, decides, and the
  result goes back with the next push.
- **The Director hears of a request at once.** The server tells it the moment there is
  something new. It does not wait for a slow poll. This is one long-lived connection the
  Director opens, and the Director asks for anything it missed whenever it reconnects.
  (Built as a stream the server writes to, with the answers sent back as ordinary
  requests. It does the job a WebSocket was first named for, with fewer parts, and goes
  through the same proxies the pages already need. See §13.12.)

### 13.5 A secure connection

- **A Director only talks to a server over HTTPS.** Grid does not add its own encryption
  on top. Pilots reach the server with a phone browser, and a browser needs HTTPS anyway.
- **The server should make HTTPS easy and free:** a setup that gets its own certificate
  when the server has a domain name, and written steps for a tunnel when it is at home
  with no open ports.
- **A server with its own certificate** needs a choice the director makes on purpose. The
  Director offers two: add certificate authorities to trust, or allow a self-signed
  certificate. Both are off until switched on. "Allow self-signed" trusts the one
  certificate the director is shown and accepts, not any certificate.

### 13.6 Who may push

- **First:** a link token for one club, made by a server owner, who can take it back. A
  Director pushes into that club and no other.
- **Later:** a director has an account on the server with the director role in a club. They push with
  that account, or with a token they make in it. That token can be short-lived and for one
  event.

### 13.7 Accounts, roles and claiming results

- **Accounts belong to a server** (§11.7). In the first build an account on one server has
  nothing to do with an account on another. Account ids name their server from the start,
  so linking can be added without changing them.
- **The Director's pilot list stays the main record at a race.** A server account is a
  separate thing the pilot owns. The two are joined by the account id on the pilot, one
  more outside id (§4).
- **A Director can fetch pilots from a server**, and can push pilots to it.
- **A pilot with no account id is unclaimed** on the server. Their results are kept.
- **Results reach an account in two ways:**
  1. The director puts the pilot's account id on the pilot. The results attach with no
     further step.
  2. The pilot asks to claim an unclaimed entry. Someone allowed to approve claims says
     yes. This does not have to be the director: a server has roles, and a role says what
     a person may do.
- **Knowing an id is never enough to claim.** Anyone can type an id.
- **Pilots on a server (decided, Ryan 2026-11-27; being built, see §13.12).** At first a
  club learned of a pilot only when a Director sent an event that named them. Ryan: driven
  only by the Director's events is the wrong way round.
  - **A pilot is one person for the whole server:** their account. The account holds
    their **pilot profile**: callsign, colour, and the ids they have elsewhere (MultiGP,
    Velocidrone). They fill these in themselves. The ids are there so that results can
    later be pushed to MultiGP, and so a Director can use them for MultiGP sync and
    Velocidrone racing.
  - **A pilot makes their own account,** tied to no club.
    - **Open sign-up is the server owner's choice,** and starts off. With it on, anyone
      who can sign in with a provider gets an account. With it off, an account needs an
      invite.
    - **Invites always work.** An owner can always send one, and a director can for their
      own club.
  - **A pilot gets into a club by being given a role in it.** A director sets their club
    **public** or **private**.
    - **Public:** anyone with an account can join.
    - **Private:** a pilot asks to join and a director says yes, or uses an invite, or a
      director pulls them in.
    - A pilot can be in several clubs.
  - **The account wins where it exists.** Once a pilot holds results, the server shows
    them under the account's callsign and colour, whatever callsign the event was run
    with. When a Director next pulls from the server, its own pilot takes the account's
    callsign, colour and ids.
  - **A pilot with no account stays as now:** known to the club by the events they flew.
    They claim those results after they make an account (below).
  - **On race day a director pulls their club's pilots from the server** to bring Grid's
    list up to date.
  - A Director does not send its whole pilot list to a club. Only the pilots in an event
    go up, with that event.
- **Roles** (§13.2): server owner; and in a club, director (may push events, invite, and
  approve claims in that club), claims approver (may approve claims in that club) and
  pilot.

### 13.8 How a pilot signs in to a server

- **An account is not its sign-in.** The account is the server's own record. A sign-in is
  a key attached to it, and one account can hold several keys.
- **Sign in with a provider** is the main way: the pilot uses an account they already
  have somewhere else. **Discord and Google are the two to start with.** It is built as
  one general piece, so others are added by settings. Grid never sees or stores a
  password.
- **Each server owner sets a provider up once.** They register a free app with the
  provider and put its two values in the server's settings. A provider that is not set up
  is not offered.
- **Passkeys** are the way that needs no outside service: the phone's fingerprint, face or
  PIN. They come later. Until then, a server needs Discord or Google to have accounts.
- **A username and a password kept on the server** is the other way that needs no
  outside service (Ryan, 2026-11-27: "a good option to allow for... in case people want
  pure local"). It was first left out as the most work and the most risk.
  - **Off until an owner switches it on.** A server may run on it alone, on a provider
    alone, or on both.
  - The server keeps a hash of each password (Argon2id), never the password. Wrong
    guesses are slowed: five in a row for one username, then a minute's wait.
  - A username is a sign-in like any other. An account may have one beside Discord or
    Google, and keeps at least one way in.
  - **A forgotten password is set again with the re-connect link** an owner makes (below).
  - **A server may send email** (Ryan, 2026-11-27), when its owner gives it an email
    account to send from. It is used to confirm an address a person gave, and to send that
    person a link to set a forgotten password. Nothing else. An address is shown to nobody
    but its own account, and is never what joins two accounts.
- **Someone who can no longer sign in is helped by an owner of the server** (Ryan,
  2026-11-28). The owner does two things,
  from the club's members list:
  - **Takes a sign-in off the account**, even the last one. The account is signed out
    everywhere at once. This is for a stolen or closed provider account.
  - **Makes a re-connect link** and sends it to the person. They open it and sign in with
    a provider account they do have, and that sign-in is put on their old account. Roles,
    pilots and results are untouched.
  - The link works once and for seven days. An account has one at a time. It is as good
    as the account, so the owner must be sure who gets it.
  - A sign-in that another account already holds is refused, and the link is left to use.
  - **Only an owner**, not a club's director: an account is for the whole server, so a
    link into it reaches every club it is in.
  - An owner who is locked out themselves uses the server's command line:
    `gridfpv-server account list`, then `gridfpv-server account reconnect <id>`.
- **A provider can do the claiming.** When the director puts a pilot's Discord account on
  the pilot, the results attach when that pilot signs in with Discord. That is proof of
  who they are, which a typed id is not (§13.7).
- **Two sign-ins are never joined because their email matches.** A pilot who is signed in
  adds another sign-in to their own account, from their account page. It should be easy.
- **An account is made only with an invite.** Nobody can make one just by turning up.
  Signing in with no account and no invite says an invite is needed.
  - **A personal invite** is made by a director for one pilot of their club, and works
    once. Using it
    makes the account and claims that pilot's results in the same step (§13.7).
  - **A group invite** is one link for one club, to share where the club talks. It has an
    end date and a limit on uses, and can be switched off. It makes an account and claims
    nothing.
  - **Who may invite:** a club's directors, for their club. A server owner, for any.
  - **The first owner** is made the same way: a new server shows a one-time setup link.
- **Spectators need no account.** Reading is public (§13.9).
- **Providers that cost money are not used** while Grid spends nothing. Sign in with Apple
  needs a paid developer account.

### 13.9 Who can read

Events and results on a server are public. A director can keep an event unlisted. An
option to show a server only to signed-in people may come later.

### 13.10 Order of work

This is one iteration. All three steps are in it.

1. **A server and a push.** One self-hosted server with one club (§13.2). A Director is
   linked with a token,
   pushes whole events, and the server shows the same pages, read-only. No accounts.
2. **Accounts.** Pilots are invited and sign in with Discord or Google (§13.8). Results
   attach in the two ways of §13.7. No linking between servers.
3. **Sign-up through the server.** A pilot signs up for a heat on the server, and the
   Director hears of it at once (§13.4). The iteration is not done without this.

The bracket visualizer (#548) is **not** part of this work (Ryan, 2026-11-27: "lets just
keep that on backlog for now and put all our focus into getting server right").

**Later, not in this iteration:** linking accounts across servers, the hub, a server
fetching from another server, directors pushing with their own account, reading for
signed-in people only, video.

### 13.11 Not decided yet

- Whether a pilot's page at the race (§11.3) offers their personal invite when the
  Director is linked to a server.
- How two servers agree to link an account, and how a hub fetches from a server.
- Whether a club has its own page address on the server.
- Which long-term records come first: results per pilot, seasons (#129), records per
  track (#61).

**Seasons and track records are for the server only** (agreed by Ryan, 2026-12-03; neither
is built, and neither is built until what the server already does is complete and well
tested). The Director and the server do not need to match feature for feature: the
Director is for race day and the server is for the long-term record.

- **A season** is a name, a list of a club's events and a points rule, with standings per
  class. An event never knows it is in a season. Each event's final class standings turn
  into points from a table, and the season adds them up, with an optional "count your best
  N events". An event counts once it has been sent, so a round run with no internet joins
  when the laptop next connects. A club with no server has no seasons. This replaces the
  2026-06 call that seasons must work on the Director alone. The points maths lives in the
  shared engine, so a Director view could be added later.
- **A track is a layout, not a place.** A record only means something if the gates did not
  move. A track is a name in a list that outlives events (§4), and an event picks one; it
  is picked, not typed, so records can group. Lap length waits until something shows speed.
- **Track records** are best lap, best 3 laps in a row and fastest full race, per track
  and per class. They are worked out from saved races and never stored, so a marshal's fix
  corrects the record too.
- **Not decided:** the points table and whether a director can edit it; whether "best N of
  M" is in the first build; the tie-break; whether a track is set per event or per phase;
  whether a new record shows on the live results.

### 13.12 What is built (2026-11-27)

All three steps of §13.10 are built on the `server` branch: a server, a push and the
server's own page; accounts, and results that reach them (see **Claims** below); and
sign-up through the server (see **Sign-up** below).

- **The program** is `gridfpv-server` (crate `gridfpv-serverd`). It keeps the clubs and
  link tokens in one file and each event in its own file, the same kind a Director keeps.
  `docs/server-setup.md` says how to run it.
- **A Director sends** from **Setup → Server**: the address, the link token and a switch.
- **The server's page** is the console's own. It lists the events and shows one as a
  visitor at the race sees it.

**How a copy is kept right.** A Director sends the log as it is stored, entry for entry.
Each batch carries one short value that stands for everything before it (a hash, entry by
entry). The server takes a batch only when it continues the copy it holds. So:

- a batch sent twice is kept once;
- an event made again from nothing, or brought back from an old backup, is a **different
  event** to the server even though its id is the same. It is never written over. The
  Server page says so, and the director chooses to replace the server's copy.

**The clock.** Every time in a log is on the Director's clock. A push says what that clock
reads, and the server gives a page that time, so a countdown on a remote page is right
even when the two clocks differ.

**Claims: how results reach an account** (§13.7; Ryan agreed the three points on
2026-11-27).

- **A club's pilot** is a pilot a Director of the club sent: the id the Director gave them
  and their callsign. The server learns them from every event's header and from the
  Director's pilot list. It never forgets one.
- **One account holds a pilot, at most.** That account gets the results flown under the
  pilot's id, in that club. An account can hold several pilots, in several clubs.
- **Three ways to come to hold one:** a director gives it; a personal invite was made for
  that pilot; or the person asks and a director or claims approver of the club says yes.
  An approver cannot say yes to their own ask.
- **Only a member of the club holds or asks for its pilots.** Leaving the club lets go of
  them.
- **"My results"** is the first thing an account sees of them: the events its pilots flew,
  and their place in each class.
- **The server is where who holds a pilot is decided.** The Director asks the server to
  change it, and keeps a copy on the pilot (`server_account`) so the Pilots page can show
  it. The task that pushes events keeps that copy up with the server, so a claim made on
  the server's page shows on the Director within seconds.
- **On the Director's Pilots page**, with a server linked: **Account** picks one of the
  club's members for a pilot, by name. **Add from the server** brings in pilots the club
  has there, under the ids they have there, already tied to their accounts; and makes a
  pilot for a member who has none.
- **The Director's whole pilot list does not go up** (changed 2026-11-27; it did at
  first). A club learns of a pilot from an event sent to it, by callsign and colour, or
  when a director ties a pilot to an account. A pilot removed on the Director stays on
  the server.

**Running a club from the server's page** (§13.2, §13.6, §13.9). For a director of the
club, or an owner of the server.

- **Link tokens** are made and taken back on the club's page. A director makes the token
  their own Grid sends with (the "later" of §13.6, built). A token is shown once.
- **The club's name** is changed there.
- **A hidden event** is left out of the club's list for everyone who does not run the
  club. Anyone who has its link can still open it. This is "unlisted" (§13.9).
- **A removed event** is deleted from the server. A Director that still holds it is told
  it was **removed on the server** and sends none of it. Its director can **send it
  again** from Setup → Server.
- **A Director asks the server what it holds** every 15 seconds, so it notices an event
  that was removed, lost or swapped there even when it has nothing new to send.

**Sign-up: a pilot asks on the server, and the Director decides** (§13.4, §11.5).

- **Who can.** Someone signed in to the server, whose account holds a pilot the event
  names. On the event's page they get the same **Sign up** tab a pilot gets at the race.
  Anyone else only looks.
- **The server changes nothing.** It holds the ask and tells the Director, on the stream
  the Director opened. The Director decides it as that pilot's own ask, under every rule of
  the phase, exactly as if it were made at the race. It never acts as the director.
- **The pilot's request waits for the answer**, up to ten seconds. A yes shows on the page
  when the Director's next push arrives, about a second later. A no comes back in the
  Director's own words.
- **No Director connected:** the pilot is told so at once, and to sign up at the race.
- **Check-in to an open seat goes the same way** (§11.9), and needs the race code as
  well (§13.13).
- **Only the event that is open at the race takes sign-ups.** An ask for another event is
  refused. An ask for an event the Director does not have is left for the Director that
  does.
- **Nothing about an ask is kept on the server.** It lives only while the pilot waits.
- **Asks cannot pile up.** A pilot has one ask waiting at a time in an event, and a club
  has at most 64 waiting in all. One more is turned away at once, in words.
- **The server says which pilot is asking.** The Director trusts the server it is linked
  to for that, as it does for who holds a pilot (§13.7). It checks that it has that pilot.

**Choices made while building.** Ryan agreed to 1, 2, 8 and 9, changed 3 and 10, and said
4 and 7 are fine for now (2026-11-27), and agreed to 6 (2026-12-03). 5 and 11 are not
confirmed, and nor is the race code of §13.13.

1. **Every event is sent** once a server is linked. There is no switch for one event. An
   event can be hidden on the server afterwards (§13.9).
2. **Pilots, classes and timers go up as a visitor may see them:** a callsign and a
   colour, not a real name. The log itself goes up whole, as agreed (§13.3), and the
   server leaves out of every answer what the Director's Public door leaves out.
3. **An event's own details are all sent:** name, date, place, description and organizer.
   (Ryan, 2026-11-27. The first build held the last two back.)
4. **"Allow self-signed" was first done by pasting the certificate.** Ryan, 2026-11-27:
   "fine for now, not for release". **Now built:** the director presses **Look at the
   server's certificate**, Grid shows the fingerprint of the one certificate the server
   presents, and the director accepts it (§13.5). Looking trusts nothing and sends no
   token. Grid says when accepting would not help (the certificate is from an authority
   this computer does not know, or is for another address). Pasting still works, and is
   the way for a club's own authority.
5. **Plain HTTP is allowed to a server on the same computer** (`http://localhost`), and
   nowhere else. It is how a server is tried out.
6. **Removing an event on the Director does not remove it from the server** (confirmed by
   Ryan, 2026-12-03). The server is the club's long-term record and the Director is one
   laptop: a wiped laptop or a wrong click should not erase history, and a second laptop
   may hold the same event. Changes inside an event, such as a discarded race or a removed
   lap, do follow. A pilot removed on the Director stays on the server always, because
   accounts are tied to pilots.
   - **The Delete dialog has a switch, "Also remove from the server"** (built 2026-12-03).
     It is off each time the dialog opens. It shows only for an event that goes to a saved
     club, and not for one already removed there or one the server holds a different event
     for.
   - **On, the server's copy is removed first.** The event is then marked removed on the
     server, the same as when someone who runs the club removes it on the server's page: a
     second laptop that still holds it is told so and sends none of it until its director
     says to send it again.
   - **If the server cannot be reached, nothing is deleted** and the dialog says so. The
     director can turn the switch off and delete it on the Director alone.
   - A link token may do this because it can already replace a club's event. A server from
     before the switch clears its copy and leaves no mark.
7. **Link tokens were first made on the server's command line.** Now they are also made
   on the club's page, by a director or an owner.
8. **The Director hears over a stream, not a WebSocket** (§13.4). Agreed (Ryan,
   2026-11-27).
9. **There is no switch for sign-up through the server.** With a server linked, a pilot
   can sign up from it wherever the director opened sign-up on a phase. Agreed (Ryan,
   2026-11-27).
10. **Check-in to an open seat (§11.9) was first left off the server.** Ryan changed
    this on 2026-11-27: it must be a feature, with a way to know the pilot is at the
    race. It is built, with a race code as that way. See §13.13.
11. **A director may hide and remove their club's events, rename the club and make link
    tokens.** The design gave tokens and clubs to owners first (§13.2, §13.6). With one
    club on a server, a director who could not do these would have to ask the owner for
    every laptop. Agreed (Ryan, 2026-11-27).

13. **How more than one club was built (§13.2).** Choices made while building. Ryan
    agreed to the archiving ones on 2026-11-27, and said the visitor's front page is
    fine for now:
    - A club's id is `c` and twelve random letters and digits. The first club keeps the
      id `club`.
    - The friendly address is `#/club/<word>`. The word is the name's letters and digits in
      lower case. Two clubs of one name get `word` and `word-2`.
    - Archiving takes back every invite the club had out. They are made again when the
      club is brought back.
    - An archived club refuses every change under its address, for owners too. Bringing
      it back is the one change it takes.
    - Grid says **Not connected** and gives the server's reason. It tries again by itself.
    - The front page shows a signed-in person their primary club alone, with a link to
      every club (`#/clubs`). **A visitor still sees every club with its events**, and not
      a bare list of club names: one tap fewer to reach a race.
    - An owner in no club has no primary club until they mark one. They may mark any.
    - An archived club is never primary. The mark is kept, and holds again when the club
      is brought back.
    - A director of an archived club cannot open its members page, on the page or by
      the API: they are detached from it (§13.2). An owner can.
12. **Getting back in is for owners only.** Ryan asked for an admin who can remove a
    sign-in and send a link to re-connect. Built for server owners and not for a club's
    directors, for the reason in §13.8. Agreed (Ryan, 2026-11-27).
19. **Signing in with a username and a password (§13.8).** Built. Choices made while
    building, not confirmed:
    - Off on a new server. An owner switches it on the page, or with
      `gridfpv-server password on|off`. The command line is how a server with no provider
      gets its first owner.
    - A username is 3 to 32 of `a-z 0-9 . _ -`, kept in lower case. The account is named
      as the username was typed. A password is 10 to 200 characters, judged by length
      alone.
    - An account is made with a password the same ways as with a provider: an invite, a
      re-connect link, or open sign-up.
    - A re-connect link used with a password gives the account that username, and takes
      off the username it had. An account has one username.
    - Changing a password needs the one there is, and signs every other browser out.
    - A wrong password and a username nobody has get the same answer after the same work.
    - An owner whose only way in is a password cannot switch passwords off from the page.
      The command line can.
    - Switching it off keeps the passwords. They work again when it is back on.
    - Email came after: see the next item.
20. **Email (§13.8).** Built. Choices made while building, not confirmed:
    - The settings are in the environment (`GRIDFPV_SERVER_SMTP_HOST`, `_PORT`, `_USER`,
      `_PASSWORD`, `_FROM`, `_TLS`), beside the sign-in settings. A setting that makes no
      sense stops the server from starting. `gridfpv-server email test <address>` sends
      one mail to check them.
    - The connection is encrypted (STARTTLS on 587, or TLS on 465). Without TLS only to an
      email program on the same computer.
    - An address is optional and is the person's to give. It does nothing until the link
      sent to it is opened. That link works once, for a day.
    - **Forgot your password** takes a username or an address. A link goes only to a
      confirmed address of an account that signs in with a password. It is the re-connect
      link with an hour to use it, and no more than one each five minutes for an account.
    - The answer is the same whoever is asked about.
    - An address on two accounts sends each its own link.
    - Nothing else is mailed: no invites, no news of results.
    - Still not tried with a real email provider.
18. **A server behind a Cloudflare Tunnel was tried for real** (2026-11-27), on a test
    server: the standalone install, plain HTTP on the home network, the tunnel giving
    HTTPS. A Director sent an event through it, a lap showed on the public side in about
    a fifth of a second, and the stream the Director listens on was not held back. Still
    not tried for real: sign-in with a real Discord or Google app, and a Let's Encrypt
    certificate from Caddy.
17. **Pilots on a server (§13.7), third step: the account wins.** Built. A pilot an
    account holds is shown on the server under the account's callsign and colour: on an
    event's pages, in the club's list, and in the pilot's own results. A Director takes
    the account's callsign, colour, MultiGP id and Velocidrone id for a pilot it holds:
    when it pulls from the server, when the director ties a pilot to a member, and when
    pilots are brought in. Choices made while building. Ryan agreed on 2026-11-27 that
    claims stay club by club underneath:
    - **The event's own record is not rewritten.** The server changes how a held pilot
      is shown, not the header the Director sent. The header changes when the Director
      next sends it, with the pilot's new callsign.
    - **Only what the profile says wins.** A part the pilot left empty leaves the
      Director's own. Clearing a part on the server does not clear it on the Director.
    - **A director's change to a tied pilot's callsign, colour or ids is replaced** at
      the next pull, about every 15 seconds while connected. The pilot editor says so.
    - What a Director never sends stays the Director's: real name, team, country.
    - **A pilot that is let go keeps what it took.** It does not go back to the old
      callsign on the Director. On the server it is shown as the event had it again.
    - A claim is still kept club by club. The account is what makes the pilot one person:
      their profile shows wherever they hold a pilot. The MultiGP and Velocidrone ids go
      to a club's Director, and never to a visitor or a plain member.
    - Nothing is pushed to MultiGP yet, and Velocidrone racing does not use the id yet.
16. **Pilots on a server (§13.7), second step: public and private clubs.** Built: a
    director sets their club public or private; anyone with an account joins a public
    club; a private club is asked, and a director says yes or no; a director finds an
    account by name or callsign and adds it; a member leaves. Choices made while
    building. Ryan agreed on 2026-11-27 to the first, the second and the search limits:
    - **A club starts private.**
    - **Private is about joining only.** It does not hide the club or its events from
      visitors. They are as open as before.
    - Everyone who joins these ways joins as a pilot. An owner may run a club without
      being a member of it, as before.
    - An ask gives nothing while it waits. The person is told they asked, and can take
      it back. A no is not kept: they may ask again.
    - An invite used, or being added, answers an ask that was waiting.
    - A club that goes public keeps the asks it had. Each is answered by a yes, a no, or
      the person pressing **Join**.
    - Archiving a club drops the asks to join it. An archived club takes nobody.
    - A director looking for someone to add types at least two letters, and is shown
      twenty people at most: a name, and a callsign when there is one. The server's
      accounts are never listed whole.
    - Leaving a club lets go of the pilots held there, as being removed does. A club's
      only director cannot leave.
15. **Pilots on a server (§13.7), first step: the pilot profile and open sign-up.**
    Built. Choices made
    while building, not confirmed:
    - The profile is callsign, colour (`#RRGGBB`), MultiGP id and Velocidrone id. All of
      it may be left empty. A callsign or an id is 40 characters at most, and an id has no
      spaces. The account keeps its own name too: it is what is shown until a callsign is
      given.
    - A profile is saved whole. A part left empty is cleared.
    - Open sign-up is kept with the server's other settings and is off on a new server.
      An owner changes it on the server's Sign-in page, after being asked once, or with
      `gridfpv-server sign-up open|invite`.
    - Anyone may ask a server whether sign-up is open (`GET /api/server`), so the sign-in
      page can say the right thing.
    - Someone who signs up lands on their account page, where the profile is.
    - The page has two areas, so using it and running it are apart. The **pilot area** is
      what everyone sees: **Events** (events, clubs, my results) and **Account** (profile,
      clubs, sign-in). The **admin area** has **Club** for those who run one (members,
      invites, pilots, events, link tokens, settings) and **Server** for owners (clubs,
      sign-in, email). Someone who runs a club or the server has a Pilot / Admin switch
      at the top to go between the two, and the admin area has a bar of its own colour.
      It is one sign-in for both. Signing in opens the pilot area.
      Addresses use whole words: `#/club/<word>`, `#/event/<club>/<event>`. Every
      address of the admin area starts `#/admin`: `#/admin/club/<word>/<page>`,
      `#/admin/server/<page>`.
    - The email account a server sends from can be set by an owner on the server's Email
      page, as well as in the environment. What is set on the page wins, is used at once,
      and is kept with the server's other settings, in a file only its owner can read.
      The account's password is never sent back to a browser.
    - Discord and Google can be set up by an owner on the server's Sign-in page, as well
      as in the environment: the app's client id and its secret. What is set on the page
      wins, and is used from the next sign-in on. It is kept with the server's other
      settings. The secret is never sent back to a browser, and one left empty is kept.
      An owner cannot remove a service that is the only way they sign in. A sign-in
      service of the owner's own (OpenID Connect) is still set in the environment only.
    - With sign-up open, an invite that does not work still makes no account.
14. **How the list of clubs in Grid was built (§13.2).** Choices made while building, not
    confirmed:
    - The list and each event's club are kept in Grid's `server-link.json`, not in the
      event. An event's club is this computer's business and is not sent anywhere.
    - **The one link Grid had before is not carried over.** The file of an older build
      reads as no clubs. The director saves the club again and picks it for each event.
    - There is no default club for new events, and no switch to pause sending. Picking
      **Not sent** stops an event.
    - A saved club remembers the name the server gave the club, so the list reads well
      before Grid connects. The director's own name for it wins when they give one.
    - Two clubs on one server are two saved clubs, each with its own link token.
    - Removing a saved club leaves its events going nowhere. Nothing on the server is
      removed.
    - Moving an event from one club to another sends all of it to the new club. The old
      club keeps its copy.
    - The Pilots page's **Account** and **Add from the server** ask the club of the open
      event.
    - A club only says who holds the pilots it has heard of. A pilot it has never heard
      of keeps the account another club gave them in Grid.
    - A pilot's ask from a server is answered only for an event that still goes to that
      club.

### 13.13 A race day with no Wi-Fi for pilots (Wanted 2026-11-27; check-in built)

Ryan, 2026-11-27: "Ideally, I would not have to run a wlan for people, but we need to make
sure that we can do everything we want from local and then server is just an option."

**The picture.** The director's laptop reaches the server over a phone hotspot or
Starlink. Pilots use their own phone data and open the server's page. Nobody joins a
network the director runs.

**Two rules.**

- **Local comes first.** Everything a pilot can do works at the race with no server at
  all. Nothing is ever built for the server only.
- **The server is another way in.** What a pilot can do on their phone at the race, they
  can do from the server's page: watch, sign up, and check in to an open seat. The
  Director still decides every ask (§13.4).

**Check-in from the server needs proof the pilot is at the race.** Taking an open seat
gives a pilot the laps flown on it (§11.9). Someone at home must not be able to take one.
Sign-up does not need this proof: a pilot may sign up for a heat before they arrive.

**The proof is a race code (built 2026-11-27).** This is how it was built. Ryan asked for
"a way to validate they are at the race" and has not yet seen this answer to it.

- **One code for the event.** The Director makes it the first time the director looks at
  it, on the event's **Pilot codes** page. It is six letters and numbers, like a pilot's
  own code. The card is closed until the director opens it.
- **Shown at the race.** As letters to type, or as a QR code. The QR code holds a link to
  the event's page on the server with the code in it, so a pilot who scans it types
  nothing.
- **Typed once.** The pilot's browser keeps the code for that event and sends it with
  each ask for a seat.
- **The Director checks it, not the server.** The server passes on what was typed. It
  never learns the code and keeps nothing. The code is not in the event's log either, so
  it never goes up with a push.
- **A new code ends the old one.** The director makes one at any time. A pilot who has a
  seat keeps it.
- **Five wrong codes in a row** and that pilot waits a minute. Other pilots are not held
  up.
- **Giving a seat up needs no code.**
- **A pilot who cannot scan or type** is put on a seat by the director, on the Run page.
  That was already so (§11.9), and needs no code.
- **Not a phone's location.** A browser's location is easy to fake and many pilots refuse
  to share it.

**What a code cannot stop.** A pilot at the race can send the code to a friend at home.
The friend still needs an account that holds a pilot in the event. The director can drop
anyone from a seat on the Run page, and make a new code.

**How much data the Director uses (measured 2026-12-02).** It is small. A hotspot is fine.

- A real club night's whole log (one event, about 17,800 entries, most of it race signal
  and laps) is about 4.9 MB sent as it is, and about 0.8 MB packed.
- A connected Director with nothing happening uses about 5 KB a minute, or 0.3 MB an hour.
- **Bodies are packed.** The Director packs what it sends with gzip when the server says
  it takes that (`packed` in the server's hello). An older server does not say so and is
  sent everything as it is. The server counts a packed body against its size limit
  unpacked.
- **The Server page shows the figure** beside the connection: what Grid has sent and read
  since it connected. A phone's data plan counts a little more, because the secure
  connection and the network add their own. A new connection counts from nothing.
- People watching the server's page use the server's connection, not the hotspot.
- To measure a night again: `GRIDFPV_NIGHT=<a Director's data folder> cargo test -p
  gridfpv-app --test link measure_a_real_night -- --ignored --nocapture`.

**"My practice" on the server's page (checked 2026-12-02).** It is the same page as at
the race. A browser test flies a practice night through a real server: the pilot's laps
show as she flies them, stay hers when she drops the seat, a second spell is listed apart
from the first, and all of it is still there once the race is saved. Someone not signed in
sees none of it.

**Checked 2026-12-03**, in a pass over what is already built (Ryan: finish and test the
primary features before anything new).

- **Fixed:** an ask from the server (sign-up, taking or dropping a seat) is now refused by
  the Director when the pilot is no longer in the event. The server goes by the event as it
  was last sent, and the Director used to check only that Grid had the pilot at all.
- **What a marshal changes after a race was sent reaches the server**: a lap removed,
  restored, put in or moved, a restart marked, a race discarded. After each, every public
  page of the server's copy is the same as the Director's own. The server's page shows it
  to a visitor without a reload.
- **A pilot's new name or colour** reaches the server's pages with nothing new in the log.
  A pilot removed from Grid keeps their laps on both sides and stays in the club's list.
- **A practice seat at the kiosk**: taken, dropped and handed over with the pilot's pass,
  and refused without one. A pilot's own phone on the Public door does the same.

**Known and left as it is.**

- **A pilot two clubs both know shows one account in Grid:** the one in the club of the
  open event. If different accounts hold the pilot in the two clubs, the pilot's callsign
  and colour follow whichever club is connected. Rare, and left as it is (Ryan,
  2026-12-03).
- **There is no check-in for a heat, and none is wanted for now (Ryan, 2026-12-03).** A
  pilot signs up for a spot in a heat (§11.5) and takes an open practice seat (§11.9).
  That is what was meant by checking in.

**Not done yet.**

- None of this has been used on a real race day.

The server's page is about a second behind the race. That is fine for sign-up and
check-in. Lap callouts stay on the director's computer.

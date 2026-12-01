# Details

An event is one race day. Its Details page shows what the open event is, the lap rules its
races run under, and the classes racing in it. It is the first page on the Event side.

## Opening and adding events

The open event's name is at the top right of every page. Click it, or switch to **Setup**
and open the **Events** page, to change events. There you can open another event, add a
new one, or delete one. Deleting an event
removes all of its races for good, so Grid asks you to type its name first.

## Details

**Edit** changes the event's name, date, location, organizer and description. These are
labels for people. They change nothing about how races are timed.

## Lap rules

Lap rules are set once for the whole event. They apply to every race in it, including
races already flown. Each one saves when you leave its field.

- **Minimum lap time**: a pass that comes sooner than this after the pilot's last one is
  not counted as a lap. The pass is kept. The [Marshal](#/help/marshal) page lists it
  under "Crossings that do not count", and **Count it** counts it if the lap was real.
  Leave it empty for no minimum.
- **Ignore crossings before**: passes in the first seconds after the start are not counted.
  This is for a take-off right under the gate. Passes before the start never count.
- **Pass window**: for a track that flies close by the gate just before going through it.
  The timer can see that as two passes. With a pass window, passes this close together
  are one pass, and the strongest one counts. Try 0.5 seconds. It can be 10 seconds at
  most. Leave it empty for off.

The timer does the pass window, so the timer needs to have one. Grid sets it on the timer
for you. If the timer has no pass window, the [Run](#/help/run) page says so.

A good minimum lap time is a little shorter than the fastest lap anyone could fly on the
track.

The timer has a setting of its own called the **lap cooldown**. It is on the
[Seats](#/help/seats) page. Keep the cooldown shorter than the minimum lap time. If the
cooldown is longer, the timer hides passes before Grid ever sees them.

## Timing

The **Timing** card says which timer does what at this event. The event keeps its own
timing. A new event starts with a copy of the saved profile picked on the Timers page.

- The box at the top picks what times the event: **one timer**, or a **saved profile**.
  Picking a saved profile makes a copy for this event.
- With more than one timer, each timer has a **part** box: primary, alternate, or a split
  gate. Under them are the split gates and speed traps.
- Changes are saved right away and stay in this event. The saved profile is not changed.
- **Save to Setup** keeps this event's timing as a saved profile, as a new one or over
  one you have.

A change counts from the **next race started**. If a timer breaks down in the middle of
an event, change the primary here once. Every heat still to fly uses the new one. Races
already flown keep the timers they were flown on.

## Pilots

The pilots who are at this event. Only they can be put in a class or a heat.

- **Edit pilots** ticks who is here, from everyone on the Pilots page.
- A pilot on this list gets a sign-in code, with or without a class.
- A pilot in a class is on the list already. Take them out of the class to take them off.
- **From the server** shows when this event is sent to a club on a server. It brings in
  the club's pilots and members that Grid does not have yet, and puts them on this list.

## Classes

A class is a name plus the pilots racing in it at this event.

- **Add class** picks a class from the class list and its pilots from this event's pilots.
- Each class is one line: its name and how many pilots. **Click it to open it.** Inside is
  its roster. Press a pilot to add them, or the × beside one to take them out, then press
  **Save roster**. Nothing changes until you save.
- **Standings come from** lists the phases that decide the class's standings. You do not
  pick them: every ranked phase made for the class is there by itself, the latest first.
  - The **first** phase decides. A later one is only used for pilots the first one did
    not place. So with qualifying and then mains, the mains decide, and qualifying orders
    the pilots who never made a main.
  - Press **↑** or **↓** to change the order.
  - Clear **Counts** on a phase to leave it out: a fun race, a warm-up. Tick it to count
    it again.
  - A phase is "for a class" when you picked that class in **Add phase**, or it takes its
    pilots from a phase of that class. Practice never counts. A phase where you picked no
    class and named the pilots by hand is for no class.

You do not need a class to race. A heat can name its pilots directly. Add a class when you
want standings from first to last.

Once a phase counts, the open class also shows its standings under that list.

## Pilot sign-in

A pilot can sign in on their own phone, so Grid knows who they are. Each pilot in the event
has a short **code** for it.

The codes are on the event's **Pilot codes** page, next to Details in the menu. Press
**Show codes** there. The codes stay hidden until you do, so a screen left open shows none.

### The race code

Under the pilots' codes is one **Race code** for the whole event. It is only used when
Grid is linked to a [server](#/help/server). A pilot who takes an open seat from the
server's page types it once, to show they are at the race.

Press **Show** to see it, and **Show the QR code** to let pilots scan it. Press **New
code** if it got out.

### Printing the codes

Press **Print** on the Pilot codes page to make a sheet to cut up and hand out. Each pilot
gets a card with their callsign, their QR code, and the code as letters. Pick **4 to a
page** for big cards or **6 to a page** to save paper.

Your browser's print box opens. Pick a printer, or pick "Save as PDF" to keep a file.

Turn **Public** on, on the Network page, before you print: the QR codes hold Grid's
address. If you gave Grid a **public address** there, the QR codes use it.

A printed code is like a password on paper. If a pilot loses theirs, give them a **New
code**. The old card then stops working.

To sign a pilot in:

- Press **QR code** beside their name and let them scan it with the phone's camera. Or
- Read them their code. On the phone they open Grid's address, press **Pilot** in the top
  corner, and type it. Capitals and spaces do not matter.

Phones must be able to reach Grid first. Turn that on, on the
[Network](#/help/network) page.

What to know:

- A code works for **this event only**. The same pilot has another code at another event.
- **One phone at a time.** If a pilot signs in on a second phone, the first one is signed
  out.
- **Signed in** shows beside a pilot whose phone is signed in.
- **New code** gives a pilot another code. The old one stops working and their phone is
  signed out. Use it if a code got out.
- **Sign out** signs a pilot's phone out. Their code still works.
- A pilot taken out of the event is signed out, and their code stops working.
- After ten wrong codes in a minute, a phone has to wait a minute.

Signing in does not let a pilot change anything in the race. It only tells Grid who they
are.

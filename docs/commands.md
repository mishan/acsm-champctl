# Commands

Every command, what it does and what it refuses to do. `--help` on any of them
is authoritative for flags. Configuration shared between them is in
[configuration.md](configuration.md).

## gridmom

Checks a championship and says what's wrong in plain sentences. Reading a
championship needs no credentials — the export is public.

```
gridmom check <championship-id>     check a championship on the league's ACSM
gridmom check --file <export.json>  check an export already on disk
gridmom list                        list championships on the league's ACSM
gridmom laps <championship-id>      propose a round's race laps from its practice

  --profile <id|path>   league profile (default: $GRIDMOM_PROFILE, else batl)
  --pits <path>         track pit table JSON
                        (default: $GRIDMOM_PITS, else data/track-pits.json)
  --format <fmt>        text | json | discord   (default: text)
  --min <severity>      ERROR | WARN | INFO     (default: INFO, discord: WARN)
  --suppress <codes>    comma-separated finding codes or prefixes to hide
  --base-url <url>      override the profile's ACSM base URL
  --no-cache            bypass the on-disk response cache
  --now <iso>           pretend it is this time (for the schedule checks)
  --round <n>           laps: which round (default: the next one)
  --minutes <n>         laps: minutes per race (default: the round's while it is
                        timed, else the profile's lapCount.raceMinutes)
```

```
$ gridmom check <id>

gridmom — Example League August 2026

ERROR Suzuka's entry list has duplicate pit boxes at 3, 16 and 27. There are
      gaps at 10, 19 and 22 to move them into. Saving this event will drop 3
      drivers from the list.
      Events[0].EntryList  entry.duplicate-pit-box
ERROR Nobody set the race length for suzuka (round 1).
      Events[0].RaceSetup.Sessions.Race  format.race-length-missing

4 errors, 6 warnings, 2 notes. Fix the errors before pushing.
```

`--format discord` writes the same findings as one message a person can read:

```
**gridmom:** Nobody set the race length for suzuka (round 1). Also Imola
(round 2) is a 40-lap single race but the pit window never opens, so
there's no mandatory stop.
```

| | |
|---|---|
| **ERROR** | Will produce a broken or unfair race. Blocks a push. |
| **WARN** | Probably wrong. A push needs an acknowledgement. |
| **INFO** | Differs from the league baseline. Never blocking. |

Exit codes are the contract for cron: `0` clean, `1` warnings, `2` errors, `3`
gridmom itself failed. A nightly job can decide whether to post without parsing
anything.

`gridmom laps` works out a round's race laps from that week's practice, the
way [`lap-count.md`](lap-count.md) describes, and changes nothing:

```
$ gridmom laps <id>

Round 1, rt_lime_rock_park/chicane
22 laps for 20-minute races (now 13).
Fastest clean practice lap: 54.694 s by Driver 1 in jtc_honda_civic_eg_gra.
From 13 practice sessions between the last race night and Wed 4 Nov 19:00: 270 clean laps by 11 drivers.
```

It also lists what gridmom finds in the championship with that count set,
for this round and the whole championship, and counts other rounds' findings.
The exit code is `check`'s, from those findings only; it is also `1` when there
is nothing to propose. `--suppress` applies as for `check`.

`--suppress` takes exact codes, dotted prefixes or a check id, so `--suppress
format` hides every format finding and `--suppress champ.repeated-track` hides
one. For a league that genuinely runs the same track twice.

## gridmom archive

ACSM is the only place a league's history exists. This keeps a copy of every
championship export, deduplicated by content, in a SQLite database.

```sh
gridmom archive run       # fetch every championship, store what changed
gridmom archive status    # what's in the archive already
gridmom archive run --db /srv/gridmom/archive.db --since 2026-08-01
```

Read-only by construction: it holds a reader with no credentials and no write
methods, which is what makes it the one job safe to point at a production
manager on a schedule.

Exit codes: `0` nothing changed, `1` something was archived, `2` at least one
championship failed, `3` the run itself failed. A failure outranks a success, so
a night that archived thirty and lost one still exits 2 — and one bad
championship never aborts the rest.

A snapshot is written only when the export actually changed, so the snapshot
list is a change history. `lastCheckedAt` separately records that the run
happened, which keeps "nothing changed" distinguishable from "the job has been
broken for a month".

The database is `data/archive/archive.db` by default and holds driver names and
Steam GUIDs, so it's gitignored and GridMom creates it `0600` inside a `0700`
directory. A directory that already exists is left as you set it.

Run it nightly, from cron or a timer. The sooner it starts, the less history can
be lost.

## gridmom finalize

Set a race's format after the vote, preview exactly what changes, push.

```
gridmom finalize <championship-id> <round> [options]

  --laps <n> | --minutes <n>      race length
  --reversed <n>                  reversed grid positions (0 = single race)
  --pit / --no-pit                mandatory pit stop
  --extra-lap / --no-extra-lap
  --quali <date> <time>           move quali, league-local
  --push                          actually write. Without it this only previews.
  --yes                           skip the confirmation prompt
  --accept-warnings               push despite warnings. Never overrides errors.
  --json                          machine-readable plan
```

```
$ gridmom finalize 1111... 1 --laps 18 --pit

Round 1 of 1111...
  Race length: 20 laps → 18 laps
  Mandatory pit stop: no → yes

  Fields that will be posted:
    Race.Laps: 20 → 18
    RacePitWindowStart: 0 → 1

Preview only. Re-run with --push to apply.
```

Round is 1-based, as a league counts them. Only the fields you name change —
`--laps 18` means "make it 18 laps", not "and reset everything I didn't
mention".

Exit codes: `0` previewed or pushed, `1` nothing to do, `2` gridmom blocked it
or the entry list changed underneath, `3` GridMom failed.

**Credentials come from `GRIDMOM_USERNAME` and `GRIDMOM_PASSWORD`, and are
needed even for a preview.** The preview reads the event *edit form*, which ACSM
only serves to a logged-in session, and that form is what makes the preview
honest about the fields it would post. For a credential-free look, use gridmom.

Three things worth knowing:

- **The entry list is fingerprinted at preview time and re-checked immediately
  before the POST.** ACSM's event form replaces the whole entry list, so a
  sign-up approved while your preview is open would be silently deleted by the
  save. On a mismatch the write is refused and nothing is sent.
- **It's two requests.** The event submit form doesn't carry `Scheduled`, so
  moving quali is a second POST. The event save goes first: if it fails, the
  schedule is untouched.
- **gridmom runs against the championship as it *would* be**, so the preview
  shows the problems this change is about to introduce rather than yesterday's.
  Moving a race onto a Saturday says so before it's sent.

## gridmom championship

A golden template plus overlays, out comes a championship ready to import.

```
gridmom championship build --spec <spec.json> --template <export.json> [options]
gridmom championship clone <championship-id> [options]

  --name <name>          override the championship name; a clone reuses last
                         championship's name without it
  --start <yyyy-mm-dd>   first race night; without it, the next occurrence
                         of the league's race weekday
  --tracks <a,b,c>       override the track list
  --out <path>           write the championship JSON here
  --import               send it to ACSM. Without this, nothing is written.
  --yes                  skip the confirmation prompt
  --json                 machine-readable summary
```

```
$ gridmom championship build --spec september.json --template previous.json

September 2026 — 3 rounds

  1. spa                  quali 2026-09-02 20:00
  2. suzuka               quali 2026-09-09 20:00
  3. monza                quali 2026-09-16 20:00  (moved)

  Capped at 24 by suzuka.

  Set rather than inherited:
    RaceSetup.Cars from the class car list
    league baseline applied to every round's RaceSetup
    RaceSetup.MaxClients 24 from suzuka's pit boxes
    Created and Updated stamped from now, not inherited
    every UUID regenerated, so importing creates rather than overwrites

  gridmom:
    [WARN] RSS Formula Hybrid pays points down to 15th but up to 24 cars can
           start, so the last 9 finishers can't score.

Nothing written. Use --out to save it, or --import to send it.
```

**This command creates championships, so the default is inert**: it prints, and
writes nothing without `--out` or `--import`. gridmom runs on the generated
championship and an ERROR stops the import. Credentials for `--import` come from
`GRIDMOM_USERNAME` / `GRIDMOM_PASSWORD`.

`clone` is the usual path — the previous championship as the template, with its spec read back
out of it. It does not carry the previous championship's dates.

The grid cap names the track that set it: "capped at 24 by Brands Hatch Indy"
tells you what to drop. An unknown pit count is never treated as unlimited.
Entry list length is a separate number and is not sized down to the cap — 30
slots against an 18-car race is deliberate.

### The championship spec

```json
{
  "name": "September 2026",
  "cars": ["rss_formula_hybrid_2021"],
  "rounds": [
    { "track": "spa" },
    { "track": "suzuka" },
    { "track": "monza", "date": "2026-09-16" }
  ],
  "startDate": "2026-09-02",
  "entryListSlots": 30,
  "format": {
    "length": { "kind": "laps", "laps": 18 },
    "reversedGridPositions": 5,
    "mandatoryPit": true,
    "extraLap": false
  }
}
```

Only `name`, `cars` and `rounds` are required. `format` applies to every round
unless a round overrides it; without `startDate`, rounds fall on the league's
race weekday starting from the next one. `className`, `description` and
`signUpsEnabled` are also accepted.

## gridmom liveries

Drivers submit custom liveries; this uploads them and assigns each one to the
driver who sent it.

```
gridmom liveries <championship-id> --zip <pack.zip> [options]
gridmom liveries <championship-id> --carset <out.zip> [options]
gridmom liveries <championship-id> --claims [--release <discord-user-id>]
gridmom liveries <championship-id> --drain [--push] [--watch]
gridmom liveries --drain --push --watch      whatever is queued, for any championship

  --zip <path>          the livery pack
  --carset <path>       write the archive drivers install, from what has been
                        applied. Reads the local store; touches no server.
  --drain               apply everything drivers sent through the bot
  --watch               keep draining on a timer (needs --push)
  --interval <s>        seconds between drains under --watch (default: 120)
  --claims              list which Discord account is claimed as which driver
  --release <id>        drop that Discord account's claim, freeing the name
  --store <path>        where applied liveries and claims are kept
                        (default: data/liveries/liveries.db)
  --no-store            apply without recording
  --restart <round>     restart that round's looping practice server afterwards
  --profile <id|path>   league profile (default: $GRIDMOM_PROFILE, else batl)
  --base-url <url>      override the profile's ACSM base URL
  --push                actually write. Without it this only previews.
  --yes                 skip the confirmation prompt
  --json                machine-readable plan
```

The pack is a zip of zips, one folder per car model:

```
rss_formula_hybrid_2021/Avery.zip
rss_formula_hybrid_2021/jordaN.zip
ford_transit/Stream.zip
```

The car folder is what ACSM's upload endpoint needs. Each inner zip is one
driver's skin folder — a `.dds` livery, its preview, a `ui_skin.json`. **The
inner zip's name is matched against the entrant's name exactly**, and becomes
the skin folder on the server, so a re-upload lands on the same folder rather
than accumulating one per week. Only its `preview.jpg`, `livery.png` and
`ui_skin.json` go to the server, since that is all ACSM shows; drivers get the
textures from the carset. A skin with none of the three is refused.

So is one Assetto Corsa would draw wrong with no error anywhere: a
DXT-compressed `.dds` cut short, a `.dds` that isn't a DDS at all, or two files
whose names differ only in case, which are one file on Windows. A texture short
of mipmaps or not a power of two goes through, with a note that it will shimmer,
and so does one with a DX10 header, with a note that it needs Custom Shaders
Patch and shows plain white without it.

That is also why re-running with the same pack uploads everything again. There
is no way to ask ACSM what is already sitting in a skin folder, so a driver who
fixed a wrong sponsor and sent the zip back is indistinguishable from one who
changed nothing — and guessing "nothing changed" leaves the old livery on the
car. The *championship* is only written when a skin assignment actually
differs, because that POST replaces the whole championship.

**Single-class championships only.** The championship form carries no
`EntryList.EntrantID`, so ACSM rebuilds every pit box by position and restarts
the numbering for each class: two classes means two drivers holding `CAR_0`, and
one of them is dropped from the entry list when the next session starts. The
preview refuses a multi-class championship before uploading anything, and the
write refuses it again on what the form renders. See
[`acsm-champ-form.md`](acsm-champ-form.md) §4.4.

Exactly means case and spacing, not encoding: names in any script are fine, and
`Häkkinen` matches whether the zip carries the precomposed `ä` or the decomposed
one a Mac writes. A near-miss on case or a stray space is named in the refusal
rather than guessed at — auto-correcting there puts one driver in another's
livery.

```
$ gridmom liveries 1111... --zip september.zip --restart 1

September 2026 — liveries

  Avery              avery_old → Avery   3 files, rss_formula_hybrid_2021
  jordaN             (no skin) → jordaN   3 files, rss_formula_hybrid_2021

  2 of 2 change the entry list, so the championship is saved once.

  Then: restart round 1's looping practice server.

Preview only. Re-run with --push to apply.
```

**The assignment is made on the championship, never on an event.** ACSM builds
each round's entry list from the class entrants and lets the round's own list
override the skin on top, so the class list is the one write that reaches every
round at once. If a round *would* override the change, the preview says so
rather than reporting a success that only happened in the database — see
[`acsm-champ-form.md`](acsm-champ-form.md) §4.1.

`--restart` uses `/championship/{id}/event/{eventID}/practice`, which rebuilds
the entry list from the stored championship with looping on. That is the restart
that picks up a changed livery; `/process/restart` replays the config the
session started with and would not.

**The pack is untrusted, and is treated that way.** The whole thing is refused —
not the offending skin — if any of it is not a livery: a path that climbs out
with `..`, a file that isn't a `.dds`/`.png`/`.jpg`/`.json`/`.ini`/`.txt`, a
leftover `.psd`, subfolders, an oversized file, a zip that unpacks far larger
than it looks, a zip whose directory disagrees with what it holds, or a driver
zip with no `.dds` in it at all. The size limits are read off the zip's
directory *before* anything is decompressed, so a pack that claims gigabytes is
refused rather than allocated. What a Mac or Windows adds on its own —
`__MACOSX`, `.DS_Store`, `Thumbs.db` — is dropped rather than refused; the
driver never saw those and could not have removed them. A driver whose name
isn't in the entry list, or whose livery is filed under a car they don't drive,
refuses the run too. Half a livery drop is worse to unpick than none, and the
cost of the other answer is re-zipping a file.

The size caps are 90 MB a file, 256 MB a skin and 1 GB a pack, which are there
to stop one submission filling the game server's disk rather than to enforce
tidiness — real submissions carry working files nobody trimmed. `DEFAULT_LIMITS`
in [`src/liveries/pack.ts`](../src/liveries/pack.ts) is the place to raise them;
they were doubled once already for exactly that reason. The per-file cap is the
exception: it stays under the 100 MB request limit of a Cloudflare proxy in
front of the manager. Uploads get a timeout
scaled to their size rather than the session's usual 30 seconds, which is sized
for a page of HTML and would abort a large livery.

**Everything pushed is kept, so the grid can install it.** A livery on the
server is half the job — everyone else needs the files too, or they see the
default skin where a car should be. `--push` records what it applied, and
`--carset` hands it back as one archive drivers drop on Content Manager:

```
content/cars/rss_formula_hybrid_2021/skins/Avery/livery.dds
content/cars/ks_mazda_mx5_cup/skins/jordaN/livery.dds
```

Top-level `content/`, so CM drops the tree onto the Assetto Corsa root and
anyone whose install misbehaves can extract it by hand instead. The skin folder
is the same string ACSM created and `EntryList.Skin` points at; if it weren't,
every driver would install cleanly and still see the default livery.

The carset is identified by a digest over its contents rather than over the
archive, because zip bytes carry timestamps and would make a rebuild look like
a new carset to everyone holding the old one. It ships a `carset.txt` listing a
hash per file — Content Manager is not guaranteed to overwrite a skin that is
already installed, and that failure looks like nothing at all.

Recording is the only copy GridMom has: a livery uploaded through ACSM's own
web UI is invisible to it and won't be in the carset. It is also the only full
copy anywhere, since the server gets three files of each skin, so back up
`data/liveries/`.

A championship's carset also takes in every other season's liveries for the
cars it races, and the **library**: skins collected before GridMom, added with
`gridmom liveries --import <zip-or-folder> --stock <originals> --push`. The
import reads any tree with `<car>/skins/<folder>/` in it, such as a player's
`content/cars`. `--stock` points at the cars' original downloads, so the skins
that came with a car are left out (every driver has them) and a car with no
original isn't guessed at. Where two sources share a folder, this season's
upload wins, then the newest season, then the library. `/livery carset` also
hands out `<link>/season`, only this championship's uploads, for drivers who
already have the rest.
`gridmom liveries <championship-id> --coverage` lists the custom skins the
server has for the championship's cars that its carset still lacks.

**Drivers send their own with `/livery`.** `gridmom bot serve` registers
`/racer claim`, which tells it who a driver is, and three `/livery`
subcommands — `upload`, `upload-url` and `carset` — in one guild, and answers
them. It asks Discord for **no intents**: an attachment option puts the file in
the interaction payload, along with the roles and channel the clamp needs, where
taking a zip off an ordinary message would have needed `MessageContent` and let
the token read every message it can see. Replies are ephemeral, because a
refusal usually names something embarrassing in somebody's zip. Every
interaction is deferred first — Discord allows three seconds and a 20 MB
download does not fit in them.

`src/bot/livery.ts` checks the channel and role clamp, resolves who the driver
is, plans the upload against the entry list, and only then fetches the file and
queues it — so a refusal arrives while they are still looking at Discord rather
than at drain time in a channel nobody reads, and a driver in the wrong channel
never costs the bot the download. `--drain` applies the lot in **one**
championship save. One save rather than one
per driver is the point — the championship save is a full-form replace, so
three separate applies are three overlapping read-modify-writes, and
`RosterChangedError` doesn't catch it because a concurrent skin write doesn't
change any names.

The bot half holds no ACSM credentials, ever, and `test/bot.test.ts` checks that
through the whole module graph rather than one import deep — in both directions,
since a wall tested from one side is a fence. Only one drain runs at a time,
whatever started it: a lease in the shared database, because the watcher and an
operator running `--drain` by hand are two processes and two full-form replaces
overlapping lose one of them silently. A drain never
restarts practice: a driver uploading at 8pm must not be able to disconnect
everyone racing over a cosmetic change, so the reply says the livery appears at
the *next* practice start. Unlike `--zip`, one driver leaving the entry list
refuses only their own submission rather than the whole batch.

**`--watch` is what makes uploads self-serve**, and it runs here rather than in
the bot, because the timer needs the credentials the bot must never have. An
idle pass reads only local SQLite — a watcher over an empty queue never logs in
and never appears in ACSM's logs. Transient failures back off; bad credentials
stop it, since retrying a login every two minutes for ever is worse for the
server than stopping. Ctrl-C finishes the pass in flight rather than
interrupting between the skin upload and the championship save.

Each pass writes a heartbeat, which is what keeps `discord.livery.autoApply`
honest: that flag is a claim about *this* process, so if nobody is running the
watcher the bot notices the stale heartbeat and goes back to telling drivers an
admin has to apply it — rather than promising "shortly" for ever while nothing
applies anything.

**Getting the carset back out** is a link too, and for a stronger version of
the same reason: it is every driver's livery at once, so if one zip was too big
for Discord the pack certainly is. `gridmom upload` serves it from `/c/<slug>`
and `/livery carset` gives drivers the address. That link is shared and
permanent — everyone on the grid needs the same file and it gets pinned — and
unguessable, since a league may not want its carset indexed. It is cached on
disk keyed on the content digest and served with that digest as an `ETag`, so
the whole grid re-checking before a race night costs one 304 each.

**Drivers whose zip is too big for Discord** get a one-time link instead.
`gridmom upload` hosts it — its own process, holding no ACSM credentials and no
Discord token, writing to the same queue. That is the same argument as the bot
applied a third time, and by now it is a rule: every process that faces
something untrusted has nothing worth stealing. The token is 256 random bits
stored as a digest, scoped at mint time to one driver and one car, good for
thirty minutes and one POST. `GET` never spends it, because Discord's unfurler
fetches the link within a second of it being sent and a token that burned on
`GET` would be dead before the driver clicked. `discord.livery.uploadBaseUrl`
must be https: the token travels in the URL, and GridMom refuses to mint rather
than downgrade.

**Who is who** is GridMom's problem, because ACSM has nowhere to put it — no
Discord field on an account or an entrant, and the sign-up answers that could
hold a handle are hidden from anything below `GroupAdmin` and overwritable by
anyone who knows a driver's public Steam id. So `--claims` lists the mapping
from Discord account to entrant name and `--release` frees one. Drivers claim
themselves; first claim wins and every claim is announced, which is the whole
verification story — an impersonation attempt gets named in the admin channel
rather than passing silently. A claim belongs to one championship, so a driver
in two series claims in each. Releasing *and* re-claiming are operator-only,
because a driver who could release their own claim could be talked into it —
and because moving to a new name used to free the old one on the way out. Full design, including the
Discord upload flow this is built for, in
[`discord-livery-upload.md`](discord-livery-upload.md).

Credentials come from `GRIDMOM_USERNAME` / `GRIDMOM_PASSWORD` and are needed
only for `--push`; a preview reads the export, which is public. `--carset` needs
none at all.

Exit codes: `0` previewed cleanly, pushed, drained, or wrote a carset; `1`
nothing there — an empty queue, no recorded liveries, no claims; `2` the pack or
the entry list wouldn't allow it; `3` a usage mistake, or GridMom itself
failed.

## gridmom upload

The process that faces strangers, and the reason it exists is that it has
nothing worth stealing. No ACSM credentials, no Discord token, and no option to
give it either — it validates uploads and writes them to the queue, and
`gridmom liveries --drain` is the only thing that talks to the game server.
`test/upload.test.ts` checks that through the module graph the same way the
bot's guard does.

Two things are served. `/u/<token>` is a driver's one-time upload link, for
whoever's zip Discord refused to carry; `/c/<slug>` is the carset everyone
downloads.

```
gridmom upload [options]

  --port <n>       port to listen on (default: 8477)
  --host <addr>    address to bind (default: 127.0.0.1)
  --store <path>   queue database, shared with gridmom liveries
                   (default: $GRIDMOM_STORE, else data/liveries/liveries.db)
  --cache-dir <p>  where built carsets are kept (default: under the temp dir)
  --auto-apply     say uploads will be applied on a timer rather than by an
                   admin. Changes what drivers are told, nothing else.
```

Bind it to localhost and put a TLS terminator in front. The token travels in the
URL, so `discord.livery.uploadBaseUrl` has to be https and `gridmom bot`
refuses to mint a link that isn't.

**All three processes have to open the same database** — that is what the
credential split *is*. `$GRIDMOM_STORE` is the way to say so once, in an
environment file, rather than depending on three working directories agreeing:
if they disagree there are two databases, a queue nothing drains, and drivers
told "queued for an admin" for ever with nothing reporting it.

Uploads are held to one skin's worth of bytes, counted as they arrive and
before the token is looked at — so a request from a stranger cannot make this
process hold a gigabyte, and a driver whose file is too big keeps their link.
The same cooldown and queue budget apply here as on the Discord path, because
both routes end up in the same `acceptLivery`.

## gridmom serve

The weekly flow with a face on it: open an event, set what the racers voted
for, read the diff, push. *Finalizing* is still the verb — it is what the job
is called and what `gridmom finalize` does — but the screen is built around
the event, which is what Server Manager calls the thing being changed, so
checking GridMom's work against the manager means looking for the same word in
both. Same engine as `gridmom finalize`, so the preview and the write agree
with the CLI by construction rather than by resemblance.

It also creates a championship, the same way `gridmom championship clone`
does: pick the one to clone, name it, say when it starts, list the tracks in
order, and read the review before anything is created. Cloning rather than
uploading a template because a browser has no file on the server's disk, and
because a league's cars, class, format and entry-list slots are the same as
last time — what changes is the name, the date and the tracks. The track list
is dragged into order, with up and down arrows beside it for a keyboard.

**Rounds can be reordered after the fact too.** ACSM has no endpoint that moves
an event, and the only write that could rewrite the running order is an import
that overwrites the championship — refused outright once anything has been
raced. So GridMom moves what a round *is* between the slots instead:

| | |
|---|---|
| **travels with the round** | the track, the layout, the race format |
| **stays with the race night** | the date, the quali time, the round's name, the entry list |

"Monza moves to week 1" means week 1 keeps being week 1, so the calendar and
the round numbers cannot end up disagreeing. A lap count voted for Monza is
about Monza, so it goes with it.

That makes a reorder several event saves with no transaction behind them. It
refuses to move a round that has already been raced — results belong to the
track they were set at — and if a save fails part way it names every round that
moved and every round that didn't, because "the reorder failed" sends someone
to the wrong end of a season.

```sh
gridmom serve                 # http://127.0.0.1:3000
gridmom serve --port 8080 --host 0.0.0.0
```

```
  --port <n>            port to listen on (default: 3000, or $PORT)
  --host <addr>         address to bind (default: 127.0.0.1)
  --profile <id|path>   league profile (default: $GRIDMOM_PROFILE, else batl)
  --pits <path>         track pit table
                        (default: $GRIDMOM_PITS, else data/track-pits.json)
  --base-url <url>      override the profile's ACSM base URL
  --client <dir>        built client to serve (default: dist/client)
  --no-cache            bypass the on-disk response cache
  --trust-proxy         read X-Forwarded-For for the client address
  --insecure-cookies    development only; see below
```

**The server holds no ACSM credentials.** It never reads `GRIDMOM_USERNAME` or
`GRIDMOM_PASSWORD`. Each person signs in through the UI with their own, the
resulting cookie jar stays server-side for an hour, and the browser gets an
opaque handle. Nothing is written to disk, so a restart signs everyone out —
which is the right trade against an admin password that survives a redeploy.
Permissions are whatever ACSM says they are: if the person can't edit
championships there, the push fails there.

**Serve it over HTTPS.** It forwards admin credentials between hosts, so the
session cookie carries `Secure` and a browser will refuse to keep it over plain
`http://`. `--insecure-cookies` turns that off for local development and logs a
warning saying what it costs. Behind a reverse proxy, pass `--trust-proxy` —
`request.ip` is what the failed-login throttle counts against, and without it
every login in the world shares one bucket.

The screen is mobile-first, because the thing it is for is applying a Discord
poll result from a phone the evening before a race. It shows the same three
things the CLI prints — what changes, the exact fields that will be posted, and
gridmom against the event *as it would be* — and it refuses in the same places:
an error blocks the push outright, warnings need an acknowledgement, and an
entry list that moved while the preview was open refuses the write and asks you
to look again.

```sh
npm run serve      # the API and, if built, the client
npm run dev        # Vite on :5173, proxying /api to a gridmom serve on :3000
```

## gridmom bot

What GridMom says in Discord: the nightly gridmom report, the week's round
announcement, the championship standings and the trophy room. `serve` stays
connected and answers the slash commands — `/livery`, `/incident` for incident
reports and their votes, `/season` for choosing next season's cars and tracks —
and, where the profile asks for them, moves voice at qualifying, posts the
standings once a round has been raced, keeps the Racers role to who's
signed up, and keeps the championship info message up to date.

Getting it running end to end — application, invite, profile, and the drain that
applies what drivers send — is
[`discord-bot-setup.md`](discord-bot-setup.md).

```
gridmom bot report                       check every championship, post what's wrong
gridmom bot announce <champ-id> [round]  post the next round's details
gridmom bot standings <champ-id>         post the championship standings
gridmom bot trophies                     post the podium of each championship
                                          that finished this week, once
gridmom bot trophy <champ-id>            post one championship's podium now
gridmom bot serve                        answer the slash commands, until stopped

  --profile <id|path>   league profile (default: $GRIDMOM_PROFILE, else batl)
  --channel <id>        override the channel this command posts to
  --min <severity>      ERROR | WARN | INFO     (default: WARN)   [report]
  --suppress <codes>    comma-separated finding codes or prefixes  [report]
  --all                 include championships already fully raced   [report]
  --source <where>      endpoint | export | auto  (default: auto) [standings]
                        endpoint is Server Manager's own standings: standings.json,
                        else the championship page's standings tab
  --dry-run             print what would be posted; talk to nobody
  --out <dir>           with --dry-run, save the podium images here  [trophy, trophies]
  --days <n>            how recently a championship must have finished
                        (default: 7)                                  [trophies]
  --pits <path>         track pit table
                        (default: $GRIDMOM_PITS, else data/track-pits.json)
  --base-url <url>      override the profile's ACSM base URL
  --no-cache            bypass the on-disk response cache
  --now <iso>           pretend it is this time           [report, announce]
  -h, --help            this
```

**The trophy room.** `trophies` posts each finished championship's top three
once, as an image of ACSM's own podium cards — the car in its skin, the place,
the driver — read off the championship's public page, with one image per class
on a multi-class championship. It runs nightly and only counts championships
that finished in the past week, so the first night doesn't post every season
the league has run; what it has posted is recorded beside the livery queue.
`trophy <champ-id>` posts one regardless.

`report` posts to `discord.adminChannelId`; `announce` and `standings` post to
`discord.announceChannelId`; `trophy` and `trophies` post to
`discord.trophyChannelId`. **Neither falls back to the other**, and that is a
safety rule rather than tidiness: gridmom quotes the entry list, so a report
that fell back to the announce channel would tell the whole league which three
drivers are about to be dropped from the grid.

```
$ gridmom bot report --dry-run

checked    BATL September 2026 (1111…) — 2 errors, 0 warnings
finished   BATL July 2026 (2222…) — every round has been raced
FAILED     Deleted (3333…) — 404 Not Found from /championship/3333…/export

**gridmom — BATL September 2026**
Suzuka's entry list has duplicate pit boxes at 3 and 16. There are gaps at 0
and 1 to move them into. Saving this event will drop 2 drivers from the list.
Also Nobody set the race length for suzuka (round 1).

**gridmom — Deleted**
I couldn't read this one: 404 Not Found from /championship/3333…/export

1 checked, 1 already run, 1 failed, 2 messages
```

**The bot holds no ACSM credentials, and there is no flag that would give it
any.** It reads through Public Access, the same way gridmom and the archive do,
and everything it can do to a league is say something in a channel. Its polls —
incident votes and the season vote — are counted in GridMom's own database,
never written to ACSM; a format proposal, when it arrives, will post a *link*
into `gridmom serve`, which a person opens under their own login — the bot
proposes, a human applies.
`src/bot/` importing anything from the write path is a failing test, not a code
review note.

Exit codes match gridmom's, so a timer can decide whether to page anyone: `0`
nothing worth reporting, `1` warnings only, `2` at least one error or a
championship that couldn't be read, `3` the run itself failed. A championship
that fails never aborts the rest of the walk, and a failure outranks a clean
night — twelve clean championships and one that timed out exits `2`.

Three things worth knowing:

- **A championship whose every round has been raced is skipped.** Its findings
  can't be acted on — the duplicate pit boxes already dropped whoever they
  dropped — so posting them says nothing but "here I am again", nightly, for as
  long as the league keeps its history. That is how a report gets muted, and a
  muted report is worse than none, because everyone still believes it is
  watching. `--all` includes them.
- **Nothing is posted about a clean championship.** A silent channel means a
  clean server; whether the job ran is what the exit code is for.
- **A long report is split rather than dropped.** Discord refuses a message over
  2000 characters outright, so without splitting the championship with the most
  wrong with it is the one whose report goes missing.

Run it nightly, from cron or a timer, and point it at an admin channel: findings
quote the entry list, so they name drivers.

**Setup** is [`discord-bot-setup.md`](discord-bot-setup.md) — one copy
of the steps, since the report, `announce`, `standings` and the slash commands
need the same application and the same token. The short version: create an application,
invite it with **Send Messages**, and put its token in `GRIDMOM_DISCORD_TOKEN`.
A report needs no intents and no `guildId`; it reads nothing from Discord.

### announce

```
$ gridmom bot announce 1111… --dry-run

**BATL September 2026 — round 3: suzuka**
Quali 20:00 on Wednesday 2 September.
Format: 1x40.
Sign up: https://ac.batlracing.com/championship/1111…
-# All times PDT.
```

Without a round it takes the next one still ahead — the first in running order
with no results and a quali time that hasn't gone by — so a weekly cron entry
needs no argument. The date matters for a round that was never raced at all: a
server that crashed or a round rained off has no results, and on results alone
it would be announced again every week for the rest of the season.

An explicit round that has been raced, whose quali has gone by, or that doesn't
exist is refused with exit `2` — it is nearly always a typo for the one beside
it, and "this week at Suzuka" about a race that happened is worse than an error.
A season with nothing left to announce exits `0`: that is the ordinary end
state, and a weekly job should not start failing after the last race. `--now`
pretends it is another time, to see what a future week would say.

**It announces quali start, which is not what the export stores.** `Scheduled`
is *practice* start, so repeating it would tell everyone to turn up an hour
early, weekly, in public. The time comes out of the same
`Scheduled = qualiStart − practice` maths `gridmom finalize` writes with.

Rounds are counted in running order, not by date. The event array *is* the
running order — a reorder moves what a round is between the slots while the
dates stay put — so re-sorting would make GridMom and Server Manager disagree
about which round is round 2.

The format is named with the league's own shorthand when a profile preset
matches, since "1x40" is what the racers voted for and "40 minutes with a
mandatory stop" is the same thing in words nobody used.

It is one-shot and keeps no record of having run. Cron decides when a round is
announced; GridMom does not decide it has already done it.


### standings

```
$ gridmom bot standings 1111… --dry-run

**BATL September 2026 — RSS Formula Hybrid**
 1. ada                  43
 1. bo                   43
 3. cy                   30
```

**Two sources, and the difference matters.** `standings.json` is ACSM's own
arithmetic, so it can never disagree with the page drivers look at — but it is
premium-only, absent from the public build entirely, and on current Premium
builds it wants a login, which the bot never has. When it won't answer, GridMom
reads the same numbers off the championship page's standings tab, which Public
Access serves. The export carries results inline on every build, so GridMom
can also do the sums itself. `--source` picks: `endpoint` means ACSM's own
standings from either place, and `auto` prefers them to the export.

Under `auto` GridMom computes the export standings *as well*, purely to compare
them, and reports any disagreement to stderr — never to the channel — and in the
exit code, which is `1`. That is what stops the fallback rotting: at a premium
league the endpoint always answers, so without this the computation would sit
unexercised until the day it was needed. A disagreement is a real finding
either way round — either GridMom's sums are wrong, or ACSM changed how it
scores.

**The export fallback refuses more than it computes, on purpose.** Five things
about ACSM's scoring have never been measured against a real manager, and each
would change every number in the table:

| | |
|---|---|
| more than one class | which position a class scores — the one in the class or the one on the road — is written down nowhere, and matching a class's entrants to results is unmeasured in its own right |
| `IgnoreXWorstEvents` | something is dropped; which rounds, and whether per driver or per championship, is written down nowhere |
| `CollisionWithDriver`, `CollisionWithEnv`, `CutTrack` | on the points table, and the incidents are in the export, but whether ACSM applies them automatically is unknown |
| `PolePosition`, `BestLap` | points for pole and the fastest lap; which session each is taken from, and what a disqualification does to them, is written down nowhere |
| the second race of a reversed-grid round | `SecondRaceMultiplier` says there is one, and `-1` — the whole grid — counts; nothing knows what session key its results arrive under |

It also declines two things the export itself leaves open: a round that
finished with no race results GridMom can find, and a driver in a points place
with no race time, who may never have started. Drivers are matched across
rounds by Steam GUID, so one who renames mid-season stays one row.

So it declines and names the reason rather than posting a table that is quietly
wrong. **BATL's own 2x20 is the last case**, which means at BATL the endpoint
is the only source today and the cross-check reports "not comparable" rather
than agreeing. `npm run recon:standings -- <base-url> <champ-id>` is what closes
these: it reads standings.json without credentials and prints its *shape* —
key paths and value types, no driver names — so the answer is safe to paste.

A message that says "Worked out from the championship export, not read from
Server Manager" is GridMom's own arithmetic, and worth knowing before anyone
argues about a point.

Exit codes: `0` posted, or nobody has scored yet; `1` posted, but the two
sources disagreed or ACSM answered in a shape GridMom can't read; `2` nothing
it can honestly post — the export refused, the endpoint was gone under
`--source endpoint`, or the championship couldn't be read.

## gridmom spectator

Records every race from a car parked on the game server: a journal per
session, an `.acreplay` the game plays, and incident analysis with a suggested
call for the stewards, from fixed rules and with no model to pay for.

```
gridmom spectator record --server <host:port> --ac-root <dir> --car <model> --guid <steam64> --out <dir> [options]
gridmom spectator replay <journal> [--out <file>] [--cars <dir>] [--interval <ms>]
gridmom spectator incidents <journal>
gridmom spectator incident <journal> <n> --ac-root <dir> [--svg <file>] [--prompt] [--rules <file>] [--profile <id|path>]
gridmom spectator mcp --journals <dir> --ac-root <dir> [--rules <file>] [--profile <id|path>]
```

It needs three things set up first: a spectator car slot of its own, copies of
the league's car and track files (nobody can fetch these for you; ACSM doesn't
serve them), and a source of collisions: the server's UDP plugin feed, or
ACSM's public live timing where nobody can set up a plugin. The guide is
[`spectator.md`](spectator.md).

## gridmom mcp

Serves GridMom's reading of the league — championships, entry lists,
standings, recorded sessions and incidents — to an MCP client, read-only. See
[`mcp.md`](mcp.md).

## gridmom profile

Checks a league profile before anything runs with it, reading nothing but the
file: one problem for each part of the profile that's wrong, all at once, each
naming the setting and what it needs.

```
$ gridmom profile check /etc/gridmom/profile.json
League profile /etc/gridmom/profile.json is invalid in 3 ways:
  - missing `name`
  - `schedule.weekday` must be 1..7 (Monday..Sunday)
  - `discrod` isn't a setting GridMom knows; did you mean `discord`?
```

It exits 0 for a profile that's good to use, 1 for one with problems, and 3
for a file it can't read at all or a usage mistake. Every other command checks
its profile the same way when it starts, and refuses one with problems.

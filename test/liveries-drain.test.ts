/**
 * The drain, end to end through `main`.
 *
 * Everything here goes through the argv the operator types and asserts on the
 * exit code and on what the queue looks like afterwards, because the drain's
 * whole job is to decide what happens to somebody's artwork and prose in a log
 * is not that decision.
 *
 * Nothing here passes `--push` past the point where a login is needed: the
 * branches that settle rows without writing to ACSM all run before
 * `login()`, which is what makes them testable and is also worth knowing.
 */
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"

import { zipSync } from "fflate"
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest"

import type { Championship } from "../src/acsm/types.js"
import { main } from "../src/cli/liveries.js"

// The operator's answer at the prompt, so a test can act while it is open.
const { confirmMock } = vi.hoisted(() => ({ confirmMock: vi.fn(async () => true) }))
vi.mock("../src/cli/args.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../src/cli/args.js")>()),
  confirm: confirmMock,
}))
import { SqliteSubmissionQueue } from "../src/liveries/queue.js"
import { SqliteLiveryStore } from "../src/liveries/store.js"
import { acsmStub, type AcsmStub } from "./support/acsm-stub.js"
import { championship, championshipClass, driver, entryList, raceEvent } from "./support/build.js"
import { dds } from "./support/dds.js"

const CHAMP = "aaaaaaaa-bbbb-cccc-dddd-eeeeeeeeeeee"
const OTHER = "11111111-2222-3333-4444-555555555555"
const CAR = "rss_formula_hybrid_2021"
const NOW = new Date("2026-09-02T20:00:00.000Z")

const bytes = (s: string) => new TextEncoder().encode(s)
const skinZip = () => zipSync({ "livery.dds": dds(), "preview.jpg": bytes("jpg") })

const oneClass = (names: string[]): Championship =>
  championship({
    ID: CHAMP,
    Name: "September 2026",
    Classes: [
      championshipClass({ Entrants: entryList(names.map((n) => driver(n, { Skin: "" }))) }),
    ],
    Events: [raceEvent({ EntryList: {} })],
  })

const twoClasses = (names: string[]): Championship =>
  championship({
    ID: CHAMP,
    Name: "September 2026",
    Classes: [
      championshipClass({
        ID: "c1",
        Entrants: entryList(names.map((n) => driver(n, { Skin: "" }))),
      }),
      championshipClass({ ID: "c2", Entrants: entryList([driver("Someone Else")]) }),
    ],
    Events: [raceEvent({ EntryList: {} })],
  })

let open: { dir: string; stub?: AcsmStub }[] = []

// Runs the command whole, which reads a league profile.
beforeEach(() => vi.stubEnv("GRIDMOM_PROFILE", "example"))

afterEach(async () => {
  vi.unstubAllEnvs()
  vi.restoreAllMocks()
  for (const o of open) {
    await o.stub?.close()
    await rm(o.dir, { recursive: true, force: true })
  }
  open = []
})

/** A temp store seeded with one queued submission per name. */
async function seeded(names: string[], champ: Championship, onExport?: (db: string) => void) {
  const dir = await mkdtemp(join(tmpdir(), "gridmom-drain-"))
  const db = join(dir, "liveries.db")
  const queue = await SqliteSubmissionQueue.open(db)
  let i = 0
  for (const name of names) {
    await queue.submit({
      discordUserId: `${100000000000000000 + i++}`,
      championshipId: CHAMP,
      driverName: name,
      carModel: CAR,
      skinFolder: name,
      body: skinZip(),
      at: NOW,
    })
  }
  queue.close()

  const stub = await acsmStub(CHAMP, champ, {
    onRequest: (path) => {
      if (path.endsWith("/export")) onExport?.(db)
    },
  })
  open.push({ dir, stub })
  return { db, stub, dir }
}

const queueState = async (db: string) => {
  const queue = await SqliteSubmissionQueue.open(db)
  const rows = await queue.queued(CHAMP)
  const bytesLeft = await queue.queuedBytes()
  queue.close()
  return { queued: rows.length, bytesLeft, names: rows.map((r) => r.driverName).sort() }
}

/** Runs the watcher with no championship until `done`, then stops it as a container would. */
async function watchUntil(args: string[], done: () => Promise<boolean>): Promise<number> {
  const watching = main(["--drain", "--push", "--watch", ...args])
  let stopped = false
  void watching.finally(() => {
    stopped = true
  })
  while (!stopped && !(await done())) await new Promise((r) => setTimeout(r, 20))
  process.emit("SIGTERM")
  return watching
}

describe("gridmom liveries --drain", () => {
  it("refuses only the driver who left the entry list, and keeps the rest", async () => {
    const { db, stub } = await seeded(["Ann", "Bob"], oneClass(["Ann"]))

    // No --push: this is the preview, so nothing is settled either way.
    const code = await main([CHAMP, "--drain", "--base-url", stub.baseUrl, "--store", db])

    expect(code).toBe(0)
    expect(await queueState(db)).toMatchObject({ queued: 2 })
  })

  it("leaves every queued row alone when the refusal is the championship's fault", async () => {
    // The bug this pins: `planLiveries` throws for a second class too, and
    // planning one submission at a time turned that into a refusal of each
    // driver in turn. Under --push those refusals were settled and their bytes
    // dropped, so three people lost their artwork over a class an operator can
    // remove in a minute. Nothing here may be settled, and the exit code has to
    // say "refused", not "nothing there".
    const { db, stub } = await seeded(["Ann", "Bob", "Cal"], twoClasses(["Ann", "Bob", "Cal"]))
    const before = await queueState(db)

    const code = await main([
      CHAMP,
      "--drain",
      "--push",
      "--yes",
      "--base-url",
      stub.baseUrl,
      "--store",
      db,
    ])

    expect(code).toBe(2)
    expect(await queueState(db)).toEqual(before)
    expect(before.queued).toBe(3)
  })

  it("settles a per-driver refusal under --push, and says so with a 2", async () => {
    // The other half of the same fork: a refusal that really is about this
    // driver does settle, because re-running the drain would only refuse it
    // again. Exit 2 rather than 1 — the queue was not empty, it was refused.
    const { db, stub } = await seeded(["Nobody"], oneClass(["Ann"]))

    const code = await main([
      CHAMP,
      "--drain",
      "--push",
      "--yes",
      "--base-url",
      stub.baseUrl,
      "--store",
      db,
    ])

    expect(code).toBe(2)
    expect(await queueState(db)).toMatchObject({ queued: 0, bytesLeft: 0 })
  })

  it("watches whatever is queued, past a championship that fails, given none", async () => {
    const { db, stub } = await seeded(["Nobody"], oneClass(["Ann"]))
    // Last season's, which the stub doesn't serve: its export fails every pass.
    const queue = await SqliteSubmissionQueue.open(db)
    await queue.submit({
      discordUserId: "200000000000000000",
      championshipId: OTHER,
      driverName: "Ann",
      carModel: CAR,
      skinFolder: "Ann",
      body: skinZip(),
      at: NOW,
    })
    queue.close()

    const code = await watchUntil(
      ["--base-url", stub.baseUrl, "--store", db],
      async () => (await queueState(db)).queued === 0,
    )

    expect(code).toBe(0)
    expect(await queueState(db)).toMatchObject({ queued: 0 })
    const after = await SqliteSubmissionQueue.open(db)
    expect(await after.lastDrainRun(CHAMP)).toBeDefined()
    expect(await after.lastDrainRun(OTHER), "failing, so nothing promised").toBeUndefined()
    after.close()
  })

  it("watches an empty queue, given none, without touching the server", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gridmom-drain-"))
    const db = join(dir, "liveries.db")
    const stub = await acsmStub(CHAMP, oneClass(["Ann"]))
    open.push({ dir, stub })
    const ran = async () => {
      const queue = await SqliteSubmissionQueue.open(db)
      const at = await queue.lastDrainRun(CHAMP)
      queue.close()
      return at !== undefined
    }

    expect(await watchUntil(["--base-url", stub.baseUrl, "--store", db], ran)).toBe(0)
    expect(await ran()).toBe(true)
    expect(stub.requests).toEqual([])
  })

  it("returns 1 and touches nothing when the queue is empty", async () => {
    const dir = await mkdtemp(join(tmpdir(), "gridmom-drain-"))
    const db = join(dir, "liveries.db")
    const queue = await SqliteSubmissionQueue.open(db)
    queue.close()
    const stub = await acsmStub(CHAMP, oneClass(["Ann"]))
    open.push({ dir, stub })

    const code = await main([CHAMP, "--drain", "--base-url", stub.baseUrl, "--store", db])

    expect(code).toBe(1)
    // Checked before the network on purpose, so an idle watcher never shows up
    // in ACSM's logs at all.
    expect(stub.requests).toEqual([])
  })
  it("does nothing at all for a championship whose last save went wrong", async () => {
    // A drain after a drift would plan against the damaged championship, save
    // over it again, and back up the damage over the good copy. Refused before
    // the network, and without a heartbeat, so the bot stops promising drivers
    // their uploads apply by themselves.
    const { db, stub } = await seeded(["Ann"], oneClass(["Ann"]))
    const q = await SqliteSubmissionQueue.open(db)
    await q.haltDrain(CHAMP, "Classes moved.", "/backups/first.json", NOW)
    // A later halt doesn't replace the first, whose backup is the good one.
    await q.haltDrain(CHAMP, "Again.", "/backups/second.json", NOW)
    q.close()

    vi.stubEnv("GRIDMOM_USERNAME", "operator")
    vi.stubEnv("GRIDMOM_PASSWORD", "secret")
    const code = await main([
      CHAMP,
      "--drain",
      "--push",
      "--yes",
      "--base-url",
      stub.baseUrl,
      "--store",
      db,
    ])

    expect(code).toBe(4)
    expect(stub.requests).toEqual([])
    expect(await queueState(db)).toMatchObject({ queued: 1 })
    const after = await SqliteSubmissionQueue.open(db)
    expect(await after.lastDrainRun(CHAMP)).toBeUndefined()
    expect((await after.drainHalt(CHAMP))?.backup).toBe("/backups/first.json")
    after.close()
  })

  it("stops for good when a save changes more than the liveries", async () => {
    // The whole drain over the socket, against an ACSM whose save drops the
    // spectator car. The first pass has to record the halt with its backup;
    // the second has to do nothing — no login, no save over the damage.
    const dir = await mkdtemp(join(tmpdir(), "gridmom-drain-"))
    const db = join(dir, "liveries.db")
    const queue = await SqliteSubmissionQueue.open(db)
    await queue.submit({
      discordUserId: "100000000000000000",
      championshipId: CHAMP,
      driverName: "Ann",
      carModel: CAR,
      skinFolder: "Ann",
      body: skinZip(),
      at: NOW,
    })
    queue.close()

    const champ = { ...oneClass(["Ann"]), SpectatorCars: [{ Name: "Van", Model: CAR, Skin: "v" }] }
    let saved = false
    const exportNow = () => JSON.stringify(saved ? { ...champ, SpectatorCars: [] } : champ)
    const row = (name: string, spectator = false, guid = "") => `
      <input type="hidden" name="EntryList.InternalUUID" value="">
      <select name="EntryList.Car"><option value="${CAR}" selected>c</option></select>
      <select name="EntryList.Skin"></select>
      <input name="EntryList.Name" value="${name}">
      <input name="EntryList.Team" value=""><input name="EntryList.GUID" value="${guid}">
      <input name="EntryList.Ballast" value="0"><input name="EntryList.Restrictor" value="0">
      <select name="EntryList.FixedSetup"><option value="" selected></option></select>
      ${spectator ? '<input type="hidden" name="EntryList.Spectator" value="true">' : ""}`
    const page = `<form action="/championships/new/submit" method="post">
      <textarea name="ChampionshipInfo"></textarea><div id="ChampionshipInfoHolder"></div>
      <div class="entrant">${row("Van", true)}</div>
      <input name="ClassName" value="RSS"><div class="entrant">${row("Ann", false, driver("Ann").GUID)}</div>
      <input type="hidden" name="EntryList.NumEntrants" value="1"></form>`
    const stub = await acsmStub(CHAMP, champ, {
      handle: ({ method, path }) => {
        if (path === "/login") {
          return { status: 302, headers: { location: "/", "set-cookie": "_acsm_data=x; Path=/" } }
        }
        if (path.endsWith("/export")) return { status: 200, body: exportNow() }
        if (path.endsWith("/edit")) return { status: 200, body: page }
        if (path.includes("/skin")) return { status: 302, headers: { location: "/cars" } }
        if (method === "POST" && path === "/championships/new/submit") {
          saved = true
          return { status: 302, headers: { location: `/championship/${CHAMP}` } }
        }
        return undefined
      },
    })
    open.push({ dir, stub })

    vi.stubEnv("GRIDMOM_USERNAME", "operator")
    vi.stubEnv("GRIDMOM_PASSWORD", "secret")
    const args = [CHAMP, "--drain", "--push", "--yes", "--base-url", stub.baseUrl, "--store", db]

    expect(await main(args)).toBe(4)
    const halted = await SqliteSubmissionQueue.open(db)
    const halt = await halted.drainHalt(CHAMP)
    halted.close()
    expect(halt?.reason).toMatch(/SpectatorCars/)
    expect(halt?.backup).toMatch(/backups/)
    // Not marked applied: the championship isn't in the state the queue says.
    expect(await queueState(db)).toMatchObject({ queued: 1 })

    const before = stub.requests.length
    expect(await main(args)).toBe(4)
    expect(stub.requests.length).toBe(before)
    // Slow on purpose: the drain's session keeps to ACSM's documented 5
    // requests per 20 seconds, and a whole save is about nine of them.
  }, 120_000)

  it("lets liveries apply again once the halt is cleared, and says when there was none", async () => {
    const { db } = await seeded([], oneClass(["Ann"]))
    const q = await SqliteSubmissionQueue.open(db)
    await q.haltDrain(CHAMP, "Classes moved.", undefined, NOW)
    q.close()

    expect(await main([CHAMP, "--clear-halt", "--store", db])).toBe(0)
    expect(await main([CHAMP, "--clear-halt", "--store", db])).toBe(1)
    const after = await SqliteSubmissionQueue.open(db)
    expect(await after.drainHalt(CHAMP)).toBeUndefined()
    after.close()
  })

  it("won't start while another drain holds the championship", async () => {
    // The watcher in one process and an impatient operator in another both
    // reach saveChampionshipSkins, which is GET the form, mutate, POST the
    // whole form — so the later POST replays an entry list read before the
    // earlier one landed and the earlier drain's skins are silently gone.
    const { db, stub } = await seeded(["Ann"], oneClass(["Ann"]))

    const other = await SqliteSubmissionQueue.open(db)
    await other.acquireDrainLease(CHAMP, "someone-else:1", new Date(), 60_000)
    other.close()

    const code = await main([CHAMP, "--drain", "--base-url", stub.baseUrl, "--store", db])

    expect(code).toBe(3)
    // Refused before the network, so the queue is exactly as it was.
    expect(stub.requests).toEqual([])
    expect(await queueState(db)).toMatchObject({ queued: 1 })
  })

  it("stops rather than writing when another drain takes the championship over mid-run", async () => {
    // The renewal timer's answer was thrown away, so a drain that had lost the
    // lease carried on and saved the championship alongside the new holder —
    // exactly what the lease exists to prevent. Stolen while the drain is
    // fetching the export: past acquiring, not yet writing.
    let stolen = false
    const { db, stub } = await seeded(["Ann"], oneClass(["Ann"]), (path) => {
      if (stolen) return
      stolen = true
      const other = new DatabaseSync(path)
      other
        .prepare("UPDATE drain_lease SET holder = ?, expires_at = ? WHERE championship_id = ?")
        .run("someone-else:1", new Date(Date.now() + 60_000).toISOString(), CHAMP)
      other.close()
    })

    // Real credentials, or login() refuses on the missing env var before it
    // reaches the network and the drain stops for a reason that has nothing to
    // do with the lease — which is how the first version of this test passed
    // without the guard it was written for.
    vi.stubEnv("GRIDMOM_USERNAME", "operator")
    vi.stubEnv("GRIDMOM_PASSWORD", "secret")

    const code = await main([
      CHAMP,
      "--drain",
      "--push",
      "--yes",
      "--base-url",
      stub.baseUrl,
      "--store",
      db,
    ])

    expect(stolen).toBe(true)
    expect(code).toBe(3)
    // The load-bearing assertion: the export and nothing after it. A drain that
    // kept going asks for a login next, and that request would be recorded here.
    expect(stub.requests).toEqual([`/championship/${CHAMP}/export`])
    expect(await queueState(db)).toMatchObject({ queued: 1 })
  })

  it("takes the lease and gives it back, so the next run is not locked out", async () => {
    const { db, stub } = await seeded(["Ann"], oneClass(["Ann"]))

    expect(await main([CHAMP, "--drain", "--base-url", stub.baseUrl, "--store", db])).toBe(0)

    // A lease left behind would make every later drain exit 3 until it expired.
    const after = await SqliteSubmissionQueue.open(db)
    const lease = await after.acquireDrainLease(CHAMP, "next-run:1", new Date(), 60_000)
    after.close()
    expect(lease).toMatchObject({ ok: true })
  })

  it("doesn't push a pack while the drain holds the championship", async () => {
    // Two whole-championship saves at once lose one of them, whichever path
    // each came in by.
    const { db, dir } = await seeded([], oneClass(["Ann"]))
    const stub = await acsmStub(CHAMP, oneClass(["Ann"]), {
      handle: ({ path }) =>
        path === "/login"
          ? { status: 302, headers: { location: "/", "set-cookie": "_acsm_data=x; Path=/" } }
          : undefined,
    })
    open.push({ dir, stub })
    const q = await SqliteSubmissionQueue.open(db)
    await q.acquireDrainLease(CHAMP, "drain", new Date(), 60_000)
    q.close()
    const pack = join(dir, "pack.zip")
    await writeFile(pack, zipSync({ [`${CAR}/Ann.zip`]: skinZip() }))

    vi.stubEnv("GRIDMOM_USERNAME", "operator")
    vi.stubEnv("GRIDMOM_PASSWORD", "secret")
    const said: string[] = []
    vi.spyOn(process.stdout, "write").mockImplementation((s) => (said.push(String(s)), true))
    vi.spyOn(process.stderr, "write").mockImplementation((s) => (said.push(String(s)), true))
    const code = await main([
      CHAMP,
      "--zip",
      pack,
      "--push",
      "--yes",
      "--base-url",
      stub.baseUrl,
      "--store",
      db,
    ])
    expect(code).toBe(3)
    expect(said.join("")).toMatch(/Another drain is running \(drain/)
    expect(stub.requests.filter((r) => r.includes("/skin") || r.includes("/submit"))).toEqual([])
  })

  it("doesn't push a pack to a championship halted while the prompt was open", async () => {
    // A drain's save drifted, halted the championship and let go of its lease
    // while the operator was reading the preview.
    const { db, dir } = await seeded([], oneClass(["Ann"]))
    const stub = await acsmStub(CHAMP, oneClass(["Ann"]), {
      handle: ({ path }) =>
        path === "/login"
          ? { status: 302, headers: { location: "/", "set-cookie": "_acsm_data=x; Path=/" } }
          : undefined,
    })
    open.push({ dir, stub })
    const pack = join(dir, "pack.zip")
    await writeFile(pack, zipSync({ [`${CAR}/Ann.zip`]: skinZip() }))
    confirmMock.mockImplementationOnce(async () => {
      const q = await SqliteSubmissionQueue.open(db)
      await q.haltDrain(CHAMP, "A save moved a driver.", undefined, NOW)
      q.close()
      return true
    })

    vi.stubEnv("GRIDMOM_USERNAME", "operator")
    vi.stubEnv("GRIDMOM_PASSWORD", "secret")
    // 4 is the halt's own exit code.
    expect(
      await main([CHAMP, "--zip", pack, "--push", "--base-url", stub.baseUrl, "--store", db]),
    ).toBe(4)
    expect(stub.requests.filter((r) => r.includes("/skin") || r.includes("/submit"))).toEqual([])
    const q = await SqliteSubmissionQueue.open(db)
    expect((await q.acquireDrainLease(CHAMP, "drain", new Date(), 60_000)).ok).toBe(true)
    q.close()
  })

  it("gives the lease back when a manual push fails before it starts", async () => {
    const { db, dir } = await seeded([], oneClass(["Ann"]))
    const stub = await acsmStub(CHAMP, oneClass(["Ann"]), {
      handle: ({ path }) =>
        path === "/login"
          ? { status: 302, headers: { location: "/", "set-cookie": "_acsm_data=x; Path=/" } }
          : undefined,
    })
    open.push({ dir, stub })
    const pack = join(dir, "pack.zip")
    await writeFile(pack, zipSync({ [`${CAR}/Ann.zip`]: skinZip() }))
    vi.spyOn(SqliteLiveryStore, "open").mockRejectedValueOnce(new Error("database is locked"))

    vi.stubEnv("GRIDMOM_USERNAME", "operator")
    vi.stubEnv("GRIDMOM_PASSWORD", "secret")
    await expect(
      main([CHAMP, "--zip", pack, "--push", "--yes", "--base-url", stub.baseUrl, "--store", db]),
    ).rejects.toThrow(/database is locked/)
    const q = await SqliteSubmissionQueue.open(db)
    expect((await q.acquireDrainLease(CHAMP, "drain", new Date(), 60_000)).ok).toBe(true)
    q.close()
  })

  it.each(["drain", "pack"])(
    "won't save the championship once another has taken the lease mid-upload (%s)",
    async (path) => {
      // A large upload can outlast the lease; whoever took it may be saving the
      // championship already.
      const { db, dir } = await seeded(path === "drain" ? ["Ann"] : [], oneClass(["Ann"]))
      const champ = {
        ...oneClass(["Ann"]),
        SpectatorCars: [{ Name: "Van", Model: CAR, Skin: "v" }],
      }
      const row = (name: string, spectator = false, guid = "") => `
      <input type="hidden" name="EntryList.InternalUUID" value="">
      <select name="EntryList.Car"><option value="${CAR}" selected>c</option></select>
      <select name="EntryList.Skin"></select>
      <input name="EntryList.Name" value="${name}">
      <input name="EntryList.Team" value=""><input name="EntryList.GUID" value="${guid}">
      <input name="EntryList.Ballast" value="0"><input name="EntryList.Restrictor" value="0">
      <select name="EntryList.FixedSetup"><option value="" selected></option></select>
      ${spectator ? '<input type="hidden" name="EntryList.Spectator" value="true">' : ""}`
      const page = `<form action="/championships/new/submit" method="post">
      <textarea name="ChampionshipInfo"></textarea><div id="ChampionshipInfoHolder"></div>
      <div class="entrant">${row("Van", true)}</div>
      <input name="ClassName" value="RSS"><div class="entrant">${row("Ann", false, driver("Ann").GUID)}</div>
      <input type="hidden" name="EntryList.NumEntrants" value="1"></form>`
      const stub = await acsmStub(CHAMP, champ, {
        handle: ({ path }) => {
          if (path === "/login") {
            return { status: 302, headers: { location: "/", "set-cookie": "_acsm_data=x; Path=/" } }
          }
          if (path.endsWith("/edit")) return { status: 200, body: page }
          if (path.includes("/skin")) {
            const other = new DatabaseSync(db)
            other
              .prepare(
                "UPDATE drain_lease SET holder = ?, expires_at = ? WHERE championship_id = ?",
              )
              .run("someone-else:1", new Date(Date.now() + 60_000).toISOString(), CHAMP)
            other.close()
            return { status: 302, headers: { location: "/cars" } }
          }
          if (path.endsWith("/submit")) {
            return { status: 302, headers: { location: `/championship/${CHAMP}` } }
          }
          return undefined
        },
      })
      open.push({ dir, stub })
      const pack = join(dir, "pack.zip")
      await writeFile(pack, zipSync({ [`${CAR}/Ann.zip`]: skinZip() }))

      vi.stubEnv("GRIDMOM_USERNAME", "operator")
      vi.stubEnv("GRIDMOM_PASSWORD", "secret")
      const how = path === "drain" ? ["--drain"] : ["--zip", pack, "--no-store"]
      const said: string[] = []
      vi.spyOn(process.stdout, "write").mockImplementation((s) => (said.push(String(s)), true))
      vi.spyOn(process.stderr, "write").mockImplementation((s) => (said.push(String(s)), true))
      // Refused by the lease guard itself, not by anything else after the upload.
      expect(
        await main([CHAMP, ...how, "--push", "--yes", "--base-url", stub.baseUrl, "--store", db]),
      ).toBe(3)
      expect(said.join("")).toMatch(/took .* over while this one was running/)
      expect(stub.requests.filter((r) => r.includes("/skin"))).not.toEqual([])
      expect(stub.requests.filter((r) => r.includes("/submit"))).toEqual([])
      // Through the session's rate limiter, as the drain's own runs are.
    },
    60_000,
  )
})

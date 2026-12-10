import assert from "node:assert/strict";
import { writeFile } from "node:fs/promises";
import { test } from "node:test";
import { issue } from "../src/dispatch/archive.js";
import { reconcileLedger } from "../src/dispatch/ledger.js";
import { issueReschedule, reschedule, verifyReschedule } from "../src/dispatch/reschedule.js";
import { catalog, fixture, piece, plan, receipt, source } from "./fixtures.js";
import type { Inputs } from "../src/dispatch/archive.js";

async function threeLoanFixture() {
  const data = await fixture();
  const scope = catalog();
  scope.loans.push({
    book: "Relic", lender: "West", receiver: "Another", from: 5, to: 40, deposit: 6,
    pieces: [{ object: "RelicA", crate: "BoxR", mass: 500, tolerance: 10, display: "Ancient" }],
  });
  scope.crates.push({ crate: "BoxR", seal: "TieR", owner: "West", capacity: 700 });
  const relic = source("Relic", "West", 12, [piece("RelicA", "BoxR", "TieR", 1)]);
  await writeFile(data.path("relic.book"), relic.file);
  await data.json("inventory.json", { streams: [
    { source: "NorthShelf", file: "north.book" },
    { source: "EastShelf", file: "east.book" },
    { source: "WestShelf", file: "relic.book" },
  ] });
  await data.json("catalog.json", scope);
  const spec = plan();
  spec.requests.push({ id: "RelicDelivery", book: "Relic", handling: "ordinary", options: [
    { bay: "Outside", from: 70, to: 78 },
  ] });
  spec.requests[0].options = [
    { bay: "Outside", from: 42, to: 55 },
    { bay: "Small", from: 47, to: 60 },
    { bay: "Main", from: 51, to: 63 },
  ];
  spec.requests[1].options = [
    { bay: "Main", from: 59, to: 71 },
    { bay: "Main", from: 63, to: 75 },
    { bay: "Main", from: 66, to: 78 },
    { bay: "Main", from: 70, to: 82 },
    { bay: "Main", from: 75, to: 88 },
  ];
  await data.json("plan.json", spec);
  const checks = [
    ...data.checks,
    { ...receipt("WestAccepted", "Relic", "BoxR", "TieR", relic.proof), museum: "Another" },
  ];
  await data.json("receipts.json", { receipts: checks });
  const inputs: Inputs = data.inputs;
  return { data, inputs, checks, slateProof: data.slate.proof };
}

const closureSet = (handoff: string) => ({
  format: "loan-closure-notices/1",
  handoff,
  notices: [
    { notice: "ProvisionalMain", bay: "Main", from: 60, to: 75, complete: false, minute: 48 },
    { notice: "FinalMain", bay: "Main", from: 60, to: 75, complete: true, minute: 61 },
  ],
});

const provisionalClosures = (handoff: string) => ({
  format: "loan-closure-notices/1",
  handoff,
  notices: [
    { notice: "ProvisionalMain", bay: "Main", from: 60, to: 75, complete: false, minute: 48 },
  ],
});

const commitmentsDoc = (handoff: string) => ({
  format: "loan-standby-commitments/1",
  handoff,
  commitments: [
    { commitment: "PledgeActive", bay: "Main", from: 90, to: 95, state: "active", issuedAt: 40 },
    { commitment: "PledgeRevoked", bay: "Main", from: 85, to: 90, state: "revoked", issuedAt: 33, endedAt: 60 },
    { commitment: "PledgeFulfilled", bay: "Main", from: 95, to: 100, state: "fulfilled", issuedAt: 30, endedAt: 54 },
  ],
});

test("pending box waits for the complete closure while an unloaded box and independent vault stay verifiable", async t => {
  const { data, inputs, slateProof } = await threeLoanFixture();
  t.after(data.close);
  const report = data.path("report.json");
  const signed = await issue(inputs, 35, report);
  assert.deepEqual(signed.report.schedule.map(row => [row.book, row.chosen!.bay, row.chosen!.from]), [
    ["Slate", "Main", 51], ["Relic", "Outside", 70], ["Stamp", "Main", 63],
  ]);

  await data.json("receiving.json", {
    format: "loan-unloading/1", handoff: signed.checksum,
    receipts: [{
      receipt: "Delivered", book: "Slate", crate: "BoxN", bay: "Main", receiver: "Atrium",
      proof: slateProof, minute: 55, mass: 1000, result: "unloaded",
    }],
  });
  await data.json("closures.json", provisionalClosures(signed.checksum));
  await data.json("commitments.json", commitmentsDoc(signed.checksum));

  const waiting = await reschedule({
    report, catalog: inputs.catalog, plan: inputs.plan, receipts: data.path("receiving.json"),
    closures: data.path("closures.json"), commitments: data.path("commitments.json"), cutoff: 55,
  });
  const byBook = new Map(waiting.rows.map(row => [row.book, row]));
  assert.equal(byBook.get("Slate")!.state, "unchanged");
  assert.equal(byBook.get("Relic")!.state, "unchanged");
  assert.deepEqual(byBook.get("Stamp")!.state, "awaiting_complete_closure");
  assert.deepEqual(byBook.get("Stamp")!.blackouts, [{ from: 60, to: 75 }]);
  assert.equal(byBook.get("Stamp")!.replacement, undefined);
  // The provisional notice is advisory only: it never blackouts the calendar.
  assert.deepEqual(waiting.blackouts, []);
  assert.deepEqual(waiting.advisoryClosures.map(item => item.notice), ["ProvisionalMain"]);
  // The independent vault keeps its own free windows; its single booking is the only blocker.
  const outside = waiting.availability.find(item => item.bay === "Outside")!;
  assert.deepEqual(outside.free, [{ from: 55, to: 70 }, { from: 78, to: 100 }]);
  assert.deepEqual(outside.blockers, [{ kind: "booking", ref: "Relic", from: 70, to: 78 }]);  // The already-unloaded booking still occupies its slot: unloading does not free capacity.
  // The provisional closure is not applied; only bookings and the still-valid pledge block.
  const main = waiting.availability.find(item => item.bay === "Main")!;
  assert.deepEqual(main.free, [{ from: 75, to: 90 }, { from: 95, to: 110 }]);
  const blockerRefs = main.blockers.map(item => item.ref);
  assert.ok(blockerRefs.includes("Slate"));
  assert.ok(blockerRefs.includes("PledgeActive"));
  assert.ok(!blockerRefs.includes("PledgeRevoked"));
  assert.ok(!blockerRefs.includes("PledgeFulfilled"));
  // The active and revoked commitments are still current at the cutoff; the fulfilled
  // one already ended before this view and is retired out of the result.
  assert.deepEqual(waiting.commitments.active.map(item => item.commitment), ["PledgeActive"]);
  assert.deepEqual(waiting.commitments.revoked.map(item => item.commitment), ["PledgeRevoked"]);
  assert.deepEqual(waiting.commitments.fulfilled.map(item => item.commitment), []);
  assert.deepEqual(waiting.unloading.confirmed.map(row => [row.book, row.state]).sort(), [
    ["Relic", "missing"], ["Slate", "unloaded"], ["Stamp", "missing"],
  ]);
});

test("after the complete closure the affected pending box moves to a real free window with blockers explained", async t => {
  const { data, inputs, slateProof } = await threeLoanFixture();
  t.after(data.close);
  const report = data.path("report.json");
  const signed = await issue(inputs, 35, report);
  await data.json("receiving.json", {
    format: "loan-unloading/1", handoff: signed.checksum,
    receipts: [{
      receipt: "Delivered", book: "Slate", crate: "BoxN", bay: "Main", receiver: "Atrium",
      proof: slateProof, minute: 55, mass: 1000, result: "unloaded",
    }],
  });
  await data.json("closures.json", closureSet(signed.checksum));
  await data.json("commitments.json", commitmentsDoc(signed.checksum));
  const args = {
    report, catalog: inputs.catalog, plan: inputs.plan, receipts: data.path("receiving.json"),
    closures: data.path("closures.json"), commitments: data.path("commitments.json"), cutoff: 65,
  };

  const result = await reschedule(args);
  assert.deepEqual(result.blackouts.map(item => [item.notice, item.from, item.to]), [
    ["FinalMain", 60, 75],
  ]);
  const stamp = result.rows.find(row => row.book === "Stamp")!;
  assert.equal(stamp.state, "rescheduled");
  assert.deepEqual(stamp.previous, { bay: "Main", from: 63, to: 75 });
  assert.deepEqual(stamp.replacement, { bay: "Main", from: 75, to: 88 });
  assert.deepEqual(stamp.attempts!.map(item => [item.placement.from, item.status]), [
    [59, "too_early"], [63, "too_early"], [66, "occupied"], [70, "occupied"], [75, "scheduled"],
  ]);
  const closureBlockedAttempt = stamp.attempts![2];
  assert.equal(closureBlockedAttempt.blockedBy!.kind, "closure");
  assert.equal(closureBlockedAttempt.blockedBy!.ref, "FinalMain");
  assert.equal(stamp.attempts![3].blockedBy!.kind, "closure");
  assert.equal(stamp.attempts![3].blockedBy!.ref, "FinalMain");
  // A pledge-only blocked candidate is exercised in the dedicated test below.
  // Slate (unloaded) and Relic (independent vault) keep their placements.
  assert.equal(result.rows.find(row => row.book === "Slate")!.state, "unchanged");
  assert.equal(result.rows.find(row => row.book === "Relic")!.state, "unchanged");

  // Actual remaining Main window: closure, kept bookings, the new booking and the active pledge
  // all reduce capacity. The revoked and fulfilled pledges do not.
  const mainResult = result.availability.find(item => item.bay === "Main")!;
  assert.deepEqual(mainResult.free, [{ from: 88, to: 90 }, { from: 95, to: 110 }]);
  const blockerKinds = new Map(mainResult.blockers.map(item => [item.ref, item.kind]));
  assert.equal(blockerKinds.get("FinalMain"), "closure");
  assert.equal(blockerKinds.get("PledgeActive"), "commitment");
  assert.equal(blockerKinds.get("Stamp"), "booking");
  assert.ok(![...blockerKinds.keys()].includes("PledgeRevoked"));
  assert.ok(![...blockerKinds.keys()].includes("PledgeFulfilled"));
  // The independent vault is untouched by the Main closure.
  const outside = result.availability.find(item => item.bay === "Outside")!;
  assert.deepEqual(outside.free, [{ from: 65, to: 70 }, { from: 78, to: 100 }]);

  // The original signed handoff is still open for its own ledger reconciliation:
  // the completed unloading and the other bookings remain checkable against it.
  await data.json("ledger.json", {
    handoff: signed.checksum, minute: 66,
    bookings: [
      { bay: "Main", book: "Slate", from: 51, to: 63 },
      { bay: "Main", book: "Stamp", from: 63, to: 75 },
      { bay: "Outside", book: "Relic", from: 70, to: 78 },
    ],
  });
  const ledger = await reconcileLedger(report, data.path("ledger.json"));
  assert.deepEqual(ledger.rows.map(row => [row.book, row.state]), [
    ["Relic", "matches"], ["Slate", "matches"], ["Stamp", "matches"],
  ]);
});

test("reschedule reports are signed once and replay only against the same inputs", async t => {
  const { data, inputs, slateProof } = await threeLoanFixture();
  t.after(data.close);
  const report = data.path("report.json");
  const signed = await issue(inputs, 35, report);
  await data.json("receiving.json", {
    format: "loan-unloading/1", handoff: signed.checksum,
    receipts: [{
      receipt: "Delivered", book: "Slate", crate: "BoxN", bay: "Main", receiver: "Atrium",
      proof: slateProof, minute: 55, mass: 1000, result: "unloaded",
    }],
  });
  await data.json("closures.json", closureSet(signed.checksum));
  await data.json("commitments.json", commitmentsDoc(signed.checksum));
  const args = {
    report, catalog: inputs.catalog, plan: inputs.plan, receipts: data.path("receiving.json"),
    closures: data.path("closures.json"), commitments: data.path("commitments.json"), cutoff: 65,
  };
  const destination = data.path("reschedule.json");
  const envelope = await issueReschedule(args, destination);
  assert.equal((await verifyReschedule(args, destination)).checksum, envelope.checksum);
  await assert.rejects(() => issueReschedule(args, destination), /EEXIST/);

  const altered = closureSet(signed.checksum);
  altered.notices[1].to = 69;
  await data.json("closures-changed.json", altered);
  await assert.rejects(() => verifyReschedule({ ...args, closures: data.path("closures-changed.json") }, destination),
    /cannot be replayed/);
  await assert.rejects(() => reschedule({ ...args, cutoff: 30 }), /precedes/);
  const foreign = closureSet("a".repeat(64));
  await data.json("closures-foreign.json", foreign);
  await assert.rejects(() => reschedule({ ...args, closures: data.path("closures-foreign.json") }),
    /another handoff/);
});

test("a closure that every remaining option intersects leaves the pending box without a replacement", async t => {
  const { data, inputs } = await threeLoanFixture();
  t.after(data.close);
  const report = data.path("report.json");
  const signed = await issue(inputs, 35, report);
  await data.json("receiving.json", { format: "loan-unloading/1", handoff: signed.checksum, receipts: [] });
  await data.json("closures.json", {
    format: "loan-closure-notices/1", handoff: signed.checksum,
    notices: [{ notice: "WholeMain", bay: "Main", from: 45, to: 110, complete: true, minute: 61 }],
  });
  await data.json("commitments.json", {
    format: "loan-standby-commitments/1", handoff: signed.checksum,
    commitments: [
      { commitment: "StandbyAll", bay: "Main", from: 45, to: 110, state: "active", issuedAt: 62 },
    ],
  });
  const result = await reschedule({
    report, catalog: inputs.catalog, plan: inputs.plan, receipts: data.path("receiving.json"),
    closures: data.path("closures.json"), commitments: data.path("commitments.json"), cutoff: 65,
  });
  const stamp = result.rows.find(row => row.book === "Stamp")!;
  assert.equal(stamp.state, "no_replacement");
  assert.equal(stamp.replacement, undefined);
  assert.ok(stamp.attempts!.length > 0);
  assert.ok(stamp.attempts!.every(item => item.status !== "scheduled"));
  assert.equal(result.rows.find(row => row.book === "Relic")!.state, "unchanged");
  assert.deepEqual(result.availability.find(item => item.bay === "Main")!.free, []);
});

test("an option clear of the closure is still held by an active standby commitment", async t => {
  const { data, inputs } = await threeLoanFixture();
  t.after(data.close);
  // The original booking (80-92) intersects the closure (70-87), so it must be rescheduled.
  // The first replacement option (88-100) clears the closure yet sits inside the active pledge
  // (82-94), which therefore blocks it. The revoked pledge over the same minutes is ignored.
  // The last option (96-108) clears both and becomes the replacement.
  const spec = plan();
  spec.requests[1].options = [
    { bay: "Main", from: 80, to: 92 },
    { bay: "Main", from: 88, to: 100 },
    { bay: "Main", from: 96, to: 108 },
  ];
  await data.json("plan.json", spec);
  const report = data.path("report.json");
  const signed = await issue(inputs, 35, report);
  await data.json("receiving.json", { format: "loan-unloading/1", handoff: signed.checksum, receipts: [] });
  await data.json("closures.json", {
    format: "loan-closure-notices/1", handoff: signed.checksum,
    notices: [{ notice: "LateClosure", bay: "Main", from: 70, to: 87, complete: true, minute: 61 }],
  });
  await data.json("commitments.json", {
    format: "loan-standby-commitments/1", handoff: signed.checksum,
    commitments: [
      { commitment: "HoldsLate", bay: "Main", from: 82, to: 94, state: "active", issuedAt: 62 },
      { commitment: "Released", bay: "Main", from: 82, to: 94, state: "revoked", issuedAt: 50, endedAt: 66 },
    ],
  });
  const result = await reschedule({
    report, catalog: inputs.catalog, plan: data.path("plan.json"),
    receipts: data.path("receiving.json"), closures: data.path("closures.json"),
    commitments: data.path("commitments.json"), cutoff: 65,
  });
  const stamp = result.rows.find(row => row.book === "Stamp")!;
  assert.equal(stamp.state, "rescheduled");
  assert.deepEqual(stamp.replacement, { bay: "Main", from: 96, to: 108 });
  // The original option is held by the closure it intersects.
  const closureHeld = stamp.attempts![0];
  assert.equal(closureHeld.placement.from, 80);
  assert.equal(closureHeld.status, "occupied");
  assert.equal(closureHeld.blockedBy!.kind, "closure");
  assert.equal(closureHeld.blockedBy!.ref, "LateClosure");
  // The next option clears the closure but is still held by the active standby commitment.
  const held = stamp.attempts![1];
  assert.equal(held.placement.from, 88);
  assert.equal(held.status, "occupied");
  assert.equal(held.blockedBy!.kind, "commitment");
  assert.equal(held.blockedBy!.ref, "HoldsLate");
  // The revoked pledge over the same minutes is reported as retired and never blocks.
  assert.deepEqual(result.commitments.revoked.map(item => item.commitment), ["Released"]);
  const main = result.availability.find(item => item.bay === "Main")!;
  assert.deepEqual(main.blockers.find(item => item.ref === "HoldsLate")!.kind, "commitment");
  assert.ok(!main.blockers.some(item => item.ref === "Released"));
});

test("documents referencing an unknown bay or malformed commitment lifecycle are rejected", async t => {
  const { data, inputs } = await threeLoanFixture();
  t.after(data.close);
  const report = data.path("report.json");
  const signed = await issue(inputs, 35, report);
  await data.json("receiving.json", { format: "loan-unloading/1", handoff: signed.checksum, receipts: [] });
  await data.json("closures.json", {
    format: "loan-closure-notices/1", handoff: signed.checksum,
    notices: [{ notice: "Ghost", bay: "Nowhere", from: 60, to: 70, complete: true, minute: 61 }],
  });
  await data.json("commitments.json", {
    format: "loan-standby-commitments/1", handoff: signed.checksum, commitments: [],
  });
  const base = {
    report, catalog: inputs.catalog, plan: inputs.plan, receipts: data.path("receiving.json"),
    closures: data.path("closures.json"), commitments: data.path("commitments.json"), cutoff: 65,
  };
  await assert.rejects(() => reschedule(base), /unknown bay Nowhere/);

  await data.json("closures.json", closureSet(signed.checksum));
  const bad = commitmentsDoc(signed.checksum);
  bad.commitments[0].state = "revoked";
  bad.commitments[0].endedAt = undefined;
  await data.json("commitments.json", bad);
  await assert.rejects(() => reschedule(base), /retired commitment/);
});

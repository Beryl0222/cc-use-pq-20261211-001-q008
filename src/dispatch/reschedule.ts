import { archived, writeOnce } from "./archive.js";
import { catalog } from "../catalog/loans.js";
import {
  canonical, clipInterval, fields, id, interval, list, mergeIntervals, natural,
  order, sha, subtractIntervals, unique, type Interval,
} from "../catalog/schema.js";
import { hash } from "../wire/frame.js";
import { readJson } from "../wire/intake-files.js";
import { disposition, parseBlockedRanges, parsePlan, type Placement, type Request } from "./receiving.js";
import { reduceReceipts } from "../custody/unloading.js";

type Report = Awaited<ReturnType<typeof archived>>["report"];
type HandoffFinding = Report["checked"][number];

export type BlockKind = "closure" | "booking" | "commitment" | "planned_unavailable";
interface Block {
  bay: string;
  from: number;
  to: number;
  kind: BlockKind;
  ref: string;
}

export interface ClosureNotice {
  notice: string;
  bay: string;
  from: number;
  to: number;
  complete: boolean;
  minute: number;
}

export interface StandbyCommitment {
  commitment: string;
  bay: string;
  from: number;
  to: number;
  state: "active" | "revoked" | "fulfilled";
  issuedAt: number;
  endedAt?: number;
}

export interface RescheduleAttempt {
  placement: Placement;
  status: string;
  blockedBy?: { kind: BlockKind; ref: string; from: number; to: number };
}

export interface RescheduleRow {
  request: string;
  book: string;
  state: "unchanged" | "rescheduled" | "no_replacement" | "awaiting_complete_closure" | "unplanned";
  previous?: Placement;
  replacement?: Placement;
  attempts?: RescheduleAttempt[];
  blackouts?: Interval[];
}

function notice(raw: unknown): ClosureNotice {
  const row = fields(raw, ["notice", "bay", "from", "to", "complete", "minute"], "closure notice");
  if (typeof row.complete !== "boolean") {
    throw new Error("closure notice completeness must be boolean");
  }
  const minute = natural(row.minute, "closure notice minute");
  return {
    notice: id(row.notice, "closure notice"), bay: id(row.bay, "bay"),
    ...interval(row.from, row.to, "closure range"), complete: row.complete, minute,
  };
}

function commitment(raw: unknown): StandbyCommitment {
  const row = fields(raw, ["commitment", "bay", "from", "to", "state", "issuedAt", "endedAt"], "standby commitment");
  if (row.state !== "active" && row.state !== "revoked" && row.state !== "fulfilled") {
    throw new Error("unknown standby commitment state");
  }
  const issuedAt = natural(row.issuedAt, "commitment issue minute");
  const value: StandbyCommitment = {
    commitment: id(row.commitment, "standby commitment"), bay: id(row.bay, "bay"),
    ...interval(row.from, row.to, "commitment window"), state: row.state, issuedAt,
  };
  if (row.endedAt !== undefined && row.endedAt !== null) {
    value.endedAt = natural(row.endedAt, "commitment end minute");
    if (value.endedAt < issuedAt) {
      throw new Error("commitment cannot end before it was issued");
    }
  }
  if (value.state !== "active" && value.endedAt === undefined) {
    throw new Error("retired commitment requires an end minute");
  }
  if (value.state === "active" && value.endedAt !== undefined) {
    throw new Error("active commitment must not carry an end minute");
  }
  return value;
}

function parseNotices(raw: unknown, cutoff: number) {
  const input = fields(raw, ["format", "handoff", "notices"], "closure notice list");
  if (input.format !== "loan-closure-notices/1") {
    throw new Error("closure notice format is unknown");
  }
  const entries = list(input.notices, 2500, notice);
  unique(entries, item => item.notice, "closure notice");
  const visible = entries.filter(item => item.minute <= cutoff);
  return {
    handoff: sha(input.handoff, "handoff report"),
    complete: visible.filter(item => item.complete),
    advisory: visible.filter(item => !item.complete)
      .sort((a, b) => order(a.notice, b.notice) || a.from - b.from),
  };
}

function parseCommitments(raw: unknown, cutoff: number) {
  const input = fields(raw, ["format", "handoff", "commitments"], "standby commitment list");
  if (input.format !== "loan-standby-commitments/1") {
    throw new Error("standby commitment format is unknown");
  }
  const entries = list(input.commitments, 2500, commitment);
  unique(entries, item => item.commitment, "standby commitment");
  const visible = entries.filter(item => item.issuedAt <= cutoff &&
    (item.endedAt === undefined || item.endedAt > cutoff));
  const byState = (state: StandbyCommitment["state"]) => visible
    .filter(item => item.state === state)
    .sort((a, b) => order(a.bay, b.bay) || a.from - b.from || order(a.commitment, b.commitment));
  return {
    handoff: sha(input.handoff, "handoff report"),
    active: byState("active"),
    revoked: byState("revoked"),
    fulfilled: byState("fulfilled"),
  };
}

function intersecting(ranges: readonly Interval[], slot: Placement): Interval[] {
  return ranges.filter(range => range.from < slot.to && slot.from < range.to);
}

function firstBlock(blocks: Block[], slot: Placement): Block | undefined {
  return blocks.filter(item => item.bay === slot.bay && item.from < slot.to && slot.from < item.to)
    .sort((a, b) => a.from - b.from || order(a.ref, b.ref))[0];
}

function observedMass(plan: HandoffFinding): number {
  return plan.items.reduce((sum, piece) => sum + (piece.observedMass ?? 0), 0);
}

export interface RescheduleInputs {
  report: string;
  catalog: string;
  plan: string;
  receipts: string;
  closures: string;
  commitments: string;
  cutoff: number;
}

export async function reschedule(input: RescheduleInputs) {
  natural(input.cutoff, "reschedule minute");
  const [envelope, catalogInput, planInput, receiptsInput, closuresInput, commitmentsInput] = await Promise.all([
    archived(input.report), readJson(input.catalog), readJson(input.plan),
    readJson(input.receipts), readJson(input.closures), readJson(input.commitments),
  ]);
  const { report, checksum } = envelope;
  natural(input.cutoff, "reschedule minute");
  if (input.cutoff < report.cutoff) {
    throw new Error("reschedule cutoff precedes the signed handoff");
  }
  const scope = catalog(catalogInput);
  const requests = parsePlan(planInput);
  const digest = (value: unknown) => hash(canonical(value));
  if (digest(catalogInput) !== report.inputs.catalog || digest(planInput) !== report.inputs.plan) {
    throw new Error("catalog or plan does not match the signed handoff");
  }
  const notices = parseNotices(closuresInput, input.cutoff);
  const pledges = parseCommitments(commitmentsInput, input.cutoff);
  if (notices.handoff !== checksum || pledges.handoff !== checksum) {
    throw new Error("closure or commitment file is bound to another handoff");
  }

  const packet = reduceReceipts(receiptsInput, input.cutoff);
  if (packet.handoff !== checksum) {
    throw new Error("unloading collection references another handoff");
  }
  const unloadingAudit = {
    cutoff: input.cutoff, handoff: checksum,
    confirmed: [...report.checked].sort((a, b) => order(a.book, b.book)).flatMap(plan => plan.crates.map(crate => {
      const key = plan.book + "/" + crate.crate;
      const entries = packet.candidates
        .filter(row => row.book + "/" + row.crate === key)
        .sort((a, b) => a.minute - b.minute || order(a.receipt, b.receipt));
      if (packet.conflicts.has(key) || entries.some(row => row.result !== entries[0]?.result)) {
        return { book: plan.book, crate: crate.crate, state: "conflict" };
      }
      if (entries.length === 0) {
        return { book: plan.book, crate: crate.crate, state: "missing" };
      }
      return { book: plan.book, crate: crate.crate,
        state: entries[0].result === "unloaded" ? "unloaded" : "deferred" };
    })),
  };
  const executedBooks = new Set(
    report.checked.filter(plan => plan.crates.length > 0 &&
      plan.crates.every(crate => unloadingAudit.confirmed
        .find(row => row.book === plan.book && row.crate === crate.crate)?.state === "unloaded"))
      .map(plan => plan.book),
  );

  for (const item of [...notices.complete, ...notices.advisory, ...pledges.active,
    ...pledges.revoked, ...pledges.fulfilled]) {
    if (!scope.facilities.has(item.bay)) {
      throw new Error("closure or commitment for unknown bay " + item.bay);
    }
  }

  const planRequests = new Map(requests.map(item => [item.book, item]));
  const chosenByBook = new Map(report.schedule.filter(item => item.chosen).map(item => [item.book, item.chosen!]));
  const findingsByBook = new Map(report.checked.map(item => [item.book, item]));

  // Static blockers: the original plan-level closures remain binding.
  const plannedUnavailable = parseBlockedRanges(planInput, scope);
  const blocks: Block[] = [];
  for (const [bay, ranges] of plannedUnavailable) {
    for (const range of ranges) {
      blocks.push({ bay, ...range, kind: "planned_unavailable", ref: "plan" });
    }
  }
  // Active standby commitments hold capacity; revoked and fulfilled ones never block.
  for (const pledge of pledges.active) {
    blocks.push({ bay: pledge.bay, from: pledge.from, to: pledge.to, kind: "commitment", ref: pledge.commitment });
  }
  // Complete closures bind the calendar: replacement slots intersecting them are unusable.
  // Provisional notices are advisory and never enter this list.
  for (const notice of notices.complete) {
    blocks.push({ bay: notice.bay, from: notice.from, to: notice.to, kind: "closure", ref: notice.notice });
  }
  // Bookings from the signed handoff still occupy their bays until explicitly moved or already unloaded.
  for (const [book, placement] of chosenByBook) {
    blocks.push({ bay: placement.bay, from: placement.from, to: placement.to, kind: "booking", ref: book });
  }

  const blackoutByBay = new Map<string, Interval[]>();
  for (const item of notices.complete) {
    const current = blackoutByBay.get(item.bay) ?? [];
    current.push({ from: item.from, to: item.to });
    blackoutByBay.set(item.bay, current);
  }
  for (const ranges of blackoutByBay.values()) {
    ranges.sort((a, b) => a.from - b.from);
  }
  // Provisional notices do not bind the calendar but mark placements as affected
  // until the matching complete closure document arrives.
  const advisoryByBay = new Map<string, Interval[]>();
  for (const item of notices.advisory) {
    const current = advisoryByBay.get(item.bay) ?? [];
    current.push({ from: item.from, to: item.to });
    advisoryByBay.set(item.bay, current);
  }
  const closureBlock = (bay: string): Interval[] => blackoutByBay.get(bay) ?? [];
  const addBlock = (block: Block) => {
    blocks.push(block);
  };

  const rows: RescheduleRow[] = [];
  for (const decision of report.schedule) {
    const request: Request | undefined = planRequests.get(decision.book);
    const base: RescheduleRow = { request: decision.request, book: decision.book, state: "unplanned" };
    if (!request) {
      rows.push({ ...base, state: "unplanned" });
      continue;
    }
    const previous = chosenByBook.get(decision.book);
    if (!previous) {
      rows.push({ ...base, state: "unplanned" });
      continue;
    }
    base.previous = previous;
    const completeHits = intersecting(closureBlock(previous.bay), previous);
    const advisoryHits = intersecting(advisoryByBay.get(previous.bay) ?? [], previous);
    if (executedBooks.has(decision.book)) {
      // Already unloaded: the booking is historical evidence, never freed for reuse.
      rows.push({ ...base, state: "unchanged" });
      continue;
    }
    if (completeHits.length === 0 && advisoryHits.length === 0) {
      rows.push({ ...base, state: "unchanged" });
      continue;
    }
    // A genuinely affected, still-pending box. Without the complete closure document
    // nothing may be moved yet and the blackout window stays unprocessable.
    if (completeHits.length === 0) {
      rows.push({ ...base, state: "awaiting_complete_closure",
        blackouts: mergeIntervals(advisoryHits) });
      continue;
    }
    const blackouts = completeHits;
    const contract = scope.loans.get(decision.book);
    const finding = findingsByBook.get(decision.book);
    if (!contract || !finding) {
      rows.push({ ...base, state: "no_replacement", blackouts: mergeIntervals(blackouts) });
      continue;
    }
    // Release the old booking so the replacement search sees the real remaining calendar.
    const oldIndex = blocks.findIndex(item => item.kind === "booking" && item.ref === decision.book);
    if (oldIndex >= 0) {
      blocks.splice(oldIndex, 1);
    }
    const mass = observedMass(finding);
    const after = Math.max(input.cutoff, finding.received ?? input.cutoff);
    const attempts: RescheduleAttempt[] = [];
    let replacement: Placement | undefined;
    for (const option of request.options) {
      const bay = scope.facilities.get(option.bay);
      const occupied = blocks.filter(item => item.bay === option.bay);
      const status = disposition(option, bay, mass, after, contract.deposit, contract.receiver, occupied);
      const attempt: RescheduleAttempt = { placement: option, status };
      if (status === "occupied") {
        const blocker = firstBlock(occupied, option);
        if (blocker) {
          attempt.blockedBy = { kind: blocker.kind, ref: blocker.ref, from: blocker.from, to: blocker.to };
        }
      }
      attempts.push(attempt);
      if (status === "scheduled") {
        replacement = option;
        break;
      }
    }
    if (replacement) {
      addBlock({ bay: replacement.bay, from: replacement.from, to: replacement.to, kind: "booking", ref: decision.book });
      rows.push({ ...base, state: "rescheduled", replacement, attempts, blackouts: mergeIntervals(blackouts) });
    } else {
      // Keep the old booking in place: nothing usable was found.
      blocks.push({ bay: previous.bay, from: previous.from, to: previous.to, kind: "booking", ref: decision.book });
      rows.push({ ...base, state: "no_replacement", attempts, blackouts: mergeIntervals(blackouts) });
    }
  }
  // Plan requests missing from the signed handoff remain separately auditable.
  for (const request of requests) {
    if (!report.schedule.some(item => item.book === request.book)) {
      rows.push({ request: request.id, book: request.book, state: "unplanned" });
    }
  }
  rows.sort((a, b) => order(a.request, b.request) || order(a.book, b.book));

  const availability = [...scope.facilities.values()]
    .sort((a, b) => order(a.bay, b.bay))
    .map(facility => {
      const blockers = blocks.filter(item => item.bay === facility.bay);
      const blockedRanges = mergeIntervals(blockers.map(item => ({ from: item.from, to: item.to })));
      const free = facility.windows.flatMap(window => {
        const clipped = clipInterval(window, input.cutoff);
        return clipped ? subtractIntervals(clipped, blockedRanges) : [];
      });
      return {
        bay: facility.bay,
        owner: facility.owner,
        free: free.filter(span => span.to > span.from),
        blockers: blockers
          .map(item => ({ kind: item.kind, ref: item.ref, from: item.from, to: item.to }))
          .sort((a, b) => a.from - b.from || order(a.ref, b.ref) || order(a.kind, b.kind)),
      };
    });

  const noticeRecord = (item: ClosureNotice) => ({
    notice: item.notice, bay: item.bay, from: item.from, to: item.to, minute: item.minute,
  });

  return {
    format: "loan-reschedule/1",
    handoff: checksum,
    cutoff: input.cutoff,
    inputs: {
      catalog: digest(catalogInput), plan: digest(planInput), receipts: digest(receiptsInput),
      closures: digest(closuresInput), commitments: digest(commitmentsInput),
    },
    blackouts: notices.complete.map(noticeRecord).sort((a, b) =>
      order(a.bay, b.bay) || a.from - b.from || order(a.notice, b.notice)),
    advisoryClosures: notices.advisory.map(item => ({ ...noticeRecord(item), complete: false })),
    commitments: {
      active: pledges.active.map(item => ({
        commitment: item.commitment, bay: item.bay, from: item.from, to: item.to, issuedAt: item.issuedAt,
      })),
      revoked: pledges.revoked.map(item => ({
        commitment: item.commitment, bay: item.bay, from: item.from, to: item.to,
        issuedAt: item.issuedAt, endedAt: item.endedAt,
      })),
      fulfilled: pledges.fulfilled.map(item => ({
        commitment: item.commitment, bay: item.bay, from: item.from, to: item.to,
        issuedAt: item.issuedAt, endedAt: item.endedAt,
      })),
    },
    unloading: unloadingAudit,
    availability,
    rows,
  };
}

export type RescheduleReport = Awaited<ReturnType<typeof reschedule>>;

export async function issueReschedule(input: RescheduleInputs, destination: string) {
  const report = await reschedule(input);
  const envelope = { checksum: hash(canonical(report)), report };
  await writeOnce(destination, envelope);
  return envelope;
}

export async function verifyReschedule(input: RescheduleInputs, destination: string) {
  const saved = fields(await readJson(destination), ["checksum", "report"], "reschedule archive");
  const checksum = sha(saved.checksum, "reschedule checksum");
  if (hash(canonical(saved.report)) !== checksum) {
    throw new Error("reschedule report checksum does not match");
  }
  const reproduced = await reschedule({ ...input,
    cutoff: natural((saved.report as RescheduleReport).cutoff, "archived minute") });
  if (hash(canonical(reproduced)) !== checksum) {
    throw new Error("reschedule report cannot be replayed with the supplied inputs");
  }
  return { verified: true, checksum };
}

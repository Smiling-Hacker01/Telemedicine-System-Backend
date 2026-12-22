/**
 * The consultation state machine (src/modules/consultations/state-machine.ts),
 * checked exhaustively: every (from, to, actor) combination has one expected
 * answer.
 */
import { describe, it, expect } from "vitest";
import { ConsultationStatus as S, UserRole } from "@prisma/client";
import {
  canCancel,
  canTransition,
  holdsSlot,
  TERMINAL_STATUSES,
  type Actor,
} from "../../src/modules/consultations/state-machine.js";

const ALL = Object.values(S);
const ACTORS: Actor[] = [
  UserRole.PATIENT,
  UserRole.DOCTOR,
  UserRole.ADMIN,
  "SYSTEM",
];

const CANCELLABLE: Record<Actor, S[]> = {
  PATIENT: [S.PENDING_PAYMENT, S.SCHEDULED],
  DOCTOR: [S.PENDING_PAYMENT, S.SCHEDULED, S.IN_PROGRESS],
  ADMIN: [S.PENDING_PAYMENT, S.SCHEDULED, S.IN_PROGRESS],
  SYSTEM: [S.PENDING_PAYMENT],
};

/** Allowed manual (non-cancel) moves for a doctor or an admin. */
const MANUAL: Array<[S, S]> = [
  [S.SCHEDULED, S.IN_PROGRESS],
  [S.SCHEDULED, S.NO_SHOW],
  [S.IN_PROGRESS, S.COMPLETED],
];

describe("consultation state machine", () => {
  it("has exactly three terminal statuses", () => {
    expect([...TERMINAL_STATUSES].sort()).toEqual(
      [S.CANCELLED, S.COMPLETED, S.NO_SHOW].sort(),
    );
  });

  describe("canCancel", () => {
    for (const actor of ACTORS) {
      for (const from of ALL) {
        const expected = CANCELLABLE[actor].includes(from);
        it(`${actor} ${expected ? "may" : "may not"} cancel ${from}`, () => {
          const r = canCancel(from, actor);
          expect(r.ok).toBe(expected);
          if (!r.ok) expect(r.reason).toMatch(/cancel/i);
        });
      }
    }

    it("QA-19: nobody can cancel NO_SHOW, COMPLETED or CANCELLED", () => {
      for (const actor of ACTORS) {
        for (const s of TERMINAL_STATUSES) {
          expect(canCancel(s, actor).ok).toBe(false);
        }
      }
    });
  });

  describe("canTransition (manual status changes)", () => {
    for (const actor of [UserRole.DOCTOR, UserRole.ADMIN] as const) {
      for (const from of ALL) {
        for (const to of ALL) {
          if (to === S.CANCELLED) continue; // delegated to canCancel
          if (from === S.PENDING_PAYMENT && to === S.SCHEDULED) continue;
          const expected = MANUAL.some(([f, t]) => f === from && t === to);
          it(`${actor}: ${from} -> ${to} is ${expected ? "allowed" : "refused"}`, () => {
            expect(canTransition(from, to, actor).ok).toBe(expected);
          });
        }
      }
    }

    it("delegates CANCELLED to canCancel", () => {
      for (const actor of ACTORS) {
        for (const from of ALL) {
          expect(canTransition(from, S.CANCELLED, actor)).toEqual(
            canCancel(from, actor),
          );
        }
      }
    });

    it("QA-18: a doctor can never confirm an unpaid booking", () => {
      const r = canTransition(S.PENDING_PAYMENT, S.SCHEDULED, UserRole.DOCTOR, {
        overrideReason: "Patient paid in cash",
      });
      expect(r.ok).toBe(false);
    });

    it("an admin can confirm an unpaid booking only with an overrideReason", () => {
      expect(
        canTransition(S.PENDING_PAYMENT, S.SCHEDULED, UserRole.ADMIN).ok,
      ).toBe(false);
      const refused = canTransition(
        S.PENDING_PAYMENT,
        S.SCHEDULED,
        UserRole.ADMIN,
      );
      expect(!refused.ok && refused.reason).toMatch(/overrideReason/);
      expect(
        canTransition(S.PENDING_PAYMENT, S.SCHEDULED, UserRole.ADMIN, {
          overrideReason: "Paid at the clinic desk",
        }).ok,
      ).toBe(true);
    });

    it("patients and the system cannot make manual transitions", () => {
      for (const actor of [UserRole.PATIENT, "SYSTEM"] as const) {
        for (const [from, to] of MANUAL) {
          expect(canTransition(from, to, actor).ok).toBe(false);
        }
      }
    });
  });

  it("every status except CANCELLED holds its slot", () => {
    for (const s of ALL) expect(holdsSlot(s)).toBe(s !== S.CANCELLED);
  });
});

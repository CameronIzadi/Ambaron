import { and, eq, gt, isNull } from "drizzle-orm";
import type { Clock } from "../core/clock.js";
import { actionDigest, newToken, sha256Hex } from "../core/ids.js";
import type { Db, Tx } from "../db/client.js";
import { endApprovals, lockCustomer } from "../db/queries.js";
import { type ActionKind, actions, approvals } from "../db/schema.js";
import { customerScope, systemRun } from "../db/scope.js";
import type { Vault } from "../secrets/vault.js";

type ActionRow = typeof actions.$inferSelect;

export interface ApprovalSummary {
  title: string;
  lines: string[];
  amountCents?: number;
  /**
   * Text the page shows as it is, with its line breaks, after the lines: the plan of first
   * emails' email, word for word (approvalSummary in src/dealers/outreach-wording.ts). A payment
   * has none.
   */
  preformatted?: string | undefined;
  /** Lines the page shows under the preformatted text. A payment has none. */
  linesAfter?: string[] | undefined;
}

export interface ApprovalView {
  /**
   * "no_longer_valid" only for a plan of first emails (kind outreach.start): a link that was not
   * used and whose action is no longer waiting for the tap, because a newer plan replaced it or the
   * pass ended. A payment's link is pending, used or expired, as before.
   */
  state: "pending" | "used" | "expired" | "no_longer_valid";
  summary: ApprovalSummary;
  expiresAt: Date;
  /** The kind of the stored action the link releases, which chooses the page's own words. */
  kind: ActionKind | undefined;
}

export type RedeemResult = (
  | { ok: true; approvalId: string; actionId: string; customerId: string }
  // A second tap on a used link. The ids let the caller make sure the release was queued.
  | { ok: false; reason: "used"; approvalId: string; actionId: string; customerId: string }
  | { ok: false; reason: "not_found" | "expired" | "no_longer_waiting" | "changed" }
) & {
  /**
   * Set only for a link of a plan of first emails, whose result page has words of its own
   * (OUTREACH_APPROVAL_RESULT); a payment's result is as it always was.
   */
  kind?: "outreach.start" | undefined;
};

export interface ApprovalsDeps {
  db: Db;
  clock: Clock;
  vault: Vault;
  /** Where the approval pages are served, such as https://ambaron.example. */
  baseUrl: string;
  ttlMinutes: number;
  /**
   * Whether a plan of first emails (an outreach.start action) can be released now, asked in the
   * tap's own transaction under the buyer's lock before its link is marked used: the pass allows
   * outreach on the database's clock and the plan still waits (planMayBeReleased in
   * src/billing/pass-plan.ts, handed in because that file imports this one). Left out, no plan's
   * link is ever taken.
   */
  outreachMayRelease?:
    | ((tx: Tx, input: { customerId: string; actionId: string }) => Promise<boolean>)
    | undefined;
}

class Refused extends Error {
  constructor(readonly reason: "no_longer_waiting" | "changed") {
    super(reason);
  }
}

/**
 * One approval releases one stored action.
 *
 * The link's token is random and is never stored: only its hash is. The link itself is
 * sealed by the vault and put into the text by code at send time, so it never enters the
 * message history or the model's context. A link works once and expires. It is tied to a
 * fingerprint of the action, so it cannot release an action that has changed since.
 *
 * Whoever holds a live link can approve. That is the limit of this design.
 */
export class Approvals {
  constructor(private readonly deps: ApprovalsDeps) {}

  /**
   * Stores an approval for an action that is waiting. Call inside the customer's scope, or as the
   * owner. `ttlMinutes`, when given, is this link's time in place of the setting's
   * (APPROVAL_TTL_MINUTES): the plan of first emails uses PASS_APPROVAL_HOURS.
   */
  async create(
    tx: Tx,
    input: { action: ActionRow; summary: ApprovalSummary; ttlMinutes?: number | undefined },
  ): Promise<{ approvalId: string; sealedLink: string; ttlMinutes: number }> {
    const token = newToken();
    const now = this.deps.clock.now();
    const ttlMinutes = input.ttlMinutes ?? this.deps.ttlMinutes;
    if (!Number.isSafeInteger(ttlMinutes) || ttlMinutes <= 0) {
      throw new Error("an approval's time must be a whole number of minutes above zero");
    }
    const [row] = await tx
      .insert(approvals)
      .values({
        customerId: input.action.customerId,
        actionId: input.action.id,
        tokenHash: sha256Hex(token),
        actionDigest: actionDigest(input.action.kind, input.action.payload),
        summary: input.summary,
        expiresAt: new Date(now.getTime() + ttlMinutes * 60_000),
        createdAt: now,
      })
      .returning({ id: approvals.id });
    if (!row) {
      throw new Error("could not store the approval");
    }
    const link = `${this.deps.baseUrl.replace(/\/$/, "")}/a/${token}`;
    return {
      approvalId: row.id,
      sealedLink: this.deps.vault.seal(link),
      ttlMinutes,
    };
  }

  /** The link the buyer can still use for this action, if there is one. Call inside the buyer's scope. */
  async liveApproval(tx: Tx, actionId: string): Promise<{ id: string } | undefined> {
    const [row] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.actionId, actionId),
          isNull(approvals.usedAt),
          gt(approvals.expiresAt, this.deps.clock.now()),
        ),
      )
      .limit(1);
    return row;
  }

  /** Whether this one link is unused and has time left. Call inside the buyer's scope. */
  async isLive(tx: Tx, approvalId: string): Promise<boolean> {
    const [row] = await tx
      .select({ id: approvals.id })
      .from(approvals)
      .where(
        and(
          eq(approvals.id, approvalId),
          isNull(approvals.usedAt),
          gt(approvals.expiresAt, this.deps.clock.now()),
        ),
      )
      .limit(1);
    return row !== undefined;
  }

  /** Ends every unused link for an action, so a withdrawn request can no longer be approved. */
  async voidFor(tx: Tx, actionId: string): Promise<void> {
    await endApprovals(tx, actionId, this.deps.clock.now());
  }

  /** What the approval page shows. It comes from the stored approval. */
  async view(token: string): Promise<ApprovalView | undefined> {
    const row = await this.find(token);
    if (!row) {
      return undefined;
    }
    const now = this.deps.clock.now();
    if (row.kind === "outreach.start" && !row.usedAt && row.actionStatus !== "awaiting_approval") {
      // A plan of first emails no longer waiting for this link: approved through a newer link of
      // the same plan, or replaced, or its pass ended (its link was voided).
      const approved = ["approved", "sending", "sent", "unknown"].includes(row.actionStatus ?? "");
      return {
        state: approved ? "used" : "no_longer_valid",
        summary: row.summary,
        expiresAt: row.expiresAt,
        kind: row.kind,
      };
    }
    const state = row.usedAt ? "used" : row.expiresAt <= now ? "expired" : "pending";
    return { state, summary: row.summary, expiresAt: row.expiresAt, kind: row.kind ?? undefined };
  }

  /** The tap. Marks the approval used and the action approved, both or neither. */
  async redeem(token: string): Promise<RedeemResult> {
    const found = await this.find(token);
    if (!found) {
      return { ok: false, reason: "not_found" };
    }
    if (
      found.kind === "outreach.start" &&
      !found.usedAt &&
      found.actionStatus !== "awaiting_approval" &&
      !["approved", "sending", "sent", "unknown"].includes(found.actionStatus ?? "")
    ) {
      // A plan replaced or made void voided this link: it is no longer valid, whatever its time.
      // Its action can never wait for a tap again, so this changes nothing a tap could.
      return { ok: false, reason: "no_longer_waiting", kind: found.kind };
    }
    const result = await this.redeemFound(found);
    // Only a plan of first emails has result words of its own; a payment's are the page's own.
    return found.kind === "outreach.start" ? { ...result, kind: found.kind } : result;
  }

  private async redeemFound(found: NonNullable<Awaited<ReturnType<Approvals["find"]>>>) {
    const scope = customerScope(this.deps.db, found.customerId);
    try {
      return await scope.run(async (tx): Promise<RedeemResult> => {
        // Take turns with anything else deciding for this customer, such as a newer
        // request that is replacing this one.
        await lockCustomer(tx, found.customerId);
        // A plan of first emails is approved only while it can be released now: its pass allows
        // outreach on the database's clock and the plan still waits. Otherwise the tap changes
        // nothing, and the page says the link is no longer valid, never "Approved".
        // A link already used is answered as used below, as before.
        if (found.kind === "outreach.start" && !(await this.linkUsed(tx, found.id))) {
          const may = await this.deps.outreachMayRelease?.(tx, {
            customerId: found.customerId,
            actionId: found.actionId,
          });
          if (may !== true) {
            throw new Refused("no_longer_waiting");
          }
        }
        // Read once the lock is held: a tap that waited for it may have waited past expiry.
        const now = this.deps.clock.now();
        // Only one tap can win this update.
        const [used] = await tx
          .update(approvals)
          .set({ usedAt: now })
          .where(
            and(eq(approvals.id, found.id), isNull(approvals.usedAt), gt(approvals.expiresAt, now)),
          )
          .returning();
        if (!used) {
          // Read it again: another tap may have used it since it was looked up.
          const [current] = await tx
            .select({ usedAt: approvals.usedAt })
            .from(approvals)
            .where(eq(approvals.id, found.id))
            .limit(1);
          if (current?.usedAt) {
            return {
              ok: false,
              reason: "used",
              approvalId: found.id,
              actionId: found.actionId,
              customerId: found.customerId,
            };
          }
          return { ok: false, reason: "expired" };
        }
        const [action] = await tx
          .update(actions)
          .set({ status: "approved", updatedAt: now })
          .where(and(eq(actions.id, used.actionId), eq(actions.status, "awaiting_approval")))
          .returning();
        if (!action) {
          throw new Refused("no_longer_waiting");
        }
        // The page showed one action. Release it only if it is still exactly that action.
        if (actionDigest(action.kind, action.payload) !== used.actionDigest) {
          throw new Refused("changed");
        }
        return {
          ok: true,
          approvalId: used.id,
          actionId: action.id,
          customerId: found.customerId,
        };
      });
    } catch (error) {
      if (error instanceof Refused) {
        // The transaction rolled back, so the link is not used up.
        return { ok: false, reason: error.reason } as RedeemResult;
      }
      throw error;
    }
  }

  /** Whether this link has been used, read in the caller's transaction. */
  private async linkUsed(tx: Tx, approvalId: string): Promise<boolean> {
    const [row] = await tx
      .select({ usedAt: approvals.usedAt })
      .from(approvals)
      .where(eq(approvals.id, approvalId))
      .limit(1);
    return row?.usedAt !== null && row?.usedAt !== undefined;
  }

  /**
   * Looks an approval up by its token, with the kind and status of the action it releases. The
   * customer is not known yet, so this is a system read.
   */
  private async find(token: string) {
    if (!/^[A-Za-z0-9_-]{20,100}$/.test(token)) {
      return undefined;
    }
    const [row] = await systemRun(this.deps.db, (tx) =>
      tx
        .select({
          id: approvals.id,
          customerId: approvals.customerId,
          actionId: approvals.actionId,
          summary: approvals.summary,
          expiresAt: approvals.expiresAt,
          usedAt: approvals.usedAt,
          kind: actions.kind,
          actionStatus: actions.status,
        })
        .from(approvals)
        .leftJoin(
          actions,
          and(eq(actions.id, approvals.actionId), eq(actions.customerId, approvals.customerId)),
        )
        .where(eq(approvals.tokenHash, sha256Hex(token)))
        .limit(1),
    );
    return row;
  }
}

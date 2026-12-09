import { errorLogFields, toAppError } from "../../errors/appError.ts";
import { logWarn } from "../../evlog.ts";
import type { SpecialistId, SpecialistOutcome } from "./orchestratorTypes.ts";

export async function pumpSpecialistCompletions(args: {
  readonly pending: ReadonlyMap<SpecialistId, Promise<SpecialistOutcome>>;
  readonly onOutcome: (outcome: SpecialistOutcome) => Promise<void>;
  readonly shouldContinue: () => boolean;
  readonly maxInFlight?: number;
}) {
  const completed: SpecialistOutcome[] = [];
  let notifyCompletion: (() => void) | undefined;

  for (const [specialist, promise] of args.pending.entries()) {
    void promise
      .then((outcome) => {
        completed.push(outcome);
        const notify = notifyCompletion;
        notifyCompletion = undefined;
        notify?.();
      })
      .catch((error: unknown) => {
        const appError = toAppError(error, {
          domain: "review",
          kind: "specialist_promise_rejected",
        });
        logWarn("review_specialist_promise_rejected", {
          specialist,
          ...errorLogFields(appError),
        });
        completed.push({
          kind: "error",
          specialist,
          error: appError,
          durationMs: 0,
        });
        const notify = notifyCompletion;
        notifyCompletion = undefined;
        notify?.();
      });
  }

  async function takeCompleted() {
    while (true) {
      const outcome = completed.shift();
      if (outcome !== undefined)
        return ((pinnedReturn: SpecialistOutcome | Promise<SpecialistOutcome>) => pinnedReturn)(
          outcome,
        );
      await new Promise<void>((resolve) => {
        notifyCompletion = resolve;
      });
    }
  }

  const outcomes: SpecialistOutcome[] = [];
  const maxInFlight = args.maxInFlight ?? 1;

  async function handleOutcome(outcome: SpecialistOutcome) {
    try {
      await args.onOutcome(outcome);
    } catch (error) {
      const appError = toAppError(error, {
        domain: "review",
        kind: "orchestrator_outcome_handler_failed",
        context: { specialist: outcome.specialist, outcomeKind: outcome.kind },
      });
      logWarn("review_specialist_outcome_handler_failed", {
        specialist: outcome.specialist,
        outcomeKind: outcome.kind,
        durationMs: outcome.durationMs,
        ...errorLogFields(appError),
      });
    }
  }

  if (maxInFlight <= 1) {
    let consumeOutcomes = true;
    while (outcomes.length < args.pending.size) {
      const outcome = await takeCompleted();
      outcomes.push(outcome);
      if (consumeOutcomes && !args.shouldContinue()) consumeOutcomes = false;
      if (!consumeOutcomes) continue;
      await handleOutcome(outcome);
    }
  } else {
    let launching = true;
    const slots: Promise<void>[] = [];
    const launch = (outcome: SpecialistOutcome) => {
      const job = handleOutcome(outcome).finally(() => {
        const index = slots.indexOf(job);
        if (index >= 0) void slots.splice(index, 1);
      });
      slots.push(job);
    };
    while (outcomes.length < args.pending.size) {
      const outcome = await takeCompleted();
      outcomes.push(outcome);
      if (!launching) continue;
      if (!args.shouldContinue()) {
        launching = false;
        continue;
      }
      if (slots.length >= maxInFlight) {
        await Promise.race(slots);
        if (!args.shouldContinue()) {
          launching = false;
          continue;
        }
      }
      launch(outcome);
    }
    await Promise.all(slots);
  }

  return ((pinnedReturn: SpecialistOutcome[] | Promise<SpecialistOutcome[]>) => pinnedReturn)(
    outcomes,
  );
}

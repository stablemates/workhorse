import { memo } from "react";
import { attemptTiming } from "../../src/attempt-timing.js";
import type { AttemptHistory } from "../../src/protocol.js";

export const AttemptWaterfall = memo(function AttemptWaterfall({
  attempts,
  fast,
}: {
  attempts: AttemptHistory["attempts"];
  fast: boolean;
}) {
  const { total, rows } = attemptTiming(attempts);
  return (
    <div className="attempt-waterfall">
      {total && (
        <>
          <p>
            The scale covers only the attempts shown. Elapsed time runs from the recorded start
            until Workhorse closed the attempt. It can include waits and recovery time. Gaps do not
            prove a retry delay.
            {fast && " A fast attempt can show only the time since its last claim."}
          </p>
          <div className="attempt-scale">
            <strong>First start +0 s</strong>
            <span>Last finish +{total}</span>
          </div>
        </>
      )}
      {attempts.map((attempt, index) => {
        const timing = rows[index];
        return (
          <details key={index}>
            <summary>
              Attempt {attempt.attempt} ·{" "}
              {attempt.outcome === "retry"
                ? "Retry scheduled"
                : attempt.outcome.replaceAll("_", " ")}
              {timing ? (
                <>
                  <span className="attempt-values">
                    <span>Start +{timing.offset}</span>
                    <span>{timing.elapsed} elapsed</span>
                  </span>
                  <svg aria-hidden="true" focusable="false" width="100%" height="10">
                    <line x1="0%" x2="100%" y1="5" y2="5" />
                    <line x1={timing.left} x2={timing.right} y1="5" y2="5" />
                  </svg>
                </>
              ) : (
                <span className="attempt-values">Timing unavailable: finish precedes start.</span>
              )}
            </summary>
            <dl>
              <dt>Started</dt>
              <dd>
                <time dateTime={attempt.startedAt}>{attempt.startedAt}</time>
              </dd>
              <dt>Claimed</dt>
              <dd>
                <time dateTime={attempt.claimedAt}>{attempt.claimedAt}</time>
              </dd>
              <dt>Finished</dt>
              <dd>
                <time dateTime={attempt.finishedAt}>{attempt.finishedAt}</time>
              </dd>
            </dl>
          </details>
        );
      })}
    </div>
  );
});

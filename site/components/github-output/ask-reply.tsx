import * as stylex from "@stylexjs/stylex";
import { GhComment, GhLabel } from "@/components/github-output/primitives";
import { sx } from "@/lib/ui";

const styles = stylex.create({
  body: {
    display: "flex",
    flexDirection: "column",
    gap: "var(--spacing-related)",
    fontSize: "var(--text-label)",
    lineHeight: "var(--leading-mock)",
  },
  question: {
    color: "var(--color-text-secondary)",
  },
  answer: {
    marginTop: "var(--spacing-inline)",
    color: "var(--color-text-secondary)",
  },
  strong: {
    fontWeight: 600,
  },
  text: {
    color: "var(--color-text)",
  },
});

export function AskReplyMock() {
  return (
    <GhComment surface="Pull request conversation reply" frame="window">
      <div className={sx(styles.body)}>
        <p className={sx(styles.question)}>
          <span className={sx(styles.strong, styles.text)}>Question:</span> Why is the retry wrapper
          needed around the webhook dispatcher?
        </p>
        <div>
          <GhLabel>Answer:</GhLabel>
          <p className={sx(styles.answer)}>
            Transient GitHub 502s were dropping webhook deliveries before durable intake completed.
            The retry wrapper keeps the delivery alive long enough for the Postgres write and
            acknowledgement reaction to finish, then the worker picks up the agent work item.
          </p>
          <p className={sx(styles.answer)}>
            Without it, a delivery that failed on the first attempt was gone for good. GitHub does
            not redeliver on its own, so the pull request stayed quiet even though the webhook had
            been accepted.
          </p>
        </div>
      </div>
    </GhComment>
  );
}

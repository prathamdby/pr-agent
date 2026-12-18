import { GhPill } from "@/components/github-output/primitives";
import { ReviewSummaryMock } from "@/components/github-output/review-summary";
import { CheckCircle, XCircle } from "@/components/icons";
import { ScrollArea } from "@/components/scroll-area";

type DiffLine = {
  readonly before: number | null;
  readonly after: number | null;
  readonly code: string;
};

const FILE = "src/webhooks/intake.ts";

const REVIEWED = { from: 148, to: 152 } as const;

const LINES: readonly DiffLine[] = [
  { before: 144, after: 144, code: "export async function intake(req: Request) {" },
  { before: 145, after: 145, code: "  const delivery = await verify(req);" },
  { before: 146, after: 146, code: "  const id = delivery.id;" },
  { before: 147, after: 147, code: "" },
  { before: 148, after: null, code: "  await dispatch(toWorkItem(delivery));" },
  { before: 149, after: null, code: "  await ack(id);" },
  { before: null, after: 148, code: "  const item = toWorkItem(delivery);" },
  { before: null, after: 149, code: "  void withRetry(() => dispatch(item), {" },
  { before: null, after: 150, code: "    attempts: 3," },
  { before: null, after: 151, code: "  });" },
  { before: null, after: 152, code: "  await ack(id);" },
  { before: 150, after: 153, code: "  return accepted();" },
  { before: 151, after: 154, code: "}" },
];

const ADDED = LINES.filter((line) => line.before === null).length;
const REMOVED = LINES.filter((line) => line.after === null).length;

function reviewed(line: DiffLine) {
  return line.after !== null && line.after >= REVIEWED.from && line.after <= REVIEWED.to;
}

function Row({ line }: { readonly line: DiffLine }) {
  const sign = line.before === null ? "+" : line.after === null ? "−" : " ";
  const tone =
    line.before === null
      ? "bg-success-soft"
      : line.after === null
        ? "bg-danger-soft text-text-secondary"
        : "";
  const signTone = line.before === null ? "text-success" : line.after === null ? "text-danger" : "";
  return (
    <div className={`flex ${tone}`}>
      <span className={`w-1 shrink-0 ${reviewed(line) ? "bg-accent-solid" : ""}`} />
      <span className="tabular w-10 shrink-0 pr-inline text-right text-text-tertiary">
        {line.before ?? ""}
      </span>
      <span className="tabular w-10 shrink-0 pr-inline text-right text-text-tertiary">
        {line.after ?? ""}
      </span>
      <span className={`w-6 shrink-0 text-center ${signTone}`}>{sign}</span>
      <code className="pr-inset-sm whitespace-pre">{line.code}</code>
    </div>
  );
}

function PaneHeader({ title, detail }: { readonly title: string; readonly detail: string }) {
  return (
    <div className="flex h-11 items-center gap-related border-b border-line bg-surface-raised px-inset-sm text-label">
      <span className="font-medium text-text">{title}</span>
      <span className="min-w-0 truncate font-mono text-meta text-text-tertiary">{detail}</span>
    </div>
  );
}

function Source() {
  const after = LINES.findIndex((line) => line.after === REVIEWED.to) + 1;
  return (
    <div className="min-w-0">
      <PaneHeader title="Files changed" detail={FILE} />
      <div className="flex items-center justify-between gap-related border-b border-line px-inset-sm py-inline font-mono text-meta">
        <span className="truncate text-text-secondary">{FILE}</span>
        <span className="tabular shrink-0">
          <span className="text-success">+{ADDED}</span>{" "}
          <span className="text-danger">−{REMOVED}</span>
        </span>
      </div>
      <ScrollArea axis="x" viewportClassName="py-inline font-mono text-meta leading-mock">
        <div className="min-w-max">
          {LINES.slice(0, after).map((line) => (
            <Row key={`${line.before}-${line.after}`} line={line} />
          ))}
          <div className="my-inline mr-inset-sm ml-inset-xl flex items-start gap-inline rounded-sm bg-surface px-related py-inline shadow-soft">
            <img
              src="/logo.png"
              alt=""
              width={20}
              height={20}
              className="size-5 shrink-0 rounded-xs outline-none"
            />
            <div className="min-w-0 font-sans text-xs">
              <p className="flex flex-wrap items-center gap-inline">
                <span className="font-semibold text-text">pr-agent</span>
                <GhPill tone="danger">P1 · c4</GhPill>
                <span className="text-text-tertiary">
                  lines {REVIEWED.from}–{REVIEWED.to}
                </span>
              </p>
              <p className="mt-hair font-medium text-text">
                Webhook ack can race the durable write
              </p>
            </div>
          </div>
          {LINES.slice(after).map((line) => (
            <Row key={`${line.before}-${line.after}`} line={line} />
          ))}
        </div>
      </ScrollArea>
    </div>
  );
}

function Result() {
  return (
    <div className="min-w-0 border-t-2 border-accent-solid lg:border-t-0 lg:border-l-2">
      <PaneHeader title="Conversation" detail="github.com/acme/api/pull/284" />
      <div className="space-y-related p-inset-sm">
        <ReviewSummaryMock compact />
        <div className="overflow-hidden rounded-sm text-xs leading-mock shadow-ring">
          <div className="flex items-center gap-inline border-b border-line bg-surface-raised px-related py-inline">
            <XCircle className="size-4 shrink-0 text-danger" />
            <p className="font-medium text-text">Some checks were not successful</p>
            <span className="ml-auto hidden text-text-tertiary sm:inline">
              1 failing, 1 successful
            </span>
          </div>
          <ul className="divide-y divide-line">
            <li className="flex items-center gap-inline px-related py-inline">
              <XCircle className="size-3.5 shrink-0 text-danger" />
              <span className="font-medium text-text">PR Agent Review</span>
              <span className="truncate text-text-tertiary">Failing after 2m. One P1 finding.</span>
            </li>
            <li className="flex items-center gap-inline px-related py-inline">
              <CheckCircle className="size-3.5 shrink-0 text-success" />
              <span className="font-medium text-text">ci / test</span>
              <span className="truncate text-text-tertiary">Successful in 4m</span>
            </li>
          </ul>
        </div>
      </div>
    </div>
  );
}

export function ReviewPair() {
  return (
    <div
      className="window grid grid-cols-1 overflow-hidden text-text lg:grid-cols-2"
      aria-hidden="true"
    >
      <Source />
      <Result />
    </div>
  );
}

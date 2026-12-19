import type { ReactNode } from "react";
import { ChevronRight, Info } from "@/components/icons";
import { ScrollArea } from "@/components/scroll-area";
import { TruncatedText } from "@/components/truncated-text";

type Frame = "inline" | "window";

type GhCommentProps = {
  readonly surface: string;
  readonly frame?: Frame;
  readonly children: ReactNode;
};

export function GhComment({ surface, frame = "inline", children }: GhCommentProps) {
  const chassis = frame === "window" ? "window" : "rounded-sm bg-surface shadow-soft";
  return (
    <article className={`overflow-hidden text-xs leading-mock text-text ${chassis}`}>
      <header className="flex items-center gap-inline border-b border-line bg-surface-raised px-related py-inline">
        <img
          src="/logo.png"
          alt=""
          width={20}
          height={20}
          className="size-5 shrink-0 rounded-xs outline-none"
        />
        <TruncatedText as="p" className="min-w-0 truncate">
          <span className="font-semibold">pr-agent</span>{" "}
          <span className="rounded-xs px-hair py-0 text-badge font-medium text-text-secondary shadow-ring">
            bot
          </span>{" "}
          <span className="text-text-secondary">commented just now</span>
        </TruncatedText>
        <span className="ml-auto hidden shrink-0 text-meta text-text-tertiary sm:inline">
          {surface}
        </span>
      </header>
      <div className="space-y-related px-inset-sm py-related">{children}</div>
    </article>
  );
}

export function GhTitle({ children }: { readonly children: ReactNode }) {
  return (
    <p className="border-b border-line pb-inline text-sm font-semibold text-text">{children}</p>
  );
}

export function GhNote({ children }: { readonly children: ReactNode }) {
  return (
    <div className="border-l-[3px] border-accent-solid py-hair pl-related text-text-secondary">
      <p className="mb-hair inline-flex items-center gap-hair font-medium text-accent-text">
        <Info className="size-3.5" />
        Note
      </p>
      <div>{children}</div>
    </div>
  );
}

export function GhCode({ children }: { readonly children: ReactNode }) {
  return (
    <code className="rounded-xs bg-surface-raised px-hair py-0 font-mono text-meta text-text">
      {children}
    </code>
  );
}

export function GhLabel({ children }: { readonly children: ReactNode }) {
  return <p className="font-semibold text-text">{children}</p>;
}

type KvRow = {
  readonly label: ReactNode;
  readonly value: ReactNode;
};

export function GhKvTable({ rows }: { readonly rows: readonly KvRow[] }) {
  return (
    <table className="w-full border-collapse text-left">
      <tbody>
        {rows.map((row, index) => (
          <tr key={index} className="border-b border-line align-top last:border-b-0">
            <th scope="row" className="w-24 py-inline pr-related font-semibold text-text sm:w-28">
              {row.label}
            </th>
            <td className="py-inline text-text-secondary">{row.value}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}

export function GhDetails({
  summary,
  children,
}: {
  readonly summary: string;
  readonly children: ReactNode;
}) {
  return (
    <details className="disclosure group">
      <summary className="hit-area inline-flex items-center gap-hair text-text-secondary">
        <ChevronRight className="size-3.5 transition-transform duration-200 ease-out-quart group-open:rotate-90 motion-reduce:transition-none" />
        {summary}
      </summary>
      <div className="mt-inline text-text-secondary">{children}</div>
    </details>
  );
}

type Tone = "success" | "danger" | "warning" | "neutral" | "accent";

const TONES: Record<Tone, string> = {
  success: "bg-success-soft text-success",
  danger: "bg-danger-soft text-danger",
  warning: "bg-warning-soft text-warning",
  neutral: "bg-surface-raised text-text-secondary shadow-ring",
  accent: "bg-accent-soft text-accent-text",
};

export function GhPill({ tone, children }: { readonly tone: Tone; readonly children: ReactNode }) {
  return (
    <span
      className={`inline-flex h-5 items-center gap-hair rounded-full px-inline text-meta font-medium whitespace-nowrap ${TONES[tone]}`}
    >
      {children}
    </span>
  );
}

export function GhPre({ children }: { readonly children: string }) {
  return (
    <ScrollArea
      axis="x"
      as="pre"
      viewportClassName="rounded-xs bg-surface-raised p-related pb-group font-mono text-meta leading-mock text-text"
    >
      <code>{children}</code>
    </ScrollArea>
  );
}

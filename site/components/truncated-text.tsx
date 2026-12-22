import type { ReactNode } from "react";

type TruncatedTag = "span" | "p" | "code";

type TruncatedTextProps = {
  readonly as?: TruncatedTag;
  readonly className?: string;
  readonly children: ReactNode;
};

export function TruncatedText({ as = "span", className, children }: TruncatedTextProps) {
  const Tag = as;
  return (
    <Tag data-truncated-text="" className={className}>
      {children}
    </Tag>
  );
}

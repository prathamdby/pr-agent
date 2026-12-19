import { useRef, type ReactNode } from "react";

type TruncatedTag = "span" | "p" | "code";

type TruncatedTextProps = {
  readonly as?: TruncatedTag;
  readonly className?: string;
  readonly children: ReactNode;
};

export function TruncatedText({ as = "span", className, children }: TruncatedTextProps) {
  const ref = useRef<HTMLElement | null>(null);

  const syncTitle = () => {
    const node = ref.current;
    if (node === null) return;
    if (node.scrollWidth > node.clientWidth) {
      node.title = (node.textContent ?? "").replace(/\s+/g, " ").trim();
    } else {
      node.removeAttribute("title");
    }
  };

  const clearTitle = () => {
    ref.current?.removeAttribute("title");
  };

  const Tag = as;
  return (
    <Tag
      ref={(node) => {
        ref.current = node;
      }}
      className={className}
      onPointerEnter={syncTitle}
      onPointerLeave={clearTitle}
      onFocus={syncTitle}
      onBlur={clearTitle}
    >
      {children}
    </Tag>
  );
}

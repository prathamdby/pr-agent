import { useEffect, useRef, type HTMLAttributes, type ReactNode } from "react";
import { registerScrollArea, type ScrollAxis } from "@/lib/scroll-bar-manager";

type ScrollAreaProps = {
  readonly axis?: ScrollAxis;
  readonly as?: "div" | "pre";
  readonly className?: string;
  readonly viewportClassName?: string;
  readonly viewportProps?: HTMLAttributes<HTMLElement>;
  readonly children: ReactNode;
};

export function ScrollArea({
  axis = "y",
  as = "div",
  className = "",
  viewportClassName = "",
  viewportProps,
  children,
}: ScrollAreaProps) {
  const viewportRef = useRef<HTMLElement | null>(null);
  const barRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const viewport = viewportRef.current;
    const barEl = barRef.current;
    const thumbEl = thumbRef.current;
    if (viewport === null || barEl === null || thumbEl === null) {
      return undefined;
    }
    return registerScrollArea({
      axis,
      target: viewport,
      barEl,
      thumbEl,
    });
  }, [axis]);

  const overflowClass = axis === "y" ? "overflow-y-auto" : "overflow-x-auto";
  const mergedViewportClass = `scroll-area-viewport ${overflowClass} ${viewportClassName}`.trim();

  return (
    <div className={`scroll-area ${className}`.trim()}>
      {as === "pre" ? (
        <pre
          ref={(node) => {
            viewportRef.current = node;
          }}
          {...viewportProps}
          className={mergedViewportClass}
        >
          {children}
        </pre>
      ) : (
        <div
          ref={(node) => {
            viewportRef.current = node;
          }}
          {...viewportProps}
          className={mergedViewportClass}
        >
          {children}
        </div>
      )}
      <div ref={barRef} aria-hidden="true" className="scroll-bar" data-axis={axis}>
        <div className="scroll-bar-track" />
        <div ref={thumbRef} className="scroll-bar-thumb" />
      </div>
    </div>
  );
}

export function DocumentScrollBar() {
  const barRef = useRef<HTMLDivElement>(null);
  const thumbRef = useRef<HTMLDivElement>(null);

  useEffect(() => {
    const barEl = barRef.current;
    const thumbEl = thumbRef.current;
    if (barEl === null || thumbEl === null) {
      return undefined;
    }
    return registerScrollArea({
      axis: "y",
      target: "document",
      barEl,
      thumbEl,
    });
  }, []);

  return (
    <div ref={barRef} aria-hidden="true" className="scroll-bar scroll-bar-document" data-axis="y">
      <div className="scroll-bar-track" />
      <div ref={thumbRef} className="scroll-bar-thumb" />
    </div>
  );
}

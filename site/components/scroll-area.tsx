import { useEffect, useRef, type ReactNode } from "react";
import * as stylex from "@stylexjs/stylex";
import { registerScrollArea, type ScrollAxis } from "@/lib/scroll-bar-manager";
import { cx, sx } from "@/lib/ui";

const styles = stylex.create({
  overflowX: {
    overflowX: "auto",
  },
  overflowY: {
    overflowY: "auto",
  },
});

type ScrollAreaProps = {
  readonly axis?: ScrollAxis;
  readonly as?: "div" | "pre";
  readonly viewportClassName?: string;
  readonly children: ReactNode;
};

export function ScrollArea({
  axis = "x",
  as = "div",
  viewportClassName = "",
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

  const overflowClass = sx(axis === "y" ? styles.overflowY : styles.overflowX);
  const mergedViewportClass = cx("scroll-area-viewport", overflowClass, viewportClassName);

  return (
    <div className="scroll-area">
      {as === "pre" ? (
        <pre
          ref={(node) => {
            viewportRef.current = node;
          }}
          className={mergedViewportClass}
        >
          {children}
        </pre>
      ) : (
        <div
          ref={(node) => {
            viewportRef.current = node;
          }}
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

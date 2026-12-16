import { HugeiconsIcon, type IconSvgElement } from "@hugeicons/react";

type IconProps = {
  readonly className?: string;
};

export function fromGlyph(glyph: IconSvgElement) {
  return function Icon({ className }: IconProps) {
    return (
      <HugeiconsIcon
        icon={glyph}
        strokeWidth={1.5}
        color="currentColor"
        className={className}
        aria-hidden="true"
        focusable="false"
      />
    );
  };
}

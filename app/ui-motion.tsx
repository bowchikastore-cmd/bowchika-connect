import { useRef, type ButtonHTMLAttributes, type PointerEvent } from "react";

// Opt in only selected non-destructive surfaces, without moving their hit targets.
const hoverMotion = (event: PointerEvent<HTMLElement>) =>
  event.pointerType === "mouse" &&
  window.matchMedia("(hover: hover) and (pointer: fine) and (prefers-reduced-motion: no-preference)").matches;
const clamp = (number: number, max: number) => Math.max(-max, Math.min(max, number));

export function magneticMove(event: PointerEvent<HTMLElement>) {
  if (!hoverMotion(event)) return;
  const rect = event.currentTarget.getBoundingClientRect();
  event.currentTarget.style.setProperty("--bc-magnet-x", clamp((event.clientX - rect.left - rect.width / 2) * .06, 2) + "px");
  event.currentTarget.style.setProperty("--bc-magnet-y", clamp((event.clientY - rect.top - rect.height / 2) * .06, 2) + "px");
}
export function velocityTilt(event: PointerEvent<HTMLElement>) {
  if (!hoverMotion(event)) return;
  event.currentTarget.style.setProperty("--bc-tilt-x", clamp(-event.movementY * .09, 1.5) + "deg");
  event.currentTarget.style.setProperty("--bc-tilt-y", clamp(event.movementX * .09, 1.5) + "deg");
}
export function resetMotion(event: PointerEvent<HTMLElement>) {
  for (const key of ["--bc-magnet-x", "--bc-magnet-y", "--bc-tilt-x", "--bc-tilt-y"]) {
    event.currentTarget.style.removeProperty(key);
  }
}

export const HOLD_CONFIRM_MS = 900;
export function isCompletedHold(start: number, end: number, inside: boolean) {
  return inside && Number.isFinite(start) && Number.isFinite(end) && end - start >= HOLD_CONFIRM_MS;
}

type ConfirmProps = Pick<ButtonHTMLAttributes<HTMLButtonElement>, "className" | "disabled" | "children">;

// Adds friction to the existing confirmation dialog, not authorization.
// Keyboard and assistive-technology activation remain native.
export const MOTION_PROPS = {
  onPointerMove: velocityTilt,
  onPointerLeave: resetMotion,
} as const;

export const MAGNETIC_PROPS = {
  onPointerMove: magneticMove,
  onPointerLeave: resetMotion,
} as const;

export function HoldConfirmButton({ className = "", disabled, children }: ConfirmProps) {
  const hold = useRef<{ id: number; start: number } | null>(null);
  const accepted = useRef(false);
  const reset = (button: HTMLButtonElement) => {
    hold.current = null;
    button.removeAttribute("data-holding");
  };
  return (
    <button
      type="submit"
      className={className + " bc-hold-confirm"}
      disabled={disabled}
      aria-describedby="bc-hold-help"
      onPointerDown={(event) => {
        accepted.current = false;
        if (disabled || !event.isPrimary || event.button !== 0) return;
        hold.current = { id: event.pointerId, start: performance.now() };
        event.currentTarget.setAttribute("data-holding", "true");
      }}
      onPointerUp={(event) => {
        const current = hold.current;
        const rect = event.currentTarget.getBoundingClientRect();
        const inside = event.clientX >= rect.left && event.clientX <= rect.right &&
          event.clientY >= rect.top && event.clientY <= rect.bottom;
        accepted.current = !!current && current.id === event.pointerId &&
          isCompletedHold(current.start, performance.now(), inside);
        reset(event.currentTarget);
      }}
      onPointerMove={(event) => {
        if (!hold.current) return;
        const rect = event.currentTarget.getBoundingClientRect();
        if (event.clientX < rect.left || event.clientX > rect.right || event.clientY < rect.top || event.clientY > rect.bottom) {
          accepted.current = false;
          reset(event.currentTarget);
        }
      }}
      onPointerCancel={(event) => { accepted.current = false; reset(event.currentTarget); }}
      onPointerLeave={(event) => { if (hold.current) { accepted.current = false; reset(event.currentTarget); } }}
      onContextMenu={(event) => { if (hold.current) event.preventDefault(); }}
      onBlur={(event) => { accepted.current = false; reset(event.currentTarget); }}
      onClick={(event) => {
        if (disabled || (event.detail !== 0 && !accepted.current)) event.preventDefault();
        accepted.current = false;
        reset(event.currentTarget);
      }}
    >
      <span>{children}</span>
    </button>
  );
}

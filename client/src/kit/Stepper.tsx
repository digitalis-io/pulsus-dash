/** Stub (plan #411 §3.2). */
export interface StepperProps {
  label: string;
  value: number | null;
  placeholder: number;
  step: number;
  min: number;
  max: number;
  error: string | null;
  isDisabled?: boolean;
  onCommit: (v: number | null | 'invalid', o: { typing: boolean }) => void;
}
export function Stepper(_p: StepperProps) {
  return null;
}

/** Stub (plan #411 §3.2). */
export interface SliderProps {
  label: string;
  value: number | null;
  min: number;
  max: number;
  step: number;
  isDisabled?: boolean;
  onChange: (v: number) => void;
}
export function Slider(_p: SliderProps) {
  return null;
}

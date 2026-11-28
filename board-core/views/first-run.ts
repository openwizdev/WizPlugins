import { unavailable, type Input, type View } from "../view.ts";

export interface FirstRun {
  readonly elapsed: number;
  readonly marks: readonly number[];
}

export function readFirstRun(_stateDir: string, _now: number): Input<FirstRun> {
  return unavailable("The timing file could not be read.");
}

export const firstRunView: View<FirstRun> = {
  id: "first-run",
  label: "First run",
  render: () => "",
};

/** How a spawned process ended and what it printed, as the verify scripts collect it. */
export interface ChildRun {
  /** The exit code, or null when a signal ended the process. */
  code: number | null;
  /** The signal that ended it, or null when it exited by itself. */
  signal: NodeJS.Signals | null;
  stdout: string;
  stderr: string;
}

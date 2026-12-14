/** Types for the parts of preship-process.mjs that TypeScript files import. */
export declare function killTree(
  pid: number,
  deps?: {
    platform?: string;
    run?: (command: string, args: string[], options?: object) => unknown;
    alive?: (pid: number) => boolean;
    kill?: (pid: number, signal: string) => void;
    processes?: () => Map<number, { ppid: number; t: number }>;
  }
): void;

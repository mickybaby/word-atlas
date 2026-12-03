import type { IncomingMessage, ServerResponse } from "node:http";

export function createLibrary(options: {
  root: string;
  base?: string;
  env?: NodeJS.ProcessEnv;
  production?: boolean;
}): {
  start: () => unknown;
  stop: () => Promise<void>;
  middleware: (
    req: IncomingMessage,
    res: ServerResponse,
    next: () => void,
  ) => void;
};

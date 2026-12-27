// The hook A's server uses to mount B's routes (/api/signin/*, /api/agy/*). A defines the same names in types.ts;
// integration keeps one copy.
import type { IncomingMessage, ServerResponse } from "node:http";

export type Handler = (ctx: {
  req: IncomingMessage;
  res: ServerResponse;
  user: { id: number; name: string };
  params: string[];
  body(): Promise<any>;
  json(status: number, obj: unknown): void;
  db: unknown;
}) => Promise<void> | void;

export interface ExtRouter {
  get(path: RegExp, h: Handler): void;
  post(path: RegExp, h: Handler): void;
}

export interface ExtDeps {
  db: any;
  config: { home: string; cdpBase: number; display: string };
  accounts: {
    check(id: number): Promise<unknown>;
    brandOf(id: number): number | null;
    userCanUseBrand(userId: number, brandId: number): boolean;
  };
}

export interface CloudExt {
  registerRoutes(r: ExtRouter, deps: ExtDeps): void;
  agyEnv(userId: number): Record<string, string>;
  agyStatus(userId: number): Promise<{ signedIn: boolean; email: string | null }>;
  ensureChrome(accountId: number): Promise<{ cdpPort: number }>;
}

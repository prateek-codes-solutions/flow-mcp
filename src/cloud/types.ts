// UGC Ad Maker Cloud: the contract between the server core (A) and the Chrome / sign-in / agy extension (B, which fills
// in src/cloud/routes-ext.ts). B imports only from here, ./config.js and ./db.js.
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Config } from "./config.js";
import type { Db } from "./db.js";

// Thrown anywhere in a route: answered as {error: message} with this status. Messages are for a non-technical user.
export class HttpError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

export interface User {
  id: number;
  name: string;
  login?: string; // set when they sign in with an ID and password
  admin?: true;
}

export interface HandlerCtx {
  req: IncomingMessage;
  res: ServerResponse;
  user: User;
  // The regex's capture groups, in order.
  params: string[];
  // The JSON body (an object; 400 otherwise). Read it at most once.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  body(): Promise<any>;
  json(status: number, obj: unknown): void;
  db: Db;
}

export type Handler = (ctx: HandlerCtx) => Promise<void> | void;

// Ext routes are always authenticated: A checks the session cookie and the x-ugc header (non-GET) before calling them.
// Paths are matched against the URL path only (no query string), and only after A's own routes.
export interface ExtRouter {
  get(path: RegExp, h: Handler): void;
  post(path: RegExp, h: Handler): void;
}

export interface AccountView {
  id: number;
  brandId: number;
  label: string;
  position: number;
  signedIn: boolean;
  credits: number | null;
  checked: number | null;
  message: string | null;
  busy: boolean;
}

export interface AccountsApi {
  get(accountId: number): AccountView | null;
  // The account only if its brand is assigned to this user; null means answer 404.
  forUser(userId: number, accountId: number): AccountView | null;
  // flow_status through the account's flow-mcp worker; stores and returns signed-in state (and credits when known).
  check(accountId: number): Promise<AccountView>;
  // The account's flow-mcp environment: FLOW_MCP_HOME (Chrome profile in FLOW_MCP_HOME/chrome-profile),
  // FLOW_MCP_CDP_PORT, FLOW_MCP_PORT, FLOW_MCP_OUTPUT, DISPLAY. Chrome started by B must use the same profile and port.
  env(accountId: number): Record<string, string>;
  isBusy(accountId: number): boolean;
  inUse(accountId: number): boolean; // an ad or a credit reading is using it
  // The account's brand id, or null when there is no such account.
  brandOf(accountId: number): number | null;
  userCanUseBrand(userId: number, brandId: number): boolean;
}

export interface CloudExt {
  registerRoutes(r: ExtRouter, deps: { db: Db; config: Config; accounts: AccountsApi }): void;
  // Environment laid over process.env when A runs agy for this user (HOME, USERPROFILE, ...).
  agyEnv(userId: number): Record<string, string>;
  agyStatus(userId: number): Promise<{ signedIn: boolean; email: string | null; shared?: boolean }>;
  // Makes sure the account's Chrome is running on its CDP port. A calls it before every use of an account; if it throws,
  // A logs it and goes on (flow-mcp then launches Chrome itself).
  // done: accounts of the same ad that are not needed right now; a small machine may close their Chrome.
  ensureChrome(accountId: number, done?: number[]): Promise<{ cdpPort: number }>;
}

import type { IncomingMessage, ServerResponse } from "node:http";
import type { Readable } from "node:stream";

type Asset = { kind: string; location: string; path: string; service?: boolean };
type Policy = { owner: string; groups: string[] };
type Authorizer = {
  authorizeAsset(request: IncomingMessage, policy: Policy, target: string): Promise<unknown>;
};
type ImageryLinks = {
  link(object: Asset, user: string, target: string, policy: Policy, preview?: Asset): string;
  rewrite(items: { id?: string; assets?: Record<string, { href?: string; type?: string; roles?: string[] }> }[],
    user: string, target: string, policy: Policy, onUnmatchedImagery?: (item: { id?: string }) => void): number;
  supportsGeoportal(target: string, owner: string): boolean;
  handle(request: IncomingMessage, response: ServerResponse, path: string): Promise<boolean>;
};
export function createImageryLinks(options: {
  origin: string;
  sources: {
    enabled: boolean;
    privateAsset(href: string, user: string, target: string): Asset | null | undefined;
    openAsset(object: Asset, user: string, target: string, range: string | undefined, head: boolean): Promise<{
      size: number; etag?: string; range?: false | { start: number; end: number }; body?: Readable;
    }>;
  };
  identity?: Authorizer;
  bridge?: Authorizer & { config?: { organizationId: string }; linkBase(target: string): string | null; path(path: string): string | null };
  targetOrigin(target: string): string | null;
  file?: string;
  secret?: Buffer;
}): Promise<ImageryLinks | null>;

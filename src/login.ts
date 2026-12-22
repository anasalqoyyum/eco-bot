import { randomBytes } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createInterface } from "node:readline";
import {
  discoverOAuthServerInfo,
  exchangeAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/client";
import type { Token } from "./state.ts";

const SCOPE = "orchestration:read orchestration:operate";
const CALLBACK_PATH = "/callback";

export interface Approval {
  readonly code: string;
  readonly iss: string | undefined;
}

/** Reads the address T3 Code redirected to. Throws when it does not belong to this sign-in. */
export function readRedirect(address: string, expectedState: string): Approval {
  let params: URLSearchParams;
  try {
    params = new URL(address.trim()).searchParams;
  } catch {
    throw new Error("That is not a URL. Paste the whole address from the browser.");
  }
  if (params.get("state") !== expectedState) {
    throw new Error("That address belongs to another sign-in. Use the link printed above.");
  }
  const error = params.get("error");
  if (error) throw new SignInRefused(params.get("error_description") ?? error);
  const code = params.get("code");
  if (!code) throw new Error("That address has no code. Approve the sign-in first.");
  return { code, iss: params.get("iss") ?? undefined };
}

export class SignInRefused extends Error {}

export interface LoginOptions {
  readonly mcpUrl: string;
  readonly input: NodeJS.ReadableStream;
  readonly print: (line: string) => void;
}

export async function login({ mcpUrl, input, print }: LoginOptions): Promise<Token> {
  const state = randomBytes(24).toString("base64url");
  const approval = Promise.withResolvers<Approval>();
  const accept = (address: string): string | undefined => {
    try {
      approval.resolve(readRedirect(address, state));
      return undefined;
    } catch (error) {
      if (error instanceof SignInRefused) approval.reject(error);
      return (error as Error).message;
    }
  };

  const server = createServer((request, response) => {
    const url = new URL(request.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== CALLBACK_PATH) {
      response.writeHead(404).end();
      return;
    }
    const problem = accept(url.href);
    response
      .writeHead(problem === undefined ? 200 : 400, { "content-type": "text/plain; charset=utf-8" })
      .end(problem ?? "eco-bot received the approval. You can close this tab.");
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(0, "127.0.0.1", resolve);
  });
  const lines = createInterface({ input });

  try {
    const redirectUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}${CALLBACK_PATH}`;
    const { authorizationServerUrl, authorizationServerMetadata: metadata } =
      await discoverOAuthServerInfo(mcpUrl);
    const clientInformation = await registerClient(authorizationServerUrl, {
      metadata,
      clientMetadata: {
        client_name: "eco-bot",
        redirect_uris: [redirectUrl],
        grant_types: ["authorization_code"],
        response_types: ["code"],
        token_endpoint_auth_method: "none",
      },
    });
    const { authorizationUrl, codeVerifier } = await startAuthorization(authorizationServerUrl, {
      metadata,
      clientInformation,
      redirectUrl,
      scope: SCOPE,
      state,
      resource: mcpUrl,
    });

    print(`Open this link, choose Auto, and approve:\n\n${authorizationUrl.href}\n`);
    print(
      "In a browser on this machine, the sign-in then finishes by itself.\n" +
        "In a browser on another device, the last page fails to load. Copy its whole address and\n" +
        "paste it here within 60 seconds of approving, because the code in it expires.",
    );
    lines.on("line", (line) => {
      if (line.trim() === "") return;
      const problem = accept(line);
      if (problem !== undefined) print(problem);
    });

    const { code, iss } = await approval.promise;
    const tokens = await exchangeAuthorization(authorizationServerUrl, {
      metadata,
      clientInformation,
      authorizationCode: code,
      iss,
      codeVerifier,
      redirectUri: redirectUrl,
      resource: mcpUrl,
    });
    if (tokens.expires_in === undefined) throw new Error("T3 Code sent no token expiry.");
    return {
      accessToken: tokens.access_token,
      expiresAt: new Date(Date.now() + tokens.expires_in * 1000).toISOString(),
    };
  } finally {
    lines.close();
    server.close();
    server.closeAllConnections();
  }
}

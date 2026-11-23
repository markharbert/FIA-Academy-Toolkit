import { google } from "googleapis";
import { fetchPostmasterV2, POSTMASTER_V2_SCOPES } from "./postmaster-v2";
import { checkPostmasterV2Contract, skippedPostmasterContract } from "./postmaster-contract";
import type { PostmasterRequest } from "./postmaster-v2";
import type { IStorage } from "./storage";

/** Explicit opt-in only. Reads one existing connection; never persists refreshes. */
export async function checkPostmasterConnectionContract(
  options: { live: boolean; userId?: string },
  storage: Pick<IStorage, "getPostmasterConnection">,
  createRequest: (connection: NonNullable<Awaited<ReturnType<IStorage["getPostmasterConnection"]>>>) => PostmasterRequest = (connection) => {
    const client = getPostmasterOAuthClient();
    client.setCredentials({
      access_token: connection.oauthAccessToken,
      refresh_token: connection.oauthRefreshToken || undefined,
      expiry_date: connection.oauthTokenExpiry?.getTime(),
    });
    // No token event listener and no storage write callbacks. Refresh stays in
    // memory; retries are disabled to keep this diagnostic bounded.
    return <T>(request: Parameters<PostmasterRequest>[0]) => client.request<T>({ ...request, retry: false });
  },
) {
  if (options.live !== true) return skippedPostmasterContract("OPT_IN_REQUIRED");
  if (!options.userId) return skippedPostmasterContract("CONNECTION_SELECTION_REQUIRED");
  try {
    const connection = await storage.getPostmasterConnection(options.userId);
    if (!connection?.oauthAccessToken) return skippedPostmasterContract("NO_AUTHORIZED_CONNECTION");
    return await checkPostmasterV2Contract(createRequest(connection));
  } catch {
    return { ...skippedPostmasterContract("CONNECTION_CHECK_FAILED"), status: "failed" as const };
  }
}

export function getPostmasterOAuthClient() {
  const clientId = process.env.GOOGLE_CLIENT_ID;
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET;
  const appBaseUrl = process.env.APP_BASE_URL || "https://toolkit.fearlessmarketinglab.com";
  if (!clientId || !clientSecret) throw new Error("GOOGLE_CLIENT_ID and GOOGLE_CLIENT_SECRET must be set");
  return new google.auth.OAuth2(clientId, clientSecret, `${appBaseUrl}/api/sender-reputation/callback`);
}

export function getPostmasterAuthUrl(state: string): string {
  return getPostmasterOAuthClient().generateAuthUrl({
    access_type: "offline", scope: POSTMASTER_V2_SCOPES, prompt: "consent", state,
  });
}

export async function exchangePostmasterCode(code: string): Promise<{
  accessToken: string; refreshToken: string | null; expiry: Date | null; email: string;
}> {
  const client = getPostmasterOAuthClient();
  const { tokens } = await client.getToken(code);
  client.setCredentials(tokens);
  const { data } = await google.oauth2({ version: "v2", auth: client }).userinfo.get();
  return {
    accessToken: tokens.access_token || "", refreshToken: tokens.refresh_token || null,
    expiry: tokens.expiry_date ? new Date(tokens.expiry_date) : null, email: data.email || "",
  };
}

// Preserve the stored/UI shape while adapting v2's metric-per-day responses.
export type IpReputation = { reputation: string; numIps: number | null; ipCount: number | null; sampleIps: string[] };
export type DeliveryError = { errorType: string; errorClass: string; errorRatio: number };
export type FeedbackLoop = { id: string; spamRatio: number };
export type DailyTrafficStat = {
  date: string; domainReputation: string | null; spamRate: number | null;
  spamRateLow: number | null; spamRateHigh: number | null;
  spfSuccessRatio: number | null; dkimSuccessRatio: number | null; dmarcSuccessRatio: number | null;
  outboundEncryptionRatio: number | null; inboundEncryptionRatio: number | null;
  ipReputations: IpReputation[]; deliveryErrors: DeliveryError[]; feedbackLoops: FeedbackLoop[];
};
export type PostmasterDomainData = {
  domainName: string; latestReputation: string | null; latestSpamRate: number | null;
  latestSpfRatio: number | null; latestDkimRatio: number | null; latestDmarcRatio: number | null;
  latestEncryptionRatio: number | null; trafficStats: DailyTrafficStat[];
};
export type RefreshedPostmasterTokens = { accessToken?: string; refreshToken?: string; expiry?: Date };

export async function fetchPostmasterData(
  accessToken: string,
  refreshToken: string | null,
  options: {
    expiry?: Date | null;
    onTokens?: (tokens: RefreshedPostmasterTokens) => Promise<void>;
  } = {},
) {
  const client = getPostmasterOAuthClient();
  client.setCredentials({
    access_token: accessToken, refresh_token: refreshToken || undefined,
    expiry_date: options.expiry?.getTime(),
  });
  let persistence: Promise<void> = Promise.resolve();
  client.on("tokens", (tokens) => {
    if (!options.onTokens) return;
    persistence = persistence.then(() => options.onTokens!({
      accessToken: tokens.access_token || undefined,
      refreshToken: tokens.refresh_token || undefined,
      expiry: tokens.expiry_date ? new Date(tokens.expiry_date) : undefined,
    }));
    // The finally below awaits and reports persistence failures without leaking token values.
    void persistence.catch(() => undefined);
  });
  try {
    // The installed googleapis SDK predates v2. Its authenticated request transport
    // supports v2 REST without upgrading every Google integration in this app.
    return await fetchPostmasterV2(<T>(request: Parameters<typeof client.request<T>>[0]) => client.request<T>(request));
  } finally {
    await persistence;
  }
}

import type { IStorage } from "./storage";
import { fetchPostmasterData } from "./postmaster";
import { mergePostmasterHistory, summarizePostmasterDomain, PostmasterSyncError } from "./postmaster-v2";

type PostmasterStorage = Pick<IStorage, "getPostmasterConnection" | "upsertPostmasterConnection" | "getPostmasterDomains" | "upsertPostmasterDomain" | "updatePostmasterLastSynced">;

export async function syncPostmasterConnection(userId: string, storage: PostmasterStorage, fetchData = fetchPostmasterData) {
  let connection = await storage.getPostmasterConnection(userId);
  if (!connection?.oauthAccessToken) {
    throw new PostmasterSyncError({ code: "NOT_CONNECTED", status: 400, needsReconnect: true, message: "Connect Google Postmaster before syncing." });
  }
  const result = await fetchData(connection.oauthAccessToken, connection.oauthRefreshToken, {
    expiry: connection.oauthTokenExpiry,
    onTokens: async (tokens) => {
      connection = await storage.upsertPostmasterConnection(userId, {
        oauthAccessToken: tokens.accessToken || connection!.oauthAccessToken || "",
        oauthRefreshToken: tokens.refreshToken || connection!.oauthRefreshToken,
        oauthTokenExpiry: tokens.expiry || connection!.oauthTokenExpiry,
        connectedEmail: connection!.connectedEmail || "",
      });
    },
  });
  const previous = new Map((await storage.getPostmasterDomains(userId)).map((d) => [d.domainName, d]));
  for (const domain of result.domains) {
    const old = previous.get(domain.domainName);
    const history = mergePostmasterHistory(old?.trafficStats, domain.trafficStats);
    const { domainName, ...summary } = summarizePostmasterDomain(domain.domainName, history);
    await storage.upsertPostmasterDomain(userId, domainName, {
      ...summary,
      latestReputation: summary.latestReputation ?? old?.latestReputation ?? null,
    });
  }
  if (!result.warnings.length) await storage.updatePostmasterLastSynced(userId);
  return { success: true, domainsUpdated: result.domains.length, partial: result.warnings.length > 0, warnings: result.warnings };
}

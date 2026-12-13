import * as NodeFS from "node:fs";
import * as NodeURL from "node:url";
import { createAscJwt } from "./asc-next-build-number.mjs";

export function friendsAvailability({ data, included = [] }, buildNumber, publicUrl) {
  const build = data.find((b) => b.attributes.version === buildNumber);
  if (!build) return "Waiting for TestFlight to list this upload.";
  if (
    build.attributes.expired ||
    ["FAILED", "INVALID"].includes(build.attributes.processingState)
  ) {
    throw new Error("The TestFlight build expired or failed processing.");
  }
  if (build.attributes.processingState !== "VALID")
    return "Waiting for Apple to process this build.";
  const detail = included.find(
    (item) =>
      item.type === "buildBetaDetails" &&
      item.id === build.relationships?.buildBetaDetail?.data?.id,
  );
  if (detail?.attributes.externalBuildState !== "IN_BETA_TESTING") {
    return (
      "Waiting for external testing. Current state is " +
      (detail?.attributes.externalBuildState ?? "unknown") +
      "."
    );
  }
  const friends = included.find(
    (item) =>
      item.type === "betaGroups" &&
      item.attributes.name === "Friends" &&
      item.attributes.isInternalGroup === false &&
      build.relationships?.betaGroups?.data?.some((group) => group.id === item.id),
  );
  if (!friends) return "Waiting for this build to be assigned to Friends.";
  if (
    !publicUrl ||
    !friends.attributes.publicLinkEnabled ||
    friends.attributes.publicLink !== publicUrl
  ) {
    throw new Error("Check TESTFLIGHT_PUBLIC_URL and the public link for Friends.");
  }
  return null;
}

if (process.argv[1] && import.meta.url === NodeURL.pathToFileURL(process.argv[1]).href) {
  const env = process.env;
  const jwt = createAscJwt({
    keyId: env.APPLE_API_KEY_ID,
    issuerId: env.APPLE_API_ISSUER,
    privateKeyPem: Buffer.from(env.APPLE_API_KEY ?? "", "base64").toString("utf8"),
  });
  const query = new URLSearchParams({
    "filter[app]": "6829898622", // com.temmax.t3code.mobile
    "filter[version]": env.IOS_BUILD,
    "filter[preReleaseVersion.platform]": "IOS",
    include: "betaGroups,buildBetaDetail",
    "fields[betaGroups]": "name,isInternalGroup,publicLink,publicLinkEnabled",
    "fields[buildBetaDetails]": "externalBuildState",
    "limit[betaGroups]": "50",
  });
  const response = await fetch("https://api.appstoreconnect.apple.com/v1/builds?" + query, {
    headers: { Authorization: "Bearer " + jwt },
    redirect: "error",
    signal: AbortSignal.timeout(20000),
  });
  if (!response.ok)
    throw new Error("App Store Connect returned " + response.status + " for the build lookup.");
  const wait = friendsAvailability(
    await response.json(),
    env.IOS_BUILD,
    env.TESTFLIGHT_PUBLIC_URL?.trim(),
  );
  if (wait && env.GITHUB_EVENT_NAME === "workflow_dispatch") throw new Error(wait);
  if (!wait) NodeFS.appendFileSync(env.GITHUB_OUTPUT, "ready=true\n");
  console.log(
    wait ?? "Build " + env.IOS_BUILD + " is available to Friends via the configured invitation.",
  );
}

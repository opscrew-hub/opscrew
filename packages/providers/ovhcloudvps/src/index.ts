export { StaticOvhcloudVpsCatalog } from "./catalog";
export {
  missingConsumerKeyRoutes,
  OVHCLOUD_VPS_ACCESS_RULES_URL,
  OVHCLOUD_VPS_API_URL,
  OVHCLOUD_VPS_CONFLICTING_ENV,
  OVHCLOUD_VPS_CONSOLE_URL,
  OVHCLOUD_VPS_CREDENTIALS_HINT,
  OVHCLOUD_VPS_ENDPOINT,
  OVHCLOUD_VPS_ENV,
  OVHCLOUD_VPS_REQUIRED_ROUTES_SUMMARY,
  OVHCLOUD_VPS_TOKEN_URL,
  type OvhAccessRule,
  type OvhCurrentCredential,
  OvhcloudVpsClient,
  type OvhcloudVpsClientOptions,
  type OvhcloudVpsCredentials,
  type OvhVpsImage,
  type OvhVpsRecord,
  type OvhVpsServiceInfos,
  REQUIRED_CONSUMER_KEY_ROUTES,
  type RequiredAccessRule,
  readOvhcloudVpsCredentials,
  ruleGrantsRoute,
  signOvhRequest,
} from "./client";
export {
  OVHCLOUD_VPS_CREDENTIALS,
  type OvhcloudVpsConnector,
  ovhcloudVpsConnector,
} from "./connector";
export { definition } from "./definition";
export { ovhcloudVpsServerApi, vpsAppTag } from "./servers";
export {
  listOvhcloudVpsStaticOffers,
  OVHCLOUD_VPS_LOCATIONS,
  type OvhcloudVpsLocation,
  STATIC_PRICES_AS_OF,
  STATIC_PRICING_PAGE,
  STATIC_PRICING_SOURCE,
  STATIC_VPS_PLANS,
  type StaticVpsPlan,
} from "./static-prices";

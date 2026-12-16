import { SITE } from "@aihot/industry/site";

/** Pharma Radar's privacy policy also covers older packs that predate the switch.
 * Other legacy packs keep their opt-in via the existing internal chat configuration. */
export function allowsFeedbackForwarding(site: { mcpPrefix: string; allowFeedbackForwarding?: boolean } = SITE): boolean {
  if (site.mcpPrefix === "pharma_radar") return false;
  return !("allowFeedbackForwarding" in site) || site.allowFeedbackForwarding === true;
}

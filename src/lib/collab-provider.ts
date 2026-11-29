import {
  HocuspocusProvider,
  type HocuspocusProviderConfiguration,
} from "@hocuspocus/provider"

/** A fixed 125 ms batch keeps the latest cursor at about eight updates/s. */
export function createCollabProvider(
  options: HocuspocusProviderConfiguration,
): HocuspocusProvider {
  return new HocuspocusProvider({ ...options, flushDelay: 125 })
}

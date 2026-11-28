/**
 * Host half of the LabVIEW MCP browser asset.
 *
 * It registers nothing. Its whole job is to be a Loader row the client-modules
 * scan can resolve, because the scan reads `dsh.client` from the package that
 * row names — and the runtime row's package is the bundle root, which declares
 * no browser half. Keeping the asset in this folder, with its own package.json,
 * is the pattern the local oh-my-dsh UI uses for the same reason.
 *
 * The page itself is `./client.js`; the Host side of it (preferences, the doctor
 * payload, the `/api/labview/settings` route) lives in the bundle root under
 * `lib/settings.js`.
 */
export function apply() {}

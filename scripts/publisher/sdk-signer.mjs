// Which Connect workflow signed a production SDK pin, and what it must prove.
//
// The committed receipt names its signer. Legacy originals keep the deleted
// `publish-sdk-npm.yml` (from main or the exact version tag). The unified
// publisher `publish-npm.yml` signs only from exactly `refs/tags/v<version>`,
// only a promoted stable, and its provenance commit must equal the package's
// own `mdbaseRelease.commit`. Its protocol (which the SDK depends on instead of
// bundling), UI and i18n come from the same tag run at the same version.
export const repository = "mdbase-dev/mdbase-connect";
export const legacySigner = "publish-sdk-npm.yml";
export const unifiedSigner = "publish-npm.yml";
export const protocolPackage = "@mdbase-dev/connect-protocol";
export const uiPackage = "@mdbase-dev/ui";
export const i18nPackage = "@mdbase-dev/i18n";
// Journal pins the protocol and UI at its root. The unified UI requires i18n at
// its own version as a peer, so npm installs it through the UI.
export const pinnedMembers = Object.freeze([protocolPackage, uiPackage]);
export const unifiedMembers = Object.freeze([...pinnedMembers, i18nPackage]);
const stable = /^\d+\.\d+\.\d+$/;

export function signerRefs(workflow, version) {
  if (workflow === unifiedSigner) return stable.test(version) ? [`refs/tags/v${version}`] : [];
  if (workflow === legacySigner) return ["refs/heads/main", `refs/tags/v${version}`];
  return [];
}

/** The pin's signer workflow name, or undefined when its publication is not one Journal accepts. */
export function pinSigner(pin) {
  const publication = pin?.publication;
  if (publication?.repository !== repository) return undefined;
  const workflow = [legacySigner, unifiedSigner].find(
    (name) => publication.workflow === `.github/workflows/${name}`,
  );
  return workflow && signerRefs(workflow, pin.version).includes(publication.ref) ? workflow : undefined;
}

/** A unified stable keeps the record of the `<version>-rc.N` candidate it was promoted from. */
export function unifiedRelease(manifest, version, commit) {
  const release = manifest?.mdbaseRelease;
  return (
    stable.test(version) &&
    /^[a-f0-9]{40}$/.test(commit ?? "") &&
    release?.commit === commit &&
    typeof release.candidate === "string" &&
    new RegExp(`^${version.replaceAll(".", "\\.")}-rc\\.[1-9][0-9]*$`).test(release.candidate)
  );
}

export function signerIdentity(workflow, ref) {
  return `https://github.com/${repository}/.github/workflows/${workflow}@${ref}`;
}

export const registryTarball = (name, version) =>
  `https://registry.npmjs.org/${name}/-/${name.split("/")[1]}-${version}.tgz`;
